import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { FlowDeps } from "../src/flow.ts";
import { Herdr } from "../src/herdr.ts";
import { Journal } from "../src/journal.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { pauseLane, resumeLane } from "../src/pause.ts";
import { fakeClock, fakeRunner, newWorld, withState, type World } from "./fakes.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");

const lane = (key: string, extra: Partial<Lane> = {}): Lane => ({
  key,
  title: `Lane ${key}`,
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
  };
  world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" });
});

afterEach(() => {
  state.done();
});

describe("pauseLane", () => {
  test("confirmed on 'Goal paused.': status paused, escape sent once", async () => {
    await registry.write(lane("alpha"));
    world.screens["w:p1"] = ["agent running...", "turn stopped\nGoal paused."];
    const result = await pauseLane(deps, "alpha");
    expect(result.code).toBe(0);
    expect(result.lines).toEqual(["PAUSED alpha"]);
    const saved = await registry.read("alpha");
    expect(saved?.status).toBe("paused");
    expect(saved?.pausedFrom).toBe("working");
    expect(world.keys).toEqual([{ pane: "w:p1", keys: "escape" }]);
    expect(world.prompts).toEqual([{ pane: "w:p1", text: "/goal pause" }]);
  });

  test("'No active goal.' also confirms a pause", async () => {
    await registry.write(lane("alpha", { status: "not-done" }));
    world.screens["w:p1"] = ["No active goal."];
    const result = await pauseLane(deps, "alpha");
    expect(result.code).toBe(0);
    expect(result.lines).toEqual(["PAUSED alpha"]);
    const saved = await registry.read("alpha");
    expect(saved?.status).toBe("paused");
    expect(saved?.pausedFrom).toBe("not-done");
  });

  test("unconfirmed after 8 reads: status kept, code 3", async () => {
    await registry.write(lane("alpha"));
    world.screens["w:p1"] = ["still typing"];
    const result = await pauseLane(deps, "alpha");
    expect(result.code).toBe(3);
    expect(result.lines).toEqual(["PAUSE_UNVERIFIED alpha still typing"]);
    expect((await registry.read("alpha"))?.status).toBe("working");
    expect(world.keys).toEqual([]);
    const reads = world.calls.filter((argv) => argv[1] === "pane" && argv[2] === "read");
    expect(reads).toHaveLength(8);
  });

  test("already paused: PAUSED <key> already, code 0, nothing sent", async () => {
    await registry.write(lane("alpha", { status: "paused", pausedFrom: "working" }));
    const result = await pauseLane(deps, "alpha");
    expect(result.code).toBe(0);
    expect(result.lines).toEqual(["PAUSED alpha already"]);
    expect(world.prompts).toEqual([]);
  });

  test("pane gone: PAUSE_UNVERIFIED <key> pane gone, code 3", async () => {
    await registry.write(lane("alpha", { pane: "w:p99" }));
    const result = await pauseLane(deps, "alpha");
    expect(result.code).toBe(3);
    expect(result.lines).toEqual(["PAUSE_UNVERIFIED alpha pane gone"]);
    expect((await registry.read("alpha"))?.status).toBe("working");
  });

  test("unknown lane: refused, code 2", async () => {
    const result = await pauseLane(deps, "ghost");
    expect(result.code).toBe(2);
  });
});

describe("resumeLane", () => {
  test("restores not-done when pausedFrom was not-done and 'Goal resumed.' shows", async () => {
    await registry.write(lane("alpha", { status: "paused", pausedFrom: "not-done", lastActivityAt: 1 }));
    world.screens["w:p1"] = ["Goal resumed."];
    clock.advance(60_000);
    const result = await resumeLane(deps, "alpha");
    expect(result.code).toBe(0);
    expect(result.lines).toEqual(["RESUMED alpha"]);
    const saved = await registry.read("alpha");
    expect(saved?.status).toBe("not-done");
    expect(saved?.pausedFrom).toBeUndefined();
    expect(saved?.lastActivityAt).toBe(clock.now());
    expect(world.prompts).toEqual([{ pane: "w:p1", text: "/goal resume" }]);
  });

  test("'No active goal.' also confirms a resume, defaulting to working", async () => {
    await registry.write(lane("alpha", { status: "paused" }));
    world.screens["w:p1"] = ["No active goal."];
    const result = await resumeLane(deps, "alpha");
    expect(result.code).toBe(0);
    expect((await registry.read("alpha"))?.status).toBe("working");
  });

  test("unconfirmed resume keeps the paused status and exits 3", async () => {
    await registry.write(lane("alpha", { status: "paused", pausedFrom: "working" }));
    world.screens["w:p1"] = ["spinner"];
    const result = await resumeLane(deps, "alpha");
    expect(result.code).toBe(3);
    expect(result.lines).toEqual(["RESUME_UNVERIFIED alpha spinner"]);
    expect((await registry.read("alpha"))?.status).toBe("paused");
  });
});
