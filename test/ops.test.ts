import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { RezongConfig } from "../src/config.ts";
import { Herdr } from "../src/herdr.ts";
import { Journal } from "../src/journal.ts";
import { bootLines, syncLines, type OpsDeps } from "../src/ops.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { sessionDirFor } from "../src/sessions.ts";
import { fakeClock, fakeRunner, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T01:00:00.000Z");
const UUID = "0f9d2c4e-1a2b-4c3d-8e9f-0123456789ab";
const MIN = 60_000;

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => {
  state.done();
});

const makeDeps = (world: World, over: Partial<RezongConfig> = {}): OpsDeps => {
  const config: RezongConfig = { ...state.config, ...over };
  const run = fakeRunner(world);
  return {
    config,
    run,
    herdr: new Herdr(run),
    registry: new Registry(config.stateDir),
    journal: new Journal(config.stateDir),
    clock: fakeClock(T0),
    configPath: "/cfg/config.json",
  };
};

const makeLane = (over: Partial<Lane> = {}): Lane => ({
  key: "k1",
  title: "T",
  brief: "/b.md",
  done: "file /tmp/x",
  cwd: "/repo",
  model: "m",
  pane: "w:p1",
  tab: "w:t1",
  openedAt: new Date(T0 - 10 * MIN).toISOString(),
  status: "working",
  lastActivityAt: T0 - 10 * MIN,
  history: [],
  ...over,
});

const writeLaneSession = (config: RezongConfig, key: string, atMs: number): void => {
  const dir = sessionDirFor(config.sessionsDir, "/repo");
  mkdirSync(dir, { recursive: true });
  const name = `${new Date(atMs).toISOString().replaceAll(":", "-").replaceAll(".", "-")}_${UUID}.jsonl`;
  writeFileSync(
    join(dir, name),
    `${JSON.stringify({
      type: "message",
      message: { role: "user", content: `ulw. You are the ${key} lane. Read the brief.` },
    })}\n`,
  );
};

test("sync prints the header and one row per lane, with session and agent status", async () => {
  const world = newWorld();
  world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi", agent_status: "working" });
  world.panes.push({ pane_id: "w:p2", workspace_id: "w", tab_id: "w:t2" });
  const deps = makeDeps(world);
  await deps.registry.write(makeLane({ thread: "C1:9" }));
  await deps.registry.write(makeLane({ key: "k2", pane: "w:p2", tab: "w:t2" }));
  writeLaneSession(deps.config, "k1", T0 - 5 * MIN);

  const lines = await syncLines(deps);
  expect(lines[0]).toBe("key | pane | agent_status | session | status | thread");
  expect(lines[1]).toBe(`k1 | w:p1 | working | ${UUID} | working | C1:9`);
  expect(lines[2]).toBe("k2 | w:p2 | - | - | working | -");
  expect(lines.length).toBe(3);
});

test("sync prints VANISHED for live lanes whose pane is gone, not for closed ones", async () => {
  const world = newWorld();
  const deps = makeDeps(world);
  await deps.registry.write(makeLane({ key: "gone", pane: "w:p9" }));
  await deps.registry.write(makeLane({ key: "old", pane: "w:p8", status: "closed" }));

  const lines = await syncLines(deps);
  expect(lines).toContain("VANISHED gone");
  expect(lines).not.toContain("VANISHED old");
});

test("sync prints UNREGISTERED only for watched, unowned, non-lead agent panes", async () => {
  const world = newWorld();
  world.panes.push(
    { pane_id: "w:p1", workspace_id: "w1", agent: "pi", agent_status: "idle" },
    { pane_id: "w:p2", workspace_id: "w2", agent: "pi", agent_status: "idle" },
    { pane_id: "w:p3", workspace_id: "w1", agent: "pi", agent_status: "idle" },
    { pane_id: "w:p4", workspace_id: "w1", agent: "pi", agent_status: "idle" },
    { pane_id: "w:p5", workspace_id: "w1", agent: "pi", agent_status: "idle" },
    { pane_id: "w:p6", workspace_id: "w1" },
  );
  const deps = makeDeps(world, { workspaces: ["w1"], ignorePanes: ["w:p4"], leadPane: "w:p3" });
  await deps.registry.write(makeLane({ key: "owned", pane: "w:p5" }));

  const lines = await syncLines(deps);
  const unregistered = lines.filter((line) => line.startsWith("UNREGISTERED"));
  expect(unregistered).toEqual(["UNREGISTERED w:p1 session=- title=-"]);
});

test("boot prints config/state, the sync table, last reports and pending claim ages", async () => {
  const world = newWorld();
  world.panes.push(
    { pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "idle" },
    { pane_id: "w:p2", workspace_id: "w", agent: "pi", agent_status: "idle" },
  );
  const deps = makeDeps(world);
  await deps.registry.write(makeLane());
  await deps.registry.write(
    makeLane({
      key: "k2",
      pane: "w:p2",
      status: "done-claimed",
      claim: { at: new Date(T0 - 3 * MIN - 30_000).toISOString(), evidence: "done" },
    }),
  );
  await deps.journal.report("k1", "milestone", "halfway", T0 - MIN);

  const { lines, code } = await bootLines(deps);
  expect(code).toBe(0);
  expect(lines[0]).toBe("CONFIG /cfg/config.json");
  expect(lines[1]).toBe(`STATE ${deps.config.stateDir}`);
  expect(lines).toContain("key | pane | agent_status | session | status | thread");
  expect(lines).toContain("LAST k1 | milestone | halfway");
  expect(lines).toContain("LAST k2 | none");
  expect(lines).toContain("CLAIM k2 3m");
});

