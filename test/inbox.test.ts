import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { watchPass, type FlowDeps } from "../src/flow.ts";
import { Herdr } from "../src/herdr.ts";
import { Journal } from "../src/journal.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { reportLane } from "../src/relay.ts";
import { fakeClock, fakeRunner, inputScreen, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const LEAD = "w:p0";

let state: ReturnType<typeof withState>;
let world: World;
let clock: ReturnType<typeof fakeClock>;
let deps: FlowDeps;
let sight: { missed: number };
beforeEach(async () => {
  state = withState();
  world = newWorld();
  world.screens[LEAD] = [inputScreen()];
  clock = fakeClock(T0);
  sight = { missed: 0 };
  const run = fakeRunner(world);
  deps = {
    config: { ...state.config, leadPane: LEAD },
    herdr: new Herdr(run, async () => {}),
    registry: new Registry(state.config.stateDir),
    journal: new Journal(state.config.stateDir),
    clock,
    run,
  };
  await deps.registry.write(lane("alpha"));
  await deps.registry.write(lane("beta", { pane: "w:p2" }));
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

const leadIs = (status: string): void => {
  world.panes = [{ pane_id: LEAD, workspace_id: "w", agent: "numaru", agent_status: status }];
};
const report = (key: string, kind: Parameters<typeof reportLane>[2], text: string): Promise<string[]> => {
  clock.advance(1000);
  return reportLane(deps, key, kind, text);
};
const watch = async (): Promise<string[]> => {
  const lines: string[] = [];
  await watchPass(deps, (line) => lines.push(line), sight);
  return lines;
};
const told = (): string[] => world.prompts.filter(({ pane }) => pane === LEAD).map(({ text }) => text);

describe("a lead at work", () => {
  test("is not interrupted, not even by a question; once free it gets everything in one text", async () => {
    for (const status of ["working", "blocked"]) {
      leadIs(status);
      const lines = await report("alpha", "question", `A or B?\nasked while ${status}`);
      expect(lines.at(-1)).toEndWith(`lead=busy`);
      expect(await watch()).toEqual([]);
    }
    await report("beta", "milestone", "tests pass");
    expect(told()).toEqual([]);

    leadIs("idle");
    expect(await watch()).toEqual([`INBOX_SENT ${LEAD} reports=3 delivery=delivered`]);
    expect(told()).toEqual([
      "[REPORT] alpha | question | A or B? asked while working " +
        "[REPORT] alpha | question | A or B? asked while blocked [REPORT] beta | milestone | tests pass",
    ]);
    expect(await watch()).toEqual([]);
    expect(told()).toHaveLength(1);
  });

  test("gets what waits with the next report, when that finds it free", async () => {
    leadIs("working");
    await report("alpha", "blocker", "no key");
    leadIs("done");
    await report("beta", "done", "merged");
    expect(told()).toEqual(["[REPORT] alpha | blocker | no key [REPORT] beta | done | merged"]);
    expect(await watch()).toEqual([]);
  });
});

describe("a delivery that fails", () => {
  test("leaves the reports at the front, in order, for the next try", async () => {
    leadIs("idle");
    world.waitStates[LEAD] = "error";
    const lines = await report("alpha", "question", "first");
    expect(lines[1]).toStartWith(`PROMPT_FAIL ${LEAD} `);
    expect(lines[2]).toBe(`INBOX_WAITING ${LEAD} reports=1 lead=free`);
    world.prompts = [];
    delete world.waitStates[LEAD];
    await report("beta", "question", "second");
    expect(told()).toEqual(["[REPORT] alpha | question | first [REPORT] beta | question | second"]);
  });

  test("three times in a row makes watch print them, once, and a lead that is back gets the next one", async () => {
    leadIs("idle");
    world.waitStates[LEAD] = "error";
    await deps.journal.report("alpha", "question", "q", T0);
    for (const _ of [1, 2]) expect(await watch()).toEqual([expect.stringContaining("PROMPT_FAIL")]);
    expect(await watch()).toEqual([expect.stringContaining("PROMPT_FAIL"), "REPORT alpha | question | q"]);
    expect(await watch()).toEqual([]);
    delete world.waitStates[LEAD];
    world.prompts = [];
    await deps.journal.report("alpha", "done", "all", T0 + 1);
    expect(await watch()).toEqual([`INBOX_SENT ${LEAD} reports=1 delivery=delivered`]);
    expect(told()).toEqual(["[REPORT] alpha | done | all"]);
  });

  test("a process that died while sending loses nothing", async () => {
    leadIs("idle");
    const crash = { ...deps, herdr: new Herdr(deps.run) };
    crash.herdr.prompt = () => new Promise<never>(() => {});
    void reportLane(crash, "alpha", "question", "q");
    await Bun.sleep(50);
    expect(await deps.journal.reports("alpha")).toHaveLength(1);
    // The dying process still holds the lock: nobody sends alongside it.
    expect(await watch()).toEqual([]);

    const next = join(state.dir, "after-the-crash");
    cpSync(state.config.stateDir, next, { recursive: true, filter: (path) => !path.includes("inbox.lock") });
    deps = { ...deps, config: { ...deps.config, stateDir: next }, registry: new Registry(next), journal: new Journal(next) };
    expect(await watch()).toEqual([`INBOX_SENT ${LEAD} reports=1 delivery=delivered`]);
  });

  test("a ledger that cannot be written stops the text before it goes out, again and again", async () => {
    leadIs("idle");
    mkdirSync(join(state.config.stateDir, "watch-reports.json"));
    const lines = await report("alpha", "question", "q");
    expect(lines[1]).toStartWith(`PROMPT_FAIL ${LEAD} `);
    await expect(watch()).rejects.toThrow();
    expect(told()).toEqual([]);
  });
});

describe("a lead whose input is not empty", () => {
  test("gets nothing typed into it; the reports come once it is empty again", async () => {
    leadIs("idle");
    world.screens[LEAD] = [inputScreen("please wait with")];
    expect((await report("alpha", "question", "q")).at(-1)).toBe(`INBOX_WAITING ${LEAD} reports=1 lead=typing`);
    expect(await watch()).toEqual([]);
    expect(told()).toEqual([]);
    world.screens[LEAD] = [inputScreen()];
    expect(await watch()).toEqual([`INBOX_SENT ${LEAD} reports=1 delivery=delivered`]);
  });

  test.each([inputScreen("a draft left standing"), "no input to be seen"])(
    "for three ticks: watch prints them, once",
    async (screen) => {
      leadIs("idle");
      world.screens[LEAD] = [screen];
      await deps.journal.report("alpha", "question", "q", T0);
      expect([await watch(), await watch(), await watch()]).toEqual([[], [], ["REPORT alpha | question | q"]]);
      world.screens[LEAD] = [inputScreen()];
      expect(await watch()).toEqual([]);
      expect(told()).toEqual([]);
    },
  );
});

describe("a text that nobody saw the lead take", () => {
  beforeEach(async () => {
    leadIs("idle");
    world.notReady = [LEAD];
    await deps.journal.report("alpha", "question", "q", T0);
  });

  test("still waits when it stands in the input, and is not typed a second time", async () => {
    world.onTyped = () => (world.screens[LEAD] = [inputScreen("[REPORT] alpha | question | q")]);
    expect(await watch()).toEqual([`PROMPT_FAIL ${LEAD} the text stands in its input and was not submitted`]);
    expect([await watch(), await watch()]).toEqual([[], ["REPORT alpha | question | q"]]);
    expect(world.typed).toHaveLength(1);
  });

  test("counts as given when the input is empty again", async () => {
    expect(await watch()).toEqual([`INBOX_SENT ${LEAD} reports=1 delivery=unconfirmed`]);
    expect(await watch()).toEqual([]);
    expect(world.typed).toHaveLength(1);
  });
});

describe("who is given what", () => {
  test("a lead pane without an agent: watch prints after three ticks, and from then on at once", async () => {
    expect((await report("alpha", "question", "q")).at(-1)).toBe(`INBOX_WAITING ${LEAD} reports=1 lead=away`);
    expect([await watch(), await watch(), await watch()]).toEqual([[], [], ["REPORT alpha | question | q"]]);
    await report("alpha", "done", "d");
    expect(await watch()).toEqual(["REPORT alpha | done | d"]);
    leadIs("idle");
    expect(await watch()).toEqual([]);
    expect(told()).toEqual([]);
  });

  test("a lane in the lead's own pane is never written into it", async () => {
    leadIs("idle");
    await deps.registry.write(lane("own", { pane: LEAD }));
    expect(await report("own", "question", "q")).toHaveLength(1);
    await report("alpha", "done", "d");
    expect(told()).toEqual(["[REPORT] alpha | done | d"]);
    expect(await watch()).toEqual(["REPORT own | question | q"]);
  });

  test("a report of a lane that is already closed still arrives, its older ones do not", async () => {
    leadIs("working");
    await deps.registry.write(lane("alpha", { status: "closed" }));
    await deps.journal.report("alpha", "done", "long ago", T0);
    await report("alpha", "blocker", "the deploy broke");
    leadIs("idle");
    await watch();
    expect(told()).toEqual(["[REPORT] alpha | blocker | the deploy broke"]);
  });

  test("very long reports go out in several texts, none cut or lost", async () => {
    leadIs("working");
    for (const mark of ["a", "b", "c"]) await report("alpha", "milestone", mark.repeat(9_000));
    leadIs("idle");
    await watch();
    await watch();
    expect(told().map((text) => text.length > 9_000 && text.at(-1))).toEqual(["b", "c"]);
    expect(await watch()).toEqual([]);
  });
});
