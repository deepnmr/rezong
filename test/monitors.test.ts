import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Herdr } from "../src/herdr.ts";
import { Journal } from "../src/journal.ts";
import { canLaunch, deadPanesTick, freshnessTick, guardTick, type HostSample, type MonitorDeps, type PaneSighting } from "../src/monitors.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { tellLane } from "../src/tell.ts";
import type { RezongConfig } from "../src/config.ts";
import { fakeClock, fakeRunner, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const MIN = 60_000;

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => {
  state.done();
});

const okHost: HostSample = { load1: 1, memFreePct: 80, diskFreeGb: 500 };

const makeDeps = (world: World, overrides?: Partial<RezongConfig>, host: HostSample = okHost) => {
  const config: RezongConfig = { ...state.config, ...overrides };
  const run = fakeRunner(world);
  const clock = fakeClock(T0);
  const sample = { ...host };
  const deps: MonitorDeps = {
    config,
    herdr: new Herdr(run),
    registry: new Registry(config.stateDir),
    journal: new Journal(config.stateDir),
    clock,
    run,
    host: () => sample,
  };
  return { deps, world, clock, sample };
};

const makeLane = (overrides?: Partial<Lane>): Lane => ({
  key: "alpha",
  title: "Alpha",
  brief: "/b.md",
  done: "file /tmp/x",
  cwd: "/repo",
  model: "m",
  pane: "w:p1",
  tab: "w:t1",
  openedAt: new Date(T0).toISOString(),
  status: "working",
  lastActivityAt: T0,
  history: [],
  ...overrides,
});

const addPane = (world: World, paneId: string, status?: string, workspace = "w") => {
  world.panes.push({
    pane_id: paneId,
    workspace_id: workspace,
    tab_id: `${paneId}-tab`,
    agent: "pi",
    ...(status !== undefined ? { agent_status: status } : {}),
  });
};

