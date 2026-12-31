import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { watchLoop, watchPass, type FlowDeps } from "../src/flow.ts";
import { Herdr } from "../src/herdr.ts";
import { Journal } from "../src/journal.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { watchInbox } from "../src/inbox.ts";
import { redact, reportLane } from "../src/relay.ts";
import { fakeClock, fakeRunner, inputScreen, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const LEAD = "w:p0";

let state: ReturnType<typeof withState>;
let world: World;
let clock: ReturnType<typeof fakeClock>;
let deps: FlowDeps;
beforeEach(() => {
  state = withState();
  world = newWorld();
  world.screens[LEAD] = [inputScreen()];
  clock = fakeClock(T0);
  const run = fakeRunner(world);
  deps = {
    config: { ...state.config, leadPane: LEAD },
    herdr: new Herdr(run, async () => {}),
    registry: new Registry(state.config.stateDir),
    journal: new Journal(state.config.stateDir),
    clock,
    run,
  };
});
afterEach(() => {
  state.done();
});

const lane = (key: string, extra: Partial<Lane> = {}): Lane => ({
  key,
  title: key,
  brief: "/b.md",
  done: "cmd true",
  cwd: "/repo",
  model: "m",
  pane: "w:p1",
  tab: "w:t1",
  openedAt: new Date(T0).toISOString(),
  status: "working",
  lastActivityAt: T0,
  history: [],
  ...extra,
});

const announced = async (from: FlowDeps = deps): Promise<string[]> => {
  const lines: string[] = [];
  await watchInbox({ ...from, config: { ...from.config, leadPane: "" } }, (line) => lines.push(line), { missed: 0 });
  return lines;
};

describe("reportLane", () => {
  beforeEach(() => {
    world.panes = [{ pane_id: LEAD, workspace_id: "w", agent: "numaru", agent_status: "idle" }];
  });

  test("every kind is prompted into the pane of a free lead on one line", async () => {
    await deps.registry.write(lane("alpha"));
    expect(await reportLane(deps, "alpha", "question", "A or B?\nPlease pick")).toEqual([
      "[REPORT] alpha | question | A or B?\nPlease pick",
      `INBOX_SENT ${LEAD} reports=1 delivery=delivered`,
    ]);
    await reportLane(deps, "alpha", "milestone", "half");
    expect(world.prompts).toEqual([
      { pane: LEAD, text: "[REPORT] alpha | question | A or B? Please pick" },
      { pane: LEAD, text: "[REPORT] alpha | milestone | half" },
    ]);
  });

  test("an input that holds text or cannot be made out is left alone, and the report waits", async () => {
    await deps.registry.write(lane("alpha"));
    for (const [screen, lead, reports] of [
      [inputScreen("please wait with"), "typing", 1],
      ["no input to be seen", "unclear", 2],
    ] as const) {
      world.screens[LEAD] = [screen];
      expect(await reportLane(deps, "alpha", "question", "A or B?")).toEqual([
        "[REPORT] alpha | question | A or B?",
        `INBOX_WAITING ${LEAD} reports=${reports} lead=${lead}`,
      ]);
    }
    expect(world.prompts).toEqual([]);
    expect(world.typed).toEqual([]);
    expect(await announced()).toHaveLength(2);
  });

  test("without a lead pane, or from the lead's own pane, nothing is prompted", async () => {
    await reportLane({ ...deps, config: { ...deps.config, leadPane: "" } }, "alpha", "question", "q");
    await deps.registry.write(lane("own", { pane: LEAD }));
    await reportLane(deps, "own", "question", "q");
    expect(world.calls).toEqual([]);
  });

  test("an unreachable lead leaves the report recorded and says so", async () => {
    world.waitStates[LEAD] = "error";
    const lines = await reportLane(deps, "alpha", "question", "q");
    expect(lines[0]).toBe("[REPORT] alpha | question | q");
    expect(lines[1]).toStartWith(`PROMPT_FAIL ${LEAD} `);
    expect(await deps.journal.reports("alpha")).toHaveLength(1);
  });
});

describe("the REPORT lines of a watch without a lead pane", () => {
  test("prints each report once, in order, one line each, also across a restart", async () => {
    await deps.registry.write(lane("alpha"));
    await deps.journal.report("alpha", "milestone", "one\n  two", T0);
    await deps.journal.report("alpha", "question", "which?", T0 + 1);
    expect(await announced()).toEqual(["REPORT alpha | milestone | one two", "REPORT alpha | question | which?"]);
    expect(await announced()).toEqual([]);

    await deps.journal.report("alpha", "done", "all", T0 + 2);
    const restarted = { ...deps, journal: new Journal(state.config.stateDir) };
    expect(await announced(restarted)).toEqual(["REPORT alpha | done | all"]);
  });

  test("a last report before the close still prints, lanes closed before the first watch stay silent", async () => {
    await deps.registry.write(lane("alpha"));
    await deps.registry.write(lane("old", { status: "closed" }));
    await deps.journal.report("old", "done", "long ago", T0);
    expect(await announced()).toEqual([]);

    await deps.journal.report("alpha", "done", "merged", T0);
    await deps.registry.write(lane("alpha", { status: "closed" }));
    expect(await announced()).toEqual(["REPORT alpha | done | merged"]);
  });
});

test("the watch loop prints new reports before the claim lines", async () => {
  await deps.registry.write(lane("alpha", { status: "done-claimed", claim: { at: new Date(T0).toISOString(), evidence: "e" } }));
  await deps.journal.report("alpha", "done", "ready", T0);
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => void printed.push(line));
  const stop = { now: () => T0, sleep: () => Promise.reject(new Error("stop")) };
  try {
    await expect(watchLoop({ ...deps, config: state.config, clock: stop })).rejects.toThrow("stop");
  } finally {
    log.mockRestore();
  }
  expect(printed).toEqual(["REPORT alpha | done | ready", `LANE_DONE_CLAIMED alpha pane=w:p1 closes=${new Date(T0 + 5 * 60_000).toISOString()} evidence="e"`]);
});

