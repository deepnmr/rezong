import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { claimDone, closeLane, objectDone, watchTick, type FlowDeps } from "../src/flow.ts";
import { Herdr } from "../src/herdr.ts";
import { Journal } from "../src/journal.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { fakeClock, fakeRunner, MERGE_SHA, newWorld, withState, type World } from "./fakes.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");

const lane = (key: string, extra: Partial<Lane> = {}): Lane => ({
  key,
  title: `Lane ${key}`,
  thread: "slack:T1",
  brief: `/state/lanes/${key}.brief.md`,
  done: "cmd true",
  cwd: "/repo",
  model: "anthropic/claude-fable-5",
  pane: "w:p1",
  tab: "w:t1",
  openedAt: new Date(START).toISOString(),
  status: "working",
  lastActivityAt: START,
  history: [{ at: new Date(START).toISOString(), status: "working" }],
  ...extra,
});

let state: ReturnType<typeof withState>;
let world: World;
let clock: ReturnType<typeof fakeClock>;
let deps: FlowDeps;
let registry: Registry;

beforeEach(() => {
  state = withState();
  world = newWorld();
  clock = fakeClock(START);
  const run = fakeRunner(world);
  registry = new Registry(state.config.stateDir);
  deps = {
    config: state.config,
    herdr: new Herdr(run),
    registry,
    journal: new Journal(state.config.stateDir),
    clock,
    run,
    exists: async (path) => path === "/tmp/present.txt",
  };
});

afterEach(() => {
  state.done();
});

describe("claimDone", () => {
  test("claims by key: sets claim, status done-claimed, prints CLAIMED", async () => {
    await registry.write(lane("alpha"));
    const result = await claimDone(deps, "alpha", "tests pass");
    expect(result.code).toBe(0);
    expect(result.lines).toEqual(["CLAIMED alpha 2026-01-01T00:00:00.000Z"]);
    const saved = await registry.read("alpha");
    expect(saved?.status).toBe("done-claimed");
    expect(saved?.claim).toEqual({ at: "2026-01-01T00:00:00.000Z", evidence: "tests pass" });
  });

  test("without a key, resolves the lane whose pane is the caller's", async () => {
    await registry.write(lane("alpha", { pane: "w:p7" }));
    await registry.write(lane("beta", { pane: "w:p8" }));
    const result = await claimDone(deps, undefined, "done", "w:p8");
    expect(result.code).toBe(0);
    expect(result.lines[0]).toStartWith("CLAIMED beta ");
    expect((await registry.read("beta"))?.status).toBe("done-claimed");
    expect((await registry.read("alpha"))?.status).toBe("working");
  });

  test("refuses a closed lane and an unknown lane", async () => {
    await registry.write(lane("alpha", { status: "closed" }));
    const closed = await claimDone(deps, "alpha", "e");
    expect(closed.code).toBe(1);
    expect((await registry.read("alpha"))?.claim).toBeUndefined();
    const unknown = await claimDone(deps, "nope", "e");
    expect(unknown.code).toBe(1);
  });
});

describe("objectDone", () => {
  test("inside the window: clears the claim, prompts the pane, restores working", async () => {
    await registry.write(lane("alpha"));
    await claimDone(deps, "alpha", "evidence");
    clock.advance(2 * 60_000);
    const result = await objectDone(deps, "alpha", "tests are red");
    expect(result.code).toBe(0);
    expect(result.lines).toEqual(["OBJECTED alpha"]);
    const saved = await registry.read("alpha");
    expect(saved?.status).toBe("working");
    expect(saved?.claim).toBeUndefined();
    expect(saved?.objection?.reason).toBe("tests are red");
    expect(world.prompts).toEqual([
      { pane: "w:p1", text: "Done objection: tests are red. Keep working and claim again with evidence." },
    ]);
  });

  test("outside the window or without a claim: OBJECT_TOO_LATE, code 2", async () => {
    await registry.write(lane("alpha"));
    await claimDone(deps, "alpha", "evidence");
    clock.advance(6 * 60_000);
    const late = await objectDone(deps, "alpha", "too slow");
    expect(late.code).toBe(2);
    expect(late.lines).toEqual(["OBJECT_TOO_LATE alpha"]);
    expect((await registry.read("alpha"))?.status).toBe("done-claimed");

    await registry.write(lane("beta"));
    const noClaim = await objectDone(deps, "beta", "nothing claimed");
    expect(noClaim.code).toBe(2);
    expect(noClaim.lines).toEqual(["OBJECT_TOO_LATE beta"]);
  });
});

