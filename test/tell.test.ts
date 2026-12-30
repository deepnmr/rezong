import { afterEach, beforeEach, expect, test } from "bun:test";

import type { FlowDeps } from "../src/flow.ts";
import { Herdr } from "../src/herdr.ts";
import { Journal } from "../src/journal.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { tellLane } from "../src/tell.ts";
import { fakeClock, fakeRunner, newWorld, withState, type World } from "./fakes.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");

const lane = (extra: Partial<Lane> = {}): Lane => ({
  key: "alpha",
  title: "Alpha",
  brief: "/b.md",
  done: "cmd true",
  cwd: "/repo",
  model: "m",
  pane: "w:p1",
  tab: "w:t1",
  openedAt: new Date(START).toISOString(),
  status: "working",
  lastActivityAt: START - 60_000,
  history: [],
  ...extra,
});

let state: ReturnType<typeof withState>;
let world: World;
let deps: FlowDeps;
beforeEach(() => {
  state = withState();
  world = newWorld();
  const run = fakeRunner(world);
  deps = {
    config: state.config,
    herdr: new Herdr(run),
    registry: new Registry(state.config.stateDir),
    journal: new Journal(state.config.stateDir),
    clock: fakeClock(START),
    run,
  };
});
afterEach(() => {
  state.done();
});

test("tell delivers the text and counts as activity", async () => {
  await deps.registry.write(lane());
  world.waitStates["w:p1"] = "working";
  expect(await tellLane(deps, "alpha", "Use port 8080.")).toEqual({ lines: ["TOLD alpha working"], code: 0 });
  expect(world.prompts).toEqual([{ pane: "w:p1", text: "Use port 8080." }]);
  const saved = await deps.registry.read("alpha");
  expect(saved?.lastActivityAt).toBe(START);
  expect(saved?.done).toBe("cmd true");
});

test("follow-up work replaces the done signals, and the lane is told them", async () => {
  await deps.registry.write(lane({ status: "not-done" }));
  expect((await tellLane(deps, "alpha", "Now the footer.", "file /tmp/footer.txt")).code).toBe(0);
  expect(world.prompts[0]?.text).toBe("Now the footer. Your done signals are now: file /tmp/footer.txt");
  const saved = await deps.registry.read("alpha");
  expect(saved?.done).toBe("file /tmp/footer.txt");
  expect(saved?.status).toBe("working");
});

test("text that may not have arrived is TELL_UNVERIFIED, and the new signals already hold the lane open", async () => {
  await deps.registry.write(lane());
  world.waitStates["w:p1"] = "timeout";
  const slow = await tellLane(deps, "alpha", "x", "file /tmp/new.txt");
  expect(slow).toEqual({ lines: ["TELL_UNVERIFIED alpha no answer from the pane"], code: 3 });
  expect((await deps.registry.read("alpha"))?.done).toBe("file /tmp/new.txt");
  expect((await deps.registry.read("alpha"))?.lastActivityAt).toBe(START - 60_000);

  world.waitStates["w:p1"] = "error";
  const failed = await tellLane(deps, "alpha", "x");
  expect(failed.code).toBe(3);
  expect(failed.lines[0]).toStartWith("TELL_UNVERIFIED alpha herdr failed");
});

test("lanes that must not be talked to are refused before anything is typed", async () => {
  expect((await tellLane(deps, "alpha", "x")).lines[0]).toContain("unknown lane");
  const cases: [Partial<Lane>, string][] = [
    [{ status: "closed" }, "reopen"],
    [{ status: "paused" }, "resume"],
    [{ status: "done-claimed" }, "object-done"],
  ];
  for (const [extra, hint] of cases) {
    await deps.registry.write(lane(extra));
    const refused = await tellLane(deps, "alpha", "x");
    expect(refused.code).toBe(1);
    expect(refused.lines[0]).toContain(hint);
  }
  await deps.registry.write(lane());
  expect((await tellLane(deps, "alpha", "x", "nonsense here")).code).toBe(1);
  expect(world.prompts).toEqual([]);
  expect((await deps.registry.read("alpha"))?.done).toBe("cmd true");
});