test("reports that cannot be kept fail the watch tick, but the claims are still seen to", async () => {
  await deps.registry.write(lane("alpha", { status: "done-claimed", claim: { at: new Date(T0).toISOString(), evidence: "e" } }));
  await deps.journal.report("alpha", "done", "ready", T0);
  mkdirSync(join(state.config.stateDir, "watch-reports.json"));
  const printed: string[] = [];
  await expect(watchPass({ ...deps, config: state.config }, (line) => printed.push(line))).rejects.toThrow();
  expect(printed[1]).toStartWith("LANE_DONE_CLAIMED alpha ");
});

test("watch names an unreadable lane file once, and still follows the other lanes", async () => {
  await deps.registry.write(lane("alpha"));
  await deps.journal.report("alpha", "milestone", "half", T0);
  writeFileSync(join(state.config.stateDir, "lanes", "beta.json"), "{");
  const printed: string[] = [];
  const sight = { missed: 0 };
  for (let tick = 0; tick < 2; tick++)
    await watchPass({ ...deps, config: state.config }, (line) => printed.push(line), sight);
  expect(printed).toHaveLength(2);
  expect(printed[0]).toStartWith("LANE_UNREADABLE beta ");
  expect(printed[1]).toBe("REPORT alpha | milestone | half");
});

describe("redact", () => {
  const hide = (text: string): string => redact(text, { home: "/srv/people/ana", ids: ["pane-0001", "w:p1", "", "7"] });

  test("home, home-relative and other local paths become [path]", () => {
    expect(hide("log in /srv/people/ana/x/run.log, done")).toBe("log in [path], done");
    expect(hide("home is /srv/people/ana.")).toBe("home is [path].");
    expect(hide("see ~/project/a.ts and $HOME/b")).toBe("see [path] and [path]");
    expect(hide("/Users/bo/a.ts:12:3 (/tmp/out.txt) `/home/li/b`")).toBe("[path] ([path]) `[path]`");
    expect(hide("open file:///home/li/a.html or C:\\Users\\li\\a.txt")).toBe("open [path] or [path]");
    expect(hide("cwd=/var/lib/x 에 저장")).toBe("cwd=[path] 에 저장");
  });

  test("pane and tab ids become [pane]", () => {
    expect(hide("asked pane-0001 and w:p1, then w6:p12 in w6:t3")).toBe("asked [pane] and [pane], then [pane] in [pane]");
  });

  test("web addresses, repository names, relative paths and plain words stay", () => {
    for (const text of [
      "https://github.com/acme/site/pull/42",
      "https://acme.test/home/li/page",
      "merged acme/site#42, src/a.ts and/or docs",
      "7 of 9 with:python pane-00012 /goal pause",
    ])
      expect(hide(text)).toBe(text);
  });
});