describe("freshness", () => {
  test("nudges a quiet lane once, then respects the nudge window", async () => {
    const { deps, world, clock } = makeDeps(newWorld());
    addPane(world, "w:p1", "idle");
    await deps.registry.write(makeLane());

    clock.advance(16 * MIN);
    expect(await freshnessTick(deps)).toEqual(["NUDGED alpha delivery=delivered"]);
    const prompt = world.prompts[0];
    expect(prompt?.pane).toBe("w:p1");
    expect(prompt?.text).toContain("you are the alpha lane");
    expect(prompt?.text).toContain("rezong report alpha");
    expect((await deps.registry.read("alpha"))?.lastNudgeAt).toBe(T0 + 16 * MIN);

    // Still quiet one minute later, but inside the nudge window.
    clock.advance(1 * MIN);
    expect(await freshnessTick(deps)).toEqual([]);
  });

  test("one silence gets two nudges; a sign of life starts the next silence", async () => {
    const { deps, world, clock } = makeDeps(newWorld());
    addPane(world, "w:p1", "idle");
    await deps.registry.write(makeLane());
    const sweep = async (minutes: number): Promise<number> => {
      const before = world.prompts.length;
      for (let minute = 0; minute < minutes; minute += 5) {
        clock.advance(5 * MIN);
        await freshnessTick(deps);
      }
      return world.prompts.length - before;
    };
    expect(await sweep(120)).toBe(2);

    await deps.journal.report("alpha", "milestone", "back", clock.now());
    expect(await sweep(120)).toBe(2);

    const pane = world.panes[0];
    if (pane) pane.agent_status = "working";
    expect(await sweep(30)).toBe(0);
    if (pane) pane.agent_status = "idle";
    expect(await sweep(120)).toBe(2);
  });

  test("a lane sent back by a failed done check is nudged again when it stays quiet", async () => {
    const { deps, world, clock } = makeDeps(newWorld());
    addPane(world, "w:p1", "idle");
    await deps.registry.write(makeLane({ lastNudgeAt: T0 + 16 * MIN, nudges: 2 }));
    clock.advance(60 * MIN);
    expect((await freshnessTick(deps)).filter((line) => line.startsWith("NUDGED"))).toEqual([]);

    const at = new Date(clock.now()).toISOString();
    await deps.registry.write(
      makeLane({ lastNudgeAt: T0 + 16 * MIN, status: "not-done", history: [{ at, status: "not-done" }] }),
    );
    clock.advance(9 * MIN);
    expect(await freshnessTick(deps)).not.toContain("NUDGED alpha delivery=delivered");
    clock.advance(6 * MIN);
    expect(await freshnessTick(deps)).toContain("NUDGED alpha delivery=delivered");
  });

  test("a lane that cannot be prompted does not stop the lanes after it", async () => {
    const { deps, world, clock } = makeDeps(newWorld());
    addPane(world, "w:p1", "idle");
    addPane(world, "w:p2", "idle");
    world.notReady.push("w:p1");
    await deps.registry.write(makeLane());
    await deps.registry.write(makeLane({ key: "beta", pane: "w:p2", tab: "w:t2" }));
    await clock.sleep(16 * MIN);
    const lines = await freshnessTick(deps);
    expect(lines[0]).toStartWith("PROMPT_FAIL w:p1 ");
    expect(lines[1]).toBe("NUDGED beta delivery=delivered");
    expect((await deps.registry.read("alpha"))?.lastNudgeAt).toBeUndefined();
  });

  /** Ticks every 5 minutes; the lines with the minute they came at. */
  const follow = async ({ deps, clock }: Pick<ReturnType<typeof makeDeps>, "deps" | "clock">, minutes: number): Promise<string[]> => {
    const lines: string[] = [];
    for (let minute = 5; minute <= minutes; minute += 5) {
      clock.advance(5 * MIN);
      lines.push(...(await freshnessTick(deps)).filter((line) => !line.startsWith("NO-REPORT")).map((line) => `${minute} ${line}`));
    }
    return lines;
  };

  test("a lane that answers no nudge is given to the lead after 40 minutes, once", async () => {
    const made = makeDeps(newWorld());
    addPane(made.world, "w:p1", "idle");
    await made.deps.registry.write(makeLane());
    expect(await follow(made, 300)).toEqual([
      "10 NUDGED alpha delivery=delivered",
      "20 NUDGED alpha delivery=delivered",
      "40 SILENT alpha pane=w:p1 quiet=40m nudges=2",
    ]);
    await made.deps.journal.report("alpha", "milestone", "back", made.clock.now());
    expect(await follow(made, 60)).toHaveLength(3);
  });

  test("a sweep that begins late nudges twice, 10 minutes apart, before it calls a lane silent", async () => {
    const made = makeDeps(newWorld());
    addPane(made.world, "w:p1", "idle");
    await made.deps.registry.write(makeLane());
    made.clock.advance(120 * MIN);
    expect((await follow(made, 60)).map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual(["5 NUDGED", "15 NUDGED", "25 SILENT"]);
  });

  test("a lane no nudge can reach is given to the lead too, and then left alone", async () => {
    const made = makeDeps(newWorld());
    addPane(made.world, "w:p1", "idle");
    made.world.notReady.push("w:p1");
    await made.deps.registry.write(makeLane());
    const lines = await follow(made, 120);
    expect(lines.at(-1)).toBe("40 SILENT alpha pane=w:p1 quiet=40m nudges=0");
    expect(lines.filter((line) => line.includes("PROMPT_FAIL"))).toHaveLength(7);
  });

  test("a lane at a question or permission prompt is told of once after 10 minutes and gets no text", async () => {
    const made = makeDeps(newWorld());
    addPane(made.world, "w:p1", "blocked");
    await made.deps.registry.write(makeLane());
    expect(await follow(made, 120)).toEqual(["15 STUCK alpha pane=w:p1 blocked=10m"]);
    expect(made.world.prompts).toEqual([]);
    expect(made.world.typed).toEqual([]);

    const pane = made.world.panes[0];
    if (pane) pane.agent_status = "working";
    expect(await follow(made, 5)).toEqual([]);
    expect((await made.deps.registry.read("alpha"))?.blocked).toBeUndefined();
    if (pane) pane.agent_status = "blocked";
    expect(await follow(made, 30)).toEqual(["15 STUCK alpha pane=w:p1 blocked=10m"]);
  });

  test("a lane that waits for the lead is not nudged until the lead has answered", async () => {
    for (const kind of ["question", "blocker", "halted", "done"] as const) {
      const made = makeDeps(newWorld());
      addPane(made.world, "w:p1", "working");
      await made.deps.registry.write(makeLane());
      await made.deps.journal.report("alpha", kind, "A or B?", T0 + MIN);
      await follow(made, 5);
      const pane = made.world.panes[0];
      if (pane) pane.agent_status = "idle";
      expect(await follow(made, 120)).toEqual([]);

      expect((await tellLane(made.deps, "alpha", "A")).code).toBe(0);
      expect((await follow(made, 45)).map((line) => line.split(" ")[1])).toEqual(["NUDGED", "NUDGED", "SILENT"]);
    }
  });

  test("a milestone or partial report does not spare a quiet lane the nudge", async () => {
    for (const kind of ["milestone", "partial"] as const) {
      const made = makeDeps(newWorld());
      addPane(made.world, "w:p1", "idle");
      await made.deps.registry.write(makeLane());
      await made.deps.journal.report("alpha", kind, "half", T0);
      expect((await follow(made, 10)).length).toBe(1);
    }
  });

  test("a nudge nobody confirmed says so, and counts as sent", async () => {
    const { deps, world, clock } = makeDeps(newWorld());
    addPane(world, "w:p1", "idle");
    world.waitStates["w:p1"] = "timeout";
    await deps.registry.write(makeLane());
    clock.advance(16 * MIN);
    expect(await freshnessTick(deps)).toEqual(["NUDGED alpha delivery=unconfirmed"]);
    expect((await deps.registry.read("alpha"))?.lastNudgeAt).toBe(clock.now());
  });

  test("a claim made while the nudge is being delivered is kept", async () => {
    const { deps, world, clock } = makeDeps(newWorld());
    addPane(world, "w:p1", "idle");
    await deps.registry.write(makeLane());
    clock.advance(16 * MIN);
    const claim = { at: new Date(clock.now()).toISOString(), evidence: "e" };
    const run = fakeRunner(world);
    deps.herdr = new Herdr(async (argv, options) => {
      if (argv[2] === "prompt") await deps.registry.write(makeLane({ status: "done-claimed", claim }));
      return run(argv, options);
    });
    await freshnessTick(deps);
    const saved = await deps.registry.read("alpha");
    expect(saved?.status).toBe("done-claimed");
    expect(saved?.claim).toEqual(claim);
    expect(saved?.lastNudgeAt).toBe(clock.now());
  });

  test("a lane closed after the sweep began is not called LOST", async () => {
    const { deps, world } = makeDeps(newWorld());
    addPane(world, "w:p1", "idle");
    await deps.registry.write(makeLane({ key: "alpha" }));
    await deps.registry.write(makeLane({ key: "beta", pane: "w:p2" }));
    const list = deps.registry.list.bind(deps.registry);
    deps.registry.list = async () => {
      const lanes = await list();
      await deps.registry.write(makeLane({ key: "beta", pane: "w:p2", status: "closed" }));
      return lanes;
    };
    expect(await freshnessTick(deps)).toEqual([]);
    expect((await deps.registry.read("beta"))?.status).toBe("closed");
  });

  test("posts the latest report through the threadReply hook argv", async () => {
    const { deps, world, clock } = makeDeps(newWorld(), {
      hooks: { threadReply: ["sh", "-c", "reply {thread} {text}"] },
    });
    world.commands["sh -c reply T1 tests pass"] = 0;
    addPane(world, "w:p1", "idle");
    await deps.registry.write(makeLane({ thread: "T1" }));
    await deps.journal.report("alpha", "milestone", "tests pass", T0);

    clock.advance(21 * MIN);
    // Suppress the nudge to isolate the posting path.
    const lane = (await deps.registry.read("alpha")) as Lane;
    await deps.registry.write({ ...lane, lastNudgeAt: T0 + 20 * MIN });

    expect(await freshnessTick(deps)).toEqual(["POSTED alpha"]);
    expect(world.calls).toContainEqual(["sh", "-c", "reply T1 tests pass"]);

    // The same report is never posted twice.
    clock.advance(1 * MIN);
    expect(await freshnessTick(deps)).toEqual([]);
  });

  test("the threadReply hook gets the lane's key", async () => {
    const { deps, world, clock } = makeDeps(newWorld(), { hooks: { threadReply: ["notify", "{key}", "{thread}", "{text}"] } });
    world.commands["notify alpha T1 done half"] = 0;
    addPane(world, "w:p1", "working");
    await deps.registry.write(makeLane({ thread: "T1" }));
    await deps.journal.report("alpha", "milestone", "done half", T0);
    clock.advance(21 * MIN);
    expect(await freshnessTick(deps)).toEqual(["POSTED alpha"]);
  });

  test("a failed hook is no post: it says why and the next tick tries again", async () => {
    const { deps, world, clock } = makeDeps(newWorld(), {
      hooks: { threadReply: ["sh", "-c", "reply {thread} {text}"] },
    });
    addPane(world, "w:p1", "working");
    await deps.registry.write(makeLane({ thread: "T1" }));
    await deps.journal.report("alpha", "question", "A or B", T0);

    clock.advance(21 * MIN);
    expect(await freshnessTick(deps)).toEqual(["POST_FAIL alpha exit 1"]);
    expect((await deps.registry.read("alpha"))?.lastPostedReportAt).toBeUndefined();

    const missing = { ...deps, run: () => Promise.reject(new Error("no such program\nat line 1")) };
    expect(await freshnessTick(missing)).toEqual(["POST_FAIL alpha no such program"]);

    world.commands["sh -c reply T1 A or B"] = 0;
    clock.advance(5 * MIN);
    expect(await freshnessTick(deps)).toEqual(["POSTED alpha"]);
  });

  test("without a hook or without a thread nothing is posted or recorded", async () => {
    const hook = { threadReply: ["sh", "-c", "reply"] };
    for (const [hooks, lane] of [
      [{}, makeLane({ thread: "T1" })],
      [hook, makeLane()],
      [hook, makeLane({ thread: "" })],
    ] as const) {
      const { deps, world, clock } = makeDeps(newWorld(), { hooks });
      world.commands["sh -c reply"] = 0;
      addPane(world, "w:p1", "working");
      await deps.registry.write(lane);
      await deps.journal.report("alpha", "milestone", "m", T0);
      clock.advance(21 * MIN);
      expect(await freshnessTick(deps)).toEqual([]);
      expect(world.calls.some((argv) => argv[0] === "sh")).toBe(false);
      expect((await deps.registry.read("alpha"))?.lastPostedReportAt).toBeUndefined();
    }
  });

  test("local paths and pane ids do not leave with the post", async () => {
    const { deps, world, clock } = makeDeps(newWorld(), {
      hooks: { threadReply: ["sh", "-c", "{text}"] },
      leadPane: "lead-pane",
    });
    addPane(world, "w:p1", "idle");
    await deps.registry.write(makeLane({ thread: "T1" }));
    await deps.journal.report("alpha", "milestone", "w:p1 told lead-pane: /home/li/a.log", T0);
    clock.advance(21 * MIN);
    await freshnessTick(deps);
    expect(world.calls).toContainEqual(["sh", "-c", "[pane] told [pane]: [path]"]);
  });

  test("lines with secrets or personal data are left out of the post, and counted", async () => {
    for (const [report, posted] of [
      ["built\nDB_PASSWORD=hunter22\nask ana@example.com\npushed", "built\npushed\n[2 lines left out: 1 secret, 1 email]"],
      ["call 010-1234-5678", "[1 line left out: 1 phone]"],
    ] as const) {
      const { deps, world, clock } = makeDeps(newWorld(), { hooks: { threadReply: ["post", "{text}"] } });
      addPane(world, "w:p1", "working");
      world.commands[`post ${posted}`] = 0;
      await deps.registry.write(makeLane({ thread: "T1" }));
      await deps.journal.report("alpha", "milestone", report, clock.now());
      clock.advance(21 * MIN);
      expect(await freshnessTick(deps)).toEqual(["POSTED alpha"]);
      expect(await deps.journal.lastReport("alpha")).toMatchObject({ text: report });
    }
  });

  test("a lane that stays at work still gets its last report posted, without a nudge", async () => {
    const { deps, world, clock } = makeDeps(newWorld(), {
      hooks: { threadReply: ["sh", "-c", "reply {thread} {text}"] },
    });
    world.commands["sh -c reply T1 which one?"] = 0;
    addPane(world, "w:p1", "working");
    await deps.registry.write(makeLane({ thread: "T1" }));
    await deps.journal.report("alpha", "question", "which one?", T0);

    const lines: string[] = [];
    for (let minute = 5; minute <= 120; minute += 5) {
      clock.advance(5 * MIN);
      lines.push(...(await freshnessTick(deps)));
    }
    expect(lines).toEqual(["POSTED alpha"]);
    expect(world.prompts).toEqual([]);
    const lane = await deps.registry.read("alpha");
    expect(lane?.lastActivityAt).toBe(T0 + 120 * MIN);
    expect(lane?.lastPostedReportAt).toBe(T0 + 25 * MIN);
  });

  test("a lane that reports every 10 minutes is posted every 20 to 25, always with its newest report", async () => {
    const { deps, world, clock } = makeDeps(newWorld(), { hooks: { threadReply: ["post", "{text}"] } });
    addPane(world, "w:p1", "working");
    await deps.registry.write(makeLane({ thread: "T1" }));
    const posted: string[] = [];
    for (let minute = 5; minute <= 180; minute += 5) {
      clock.advance(5 * MIN);
      if (minute % 10 === 0) await deps.journal.report("alpha", "milestone", `at ${minute}`, clock.now());
      world.commands[`post at ${minute - (minute % 10)}`] = 0;
      if ((await freshnessTick(deps)).includes("POSTED alpha")) posted.push(world.calls.at(-1)?.[1] ?? "");
    }
    expect(posted).toEqual(["at 20", "at 50", "at 70", "at 100", "at 120", "at 150", "at 170"]);
  });

  test("a first report right after a NO-REPORT does not wait another window", async () => {
    const { deps, world, clock } = makeDeps(newWorld(), { hooks: { threadReply: ["post", "{text}"] } });
    addPane(world, "w:p1", "idle");
    world.commands["post hi"] = 0;
    await deps.registry.write(makeLane({ thread: "T1" }));
    clock.advance(21 * MIN);
    expect(await freshnessTick(deps)).toContain("NO-REPORT alpha");
    clock.advance(2 * MIN);
    await deps.journal.report("alpha", "milestone", "hi", clock.now());
    expect(await freshnessTick(deps)).toEqual(["POSTED alpha"]);
  });

  test("a report that came in during the sweep is posted once", async () => {
    const { deps, world, clock } = makeDeps(newWorld(), { hooks: { threadReply: ["post", "{text}"] } });
    addPane(world, "w:p1", "working");
    world.commands["post hi"] = 0;
    await deps.registry.write(makeLane({ thread: "T1" }));
    clock.advance(21 * MIN);
    await deps.journal.report("alpha", "milestone", "hi", clock.now() + 3000);
    expect(await freshnessTick(deps)).toEqual(["POSTED alpha"]);
    clock.advance(30 * MIN);
    expect(await freshnessTick(deps)).toEqual([]);
  });

  test("NO-REPORT when no report exists, at most once per window", async () => {
    const { deps, world, clock } = makeDeps(newWorld());
    addPane(world, "w:p1", "idle");
    await deps.registry.write(makeLane({ lastNudgeAt: T0 + 20 * MIN }));

    clock.advance(21 * MIN);
    expect(await freshnessTick(deps)).toEqual(["NO-REPORT alpha"]);
    clock.advance(1 * MIN);
    expect(await freshnessTick(deps)).toEqual([]);
    clock.advance(21 * MIN);
    expect(await freshnessTick(deps)).toContain("NO-REPORT alpha");
  });

  test("a working agent resets the quiet clock and prints nothing", async () => {
    const { deps, world, clock } = makeDeps(newWorld());
    addPane(world, "w:p1", "working");
    await deps.registry.write(makeLane());

    clock.advance(30 * MIN);
    expect(await freshnessTick(deps)).toEqual([]);
    expect((await deps.registry.read("alpha"))?.lastActivityAt).toBe(T0 + 30 * MIN);
  });

  test("a paused lane that works two ticks in a row is reported once and stays paused", async () => {
    const { deps, world } = makeDeps(newWorld());
    addPane(world, "w:p1", "working");
    await deps.registry.write(makeLane({ status: "paused" }));
    const tickWith = async (status: string): Promise<string[]> => {
      for (const pane of world.panes) pane.agent_status = status;
      return freshnessTick(deps);
    };
    expect(await tickWith("working")).toEqual([]);
    expect(await tickWith("idle")).toEqual([]);
    expect(await tickWith("working")).toEqual([]);
    expect(await tickWith("working")).toEqual(["PAUSED_BUT_WORKING alpha pane=w:p1"]);
    expect(await tickWith("working")).toEqual([]);
    expect(await tickWith("idle")).toEqual([]);
    expect(await tickWith("working")).toEqual([]);
    expect(await tickWith("working")).toEqual([]);
    expect((await deps.registry.read("alpha"))?.status).toBe("paused");
    expect(world.prompts).toEqual([]);
  });

  test("skips paused lanes, ignored panes and foreign workspaces", async () => {
    const { deps, world, clock } = makeDeps(newWorld(), {
      ignorePanes: ["w:p2"],
      workspaces: ["w"],
    });
    addPane(world, "w:p1", "idle");
    addPane(world, "w:p2", "idle");
    addPane(world, "w:p3", "idle", "other");
    await deps.registry.write(makeLane({ key: "paused-one", pane: "w:p1", status: "paused" }));
    await deps.registry.write(makeLane({ key: "ignored", pane: "w:p2" }));
    await deps.registry.write(makeLane({ key: "foreign", pane: "w:p3" }));

    clock.advance(60 * MIN);
    expect(await freshnessTick(deps)).toEqual([]);
  });

  test("a reopened lane that vanishes again is LOST again", async () => {
    const { deps } = makeDeps(newWorld());
    const at = new Date(T0).toISOString();
    const history: Lane["history"] = [
      { at, status: "working", note: "LOST" },
      { at, status: "working", note: "reopened" },
    ];
    await deps.registry.write(makeLane({ history }));
    expect(await freshnessTick(deps)).toEqual(["LOST alpha"]);
    expect(await freshnessTick(deps)).toEqual([]);
  });

  test("LOST is printed once for a vanished pane", async () => {
    const { deps, clock } = makeDeps(newWorld());
    await deps.registry.write(makeLane());

    clock.advance(1 * MIN);
    expect(await freshnessTick(deps)).toEqual(["LOST alpha"]);
    expect((await deps.registry.read("alpha"))?.history.some((item) => item.note === "LOST")).toBe(true);
    expect(await freshnessTick(deps)).toEqual([]);
  });
});

describe("dead-panes", () => {
  const sweep = async (deps: MonitorDeps, seen: Map<string, PaneSighting>, ticks: number) => {
    const lines: string[] = [];
    for (let tick = 0; tick < ticks; tick += 1) {
      lines.push(...(await deadPanesTick(deps, seen)));
      await deps.clock.sleep(5 * MIN);
    }
    return lines;
  };

  test("needs the same dead screen twice in a row; recovery starts the count over", async () => {
    const { deps, world } = makeDeps(newWorld());
    addPane(world, "w:p1", "unknown");
    world.screens["w:p1"] = ["agent has stopped"];
    const seen = new Map<string, PaneSighting>();

    expect(await deadPanesTick(deps, seen)).toEqual([]);
    world.screens["w:p1"] = ["agent has stopped\nrestarting"];
    expect(await deadPanesTick(deps, seen)).toEqual([]);
    expect(await deadPanesTick(deps, seen)).toEqual(["DEAD_PANE w:p1"]);

    const [pane] = world.panes;
    if (pane) pane.agent_status = "idle";
    expect(await deadPanesTick(deps, seen)).toEqual([]);
    if (pane) pane.agent_status = "unknown";
    await deps.clock.sleep(60 * MIN);
    expect(await deadPanesTick(deps, seen)).toEqual([]);
    expect(await deadPanesTick(deps, seen)).toEqual(["DEAD_PANE w:p1"]);
  });

  test("a pane that stays dead is reported once an hour, also when it flickers", async () => {
    const { deps, world } = makeDeps(newWorld());
    addPane(world, "w:p1", "unknown");
    world.screens["w:p1"] = ["agent has stopped"];
    const seen = new Map<string, PaneSighting>();
    expect(await sweep(deps, seen, 12)).toEqual(["DEAD_PANE w:p1"]);
    const [pane] = world.panes;
    if (pane) pane.agent_status = "idle";
    await deadPanesTick(deps, seen);
    if (pane) pane.agent_status = "unknown";
    expect(await sweep(deps, seen, 12)).toEqual(["DEAD_PANE w:p1"]);
  });

  test("patterns match in any letter case", async () => {
    const { deps, world } = makeDeps(newWorld(), { deadPanePatterns: ["Has Stopped"] });
    addPane(world, "w:p1", "unknown");
    world.screens["w:p1"] = ["AGENT HAS STOPPED"];
    expect(await sweep(deps, new Map(), 2)).toEqual(["DEAD_PANE w:p1"]);
  });

  test("the lead's own pane, ignored panes and foreign workspaces are never looked at", async () => {
    const { deps, world } = makeDeps(newWorld(), { leadPane: "w:p1", ignorePanes: ["w:p2"], workspaces: ["w"] });
    addPane(world, "w:p1", "unknown");
    addPane(world, "w:p2", "unknown");
    addPane(world, "x:p3", "unknown", "x");
    for (const id of ["w:p1", "w:p2", "x:p3"]) world.screens[id] = ["agent has stopped"];
    expect(await sweep(deps, new Map(), 5)).toEqual([]);
    expect(world.calls.some((argv) => argv[2] === "read")).toBe(false);
  });

  test("a pane herdr lists without an agent is seen: dead by its screen, else unknown once after three ticks", async () => {
    const { deps, world } = makeDeps(newWorld());
    world.panes.push({ pane_id: "w:p1", workspace_id: "w" }, { pane_id: "w:p2", workspace_id: "w" });
    world.screens["w:p1"] = ["agent has stopped", "agent has stopped"];
    world.screens["w:p2"] = ["$"];
    const seen = new Map<string, PaneSighting>();
    expect(await sweep(deps, seen, 2)).toEqual(["DEAD_PANE w:p1"]);
    expect(await sweep(deps, seen, 1)).toEqual(["UNKNOWN_PANE w:p2"]);
    expect(await sweep(deps, seen, 9)).toEqual([]);
  });

  test("a pane that is identified in time is not unknown, and a closed one is forgotten", async () => {
    const { deps, world } = makeDeps(newWorld());
    addPane(world, "w:p1", "unknown");
    world.screens["w:p1"] = ["$"];
    const seen = new Map<string, PaneSighting>();
    await sweep(deps, seen, 2);
    const [pane] = world.panes;
    if (pane) pane.agent_status = "working";
    expect(await sweep(deps, seen, 1)).toEqual([]);
    if (pane) pane.agent_status = "unknown";
    expect(await sweep(deps, seen, 2)).toEqual([]);
    world.panes = [];
    await sweep(deps, seen, 1);
    expect(seen.size).toBe(0);
  });

  test("a pane that closes during the sweep does not stop it", async () => {
    const { deps, world } = makeDeps(newWorld());
    addPane(world, "w:p1", "unknown");
    addPane(world, "w:p2", "unknown");
    world.screens["w:p2"] = ["agent has stopped"];
    const run = fakeRunner(world);
    const herdr = new Herdr((argv) =>
      argv[2] === "read" && argv[3] === "w:p1" ? Promise.resolve({ code: 1, out: "", err: "no pane" }) : run(argv),
    );
    expect(await sweep({ ...deps, herdr }, new Map(), 2)).toEqual(["DEAD_PANE w:p2"]);
  });

  test("ignores panes with a healthy status", async () => {
    const { deps, world } = makeDeps(newWorld());
    addPane(world, "w:p1", "idle");
    world.screens["w:p1"] = ["agent has stopped"];
    expect(await sweep(deps, new Map(), 3)).toEqual([]);
  });
});

describe("guard", () => {
  test("ALERT/CLEAR and COMPUTE transitions fire exactly on change", async () => {
    const { deps, sample } = makeDeps(newWorld());

    let step = await guardTick(deps, { alert: false, busy: false });
    expect(step.lines).toEqual([]);

    sample.load1 = 200;
    step = await guardTick(deps, step.next);
    expect(step.lines).toEqual(["HOST_GUARD ALERT load1 200>150", "COMPUTE_BUSY"]);

    step = await guardTick(deps, step.next);
    expect(step.lines).toEqual([]);

    sample.load1 = 1;
    step = await guardTick(deps, step.next);
    expect(step.lines).toEqual(["HOST_GUARD CLEAR", "COMPUTE_READY"]);
  });

  test("memory and disk breaches raise the alert with reasons", async () => {
    const { deps, sample } = makeDeps(newWorld());
    sample.memFreePct = 5;
    sample.diskFreeGb = 10;
    const step = await guardTick(deps, { alert: false, busy: false });
    expect(step.lines).toEqual(["HOST_GUARD ALERT mem 5%<20%, disk 10GB<50GB"]);
  });
});

describe("can-launch", () => {
  test("holds once panesMax is reached but never on CPU load", async () => {
    const { deps, world, sample } = makeDeps(newWorld(), {
      guard: { ...state.config.guard, panesMax: 2 },
    });
    sample.load1 = 999;
    addPane(world, "w:p1", "idle");
    expect(await canLaunch(deps)).toEqual({ lines: ["CAN_LAUNCH"], code: 0 });

    addPane(world, "w:p2", "idle");
    expect(await canLaunch(deps)).toEqual({ lines: ["HOLD panes 2>=2"], code: 4 });
  });

  test("panesMax 0 switches the pane limit off, for can-launch and for guard", async () => {
    const { deps, world } = makeDeps(newWorld(), { guard: { ...state.config.guard, panesMax: 0 } });
    addPane(world, "w:p1", "idle");
    expect(await canLaunch(deps)).toEqual({ lines: ["CAN_LAUNCH"], code: 0 });
    expect((await guardTick(deps, { alert: false, busy: false })).lines).toEqual([]);
  });

  test("guard alerts only above panesMax: a full host is at its limit, not over it", async () => {
    const { deps, world } = makeDeps(newWorld(), { guard: { ...state.config.guard, panesMax: 1 } });
    addPane(world, "w:p1", "idle");
    const full = await guardTick(deps, { alert: false, busy: false });
    expect(full.lines).toEqual([]);
    addPane(world, "w:p2", "idle");
    expect((await guardTick(deps, full.next)).lines).toEqual(["HOST_GUARD ALERT panes 2>1"]);
  });

  test("holds on low memory and low disk", async () => {
    const { deps, sample } = makeDeps(newWorld());
    sample.memFreePct = 5;
    sample.diskFreeGb = 1;
    expect(await canLaunch(deps)).toEqual({ lines: ["HOLD mem 5%<20%, disk 1GB<50GB"], code: 4 });
  });
});