test("boot returns code 1 when the state dir is unreadable", async () => {
  const world = newWorld();
  const deps = makeDeps(world, { stateDir: join(state.dir, "not-a-dir") });
  writeFileSync(deps.config.stateDir, "plain file, not a directory");

  const { lines, code } = await bootLines(deps);
  expect(code).toBe(1);
  expect(lines[0]).toBe("CONFIG /cfg/config.json");
  expect(lines.some((line) => line.startsWith("ERROR state dir unreadable"))).toBe(true);
});

test("boot tolerates a missing state dir as a fresh install", async () => {
  const world = newWorld();
  const deps = makeDeps(world, { stateDir: join(state.dir, "never-created") });

  const { lines, code } = await bootLines(deps);
  expect(code).toBe(0);
  expect(lines).toContain("key | pane | agent_status | session | status | thread");
});

const child = (session: string) => [
  { pid: 2, ppid: 1, elapsed: "01:00", command: "nmr" },
  { pid: 3, ppid: 2, elapsed: "00:05", command: `bash PI_SESSION_ID=${session}` },
];
const OTHER = "0f9d2c4e-1a2b-4c3d-8e9f-ffffffffffff";

test("sync names a session switched inside the pane; only --write records it", async () => {
  const world = newWorld();
  world.panes.push({ pane_id: "w:p1", workspace_id: "w", agent: "numaru", agent_status: "working", cwd: "/repo" });
  world.processes = child(OTHER);
  const deps = makeDeps(world);
  await deps.registry.write(makeLane({ session: UUID }));

  const lines = await syncLines(deps);
  expect(lines[1]).toBe(`k1 | w:p1 | working | ${OTHER} | working | -`);
  expect(lines).toContain(`SESSION_CHANGED k1 ${UUID} -> ${OTHER}`);
  expect((await deps.registry.read("k1"))?.session).toBe(UUID);

  expect(await syncLines(deps, { write: true })).toContain(`SESSION_SAVED k1 ${OTHER}`);
  expect((await deps.registry.read("k1"))?.session).toBe(OTHER);
  const settled = await syncLines(deps, { write: true });
  expect(settled.filter((line) => line.startsWith("SESSION_"))).toEqual([]);
});

test("sync shows session and title of a pane without a lane, on one line", async () => {
  const world = newWorld();
  world.panes.push({ pane_id: "w:p1", workspace_id: "w", agent: "numaru", terminal_title: "fix\nthe gate" });
  world.processes = child(OTHER);
  expect(await syncLines(makeDeps(world))).toContain(`UNREGISTERED w:p1 session=${OTHER} title=fix the gate`);
});

test("closed lanes leave the table unless all are asked for, and no longer own their pane", async () => {
  const world = newWorld();
  world.panes.push({ pane_id: "w:p1", workspace_id: "w", agent: "numaru" });
  const deps = makeDeps(world);
  await deps.registry.write(makeLane({ key: "old", status: "closed", session: UUID, thread: "C1:9" }));

  const lines = await syncLines(deps);
  expect(lines).toEqual([lines[0] as string, "CLOSED_LANES 1", "UNREGISTERED w:p1 session=- title=-"]);
  expect(await syncLines(deps, { all: true })).toContain(`old | w:p1 | - | ${UUID} | closed | C1:9`);
  expect((await bootLines(deps)).lines).not.toContain("LAST old | none");
});

test("boot names lanes that claimed a part, and why watch left them", async () => {
  const deps = makeDeps(newWorld());
  const partial = { at: new Date(T0 - 7 * MIN).toISOString(), progress: { done: 3, total: 5 }, remaining: ["a"], held: "it made no progress" };
  await deps.registry.write(makeLane({ status: "partial-claimed", partial }));
  expect((await bootLines(deps)).lines).toContain("PARTIAL k1 3/5 7m held: it made no progress");
});

test("boot and sync name a lane file they cannot read, and boot fails", async () => {
  const deps = makeDeps(newWorld());
  await deps.registry.write(makeLane());
  const path = join(deps.config.stateDir, "lanes", "k2.json");
  writeFileSync(path, '{"key":"k2",');
  const { lines, code } = await bootLines(deps);
  expect(code).toBe(1);
  expect(lines.find((line) => line.startsWith("LANE_UNREADABLE"))).toStartWith(`LANE_UNREADABLE k2 lane k2 is unreadable: ${path}: `);
  expect(lines).toContain("LAST k1 | none");
  expect((await syncLines(deps)).some((line) => line.startsWith("LANE_UNREADABLE k2 "))).toBe(true);
});
