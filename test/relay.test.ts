import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { watchLoop, watchPass, type FlowDeps } from "../src/flow.ts";
import { Herdr } from "../src/herdr.ts";
import { Journal } from "../src/journal.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { announceReports, reportLane } from "../src/relay.ts";
import { fakeClock, fakeRunner, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const LEAD = "w:p0";

let state: ReturnType<typeof withState>;
let world: World;
let clock: ReturnType<typeof fakeClock>;
let deps: FlowDeps;
beforeEach(() => {
  state = withState();
  world = newWorld();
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
  await announceReports(from, (line) => lines.push(line));
  return lines;
};

describe("reportLane", () => {
  test("a question and a blocker are prompted into the lead pane on one line", async () => {
    await deps.registry.write(lane("alpha"));
    expect(await reportLane(deps, "alpha", "question", "A or B?\nPlease pick")).toEqual([
      "[REPORT] alpha | question | A or B?\nPlease pick",
    ]);
    await reportLane(deps, "alpha", "blocker", "no key");
    expect(world.prompts).toEqual([
      { pane: LEAD, text: "[REPORT] alpha | question | A or B? Please pick" },
      { pane: LEAD, text: "[REPORT] alpha | blocker | no key" },
    ]);
  });

  test("other kinds are recorded without a prompt", async () => {
    for (const kind of ["milestone", "halted", "done"] as const) await reportLane(deps, "alpha", kind, "x");
    expect(world.prompts).toEqual([]);
    expect(await deps.journal.reports("alpha")).toHaveLength(3);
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

describe("announceReports", () => {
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
    await expect(watchLoop({ ...deps, clock: stop })).rejects.toThrow("stop");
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
  await expect(watchPass(deps, (line) => printed.push(line))).rejects.toThrow();
  expect(printed[1]).toStartWith("LANE_DONE_CLAIMED alpha ");
});