describe("closeLane", () => {
  test("all signals ok: SIGNAL OK lines, threadDone hook, tab closed, lane closed", async () => {
    deps.config = {
      ...state.config,
      hooks: { threadDone: ["notify", "--thread", "{thread}", "--key", "{key}", "--text", "{text}"] },
    };
    world.refs["acme/tool#12"] = "MERGED";
    world.commands["bun test"] = 0;
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" });
    await registry.write(
      lane("alpha", { done: "merged acme/tool#12 and file /tmp/present.txt and cmd bun test" }),
    );
    await claimDone(deps, "alpha", "all green");

    const result = await closeLane(deps, "alpha", "shipped");
    expect(result.code).toBe(0);
    expect(result.lines.slice(0, 3)).toEqual([
      `SIGNAL OK merged acme/tool#12 -> MERGED ${MERGE_SHA}`,
      "SIGNAL OK file /tmp/present.txt -> present",
      "SIGNAL OK cmd bun test -> exit 0",
    ]);
    expect(result.lines[3]).toStartWith("CLOSED alpha {");
    const summary = JSON.parse((result.lines[3] as string).slice("CLOSED alpha ".length)) as {
      checks: unknown[];
      note?: string;
    };
    expect(summary.checks).toHaveLength(3);
    expect(summary.note).toBe("shipped");
    expect(world.calls).toContainEqual([
      "notify",
      "--thread",
      "slack:T1",
      "--key",
      "alpha",
      "--text",
      "all green",
    ]);
    expect(world.tabsClosed).toEqual(["w:t1"]);
    expect((await registry.read("alpha"))?.status).toBe("closed");
  });

  test("a failing signal: SIGNAL FAIL, not-done, code 2, tab stays open", async () => {
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" });
    await registry.write(lane("alpha", { done: "cmd bun test" }));
    await claimDone(deps, "alpha", "hopeful");
    const result = await closeLane(deps, "alpha");
    expect(result.code).toBe(2);
    expect(result.lines).toEqual(["SIGNAL FAIL cmd bun test -> exit 1"]);
    expect(world.tabsClosed).toEqual([]);
    expect((await registry.read("alpha"))?.status).toBe("not-done");
  });
});

describe("changes made while a close is checking", () => {
  // The done check of alpha runs this first, as if another process had done it.
  const whileChecking = (change: () => Promise<unknown>): void => {
    const run = deps.run;
    deps.run = async (argv, options) => {
      if (argv.includes("check-it")) await change();
      return run(argv, options);
    };
  };

  test("an objection during the automatic close wins: nothing is closed", async () => {
    world.commands["check-it"] = 0;
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" });
    await registry.write(lane("alpha", { done: "cmd check-it" }));
    await claimDone(deps, "alpha", "green");
    clock.advance(6 * 60_000);
    whileChecking(async () => {
      const fresh = (await registry.read("alpha")) as Lane;
      delete fresh.claim;
      await registry.write({ ...fresh, status: "working" });
    });
    const lines = await watchTick(deps, clock.now());
    expect(lines.some((line) => line.startsWith("CLOSE_SKIPPED alpha"))).toBe(true);
    expect((await registry.read("alpha"))?.status).toBe("working");
    expect(world.tabsClosed).toEqual([]);
  });

  test("a new claim made during a failing check is not turned back", async () => {
    await registry.write(lane("alpha", { done: "cmd check-it" }));
    await claimDone(deps, "alpha", "first");
    clock.advance(6 * 60_000);
    whileChecking(async () => claimDone(deps, "alpha", "second"));
    await watchTick(deps, clock.now());
    const saved = await registry.read("alpha");
    expect(saved?.status).toBe("done-claimed");
    expect(saved?.claim?.evidence).toBe("second");
    expect(world.prompts).toEqual([]);
  });
});

describe("watchTick", () => {
  test("announces a new claim exactly once", async () => {
    await registry.write(lane("alpha"));
    await claimDone(deps, "alpha", "evidence");
    const first = await watchTick(deps, clock.now());
    expect(first).toEqual(["LANE_DONE_CLAIMED alpha"]);
    const second = await watchTick(deps, clock.now());
    expect(second).toEqual([]);
  });

  test("auto-closes a claim older than closeAfterMin when signals hold", async () => {
    world.commands["bun test"] = 0;
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" });
    await registry.write(lane("alpha", { done: "cmd bun test" }));
    await claimDone(deps, "alpha", "green");
    clock.advance(6 * 60_000);
    const lines = await watchTick(deps, clock.now());
    expect(lines[0]).toBe("LANE_DONE_CLAIMED alpha");
    expect(lines).toContain("SIGNAL OK cmd bun test -> exit 0");
    expect(lines[lines.length - 1]).toBe("LANE_CLOSED alpha");
    expect(world.tabsClosed).toEqual(["w:t1"]);
    expect((await registry.read("alpha"))?.status).toBe("closed");
  });

  test("a vanished pane never kills the watch tick: the failure becomes a PROMPT_FAIL line", async () => {
    world.waitStates["w:p1"] = "error";
    await registry.write(lane("alpha", { done: "cmd bun test" }));
    await claimDone(deps, "alpha", "hopeful");
    clock.advance(6 * 60_000);
    const lines = await watchTick(deps, clock.now());
    expect(lines.some((line) => line.startsWith("PROMPT_FAIL w:p1"))).toBe(true);
    expect(lines[lines.length - 1]).toBe("LANE_NOT_DONE alpha cmd bun test");
    expect((await registry.read("alpha"))?.status).toBe("not-done");
  });

  test("marks not-done and prompts the lane when verification fails", async () => {
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" });
    await registry.write(lane("alpha", { done: "cmd bun test" }));
    await claimDone(deps, "alpha", "hopeful");
    clock.advance(6 * 60_000);
    const lines = await watchTick(deps, clock.now());
    expect(lines).toContain("SIGNAL FAIL cmd bun test -> exit 1");
    expect(lines[lines.length - 1]).toBe("LANE_NOT_DONE alpha cmd bun test");
    expect((await registry.read("alpha"))?.status).toBe("not-done");
    const prompt = world.prompts[world.prompts.length - 1];
    expect(prompt?.pane).toBe("w:p1");
    expect(prompt?.text).toContain("cmd bun test -> exit 1");
    expect(world.tabsClosed).toEqual([]);
  });
});
