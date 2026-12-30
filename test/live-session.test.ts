import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Herdr } from "../src/herdr.ts";
import { laneSession, paneSession, processTable, type SessionDeps } from "../src/live-session.ts";
import { sessionDirFor } from "../src/sessions.ts";
import { fakeClock, fakeRunner, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T01:00:00.000Z");
const SEC = 1000;
const id = (digit: number): string => `0f9d2c4e-1a2b-4c3d-8e9f-00000000000${digit}`;

let state: ReturnType<typeof withState>;
let world: World;
let deps: SessionDeps;
beforeEach(() => {
  state = withState();
  world = newWorld();
  world.panes.push({ pane_id: "w:p1", workspace_id: "w", agent: "numaru", agent_status: "idle", cwd: "/repo" });
  const run = fakeRunner(world);
  deps = { config: state.config, herdr: new Herdr(run), run, clock: fakeClock(T0) };
});
afterEach(() => {
  state.done();
});

// The fake's `pane process-info` answers with pid 2 for the agent.
const root = { pid: 2, ppid: 1, elapsed: "01:00", command: "nmr" };
const child = (pid: number, ppid: number, elapsed: string, session: string, command = "bash -c x") => ({
  pid,
  ppid,
  elapsed,
  command: `${command} HOME=/h PI_SESSION_ID=${session} LANG=C`,
});
const putSession = (atMs: number, session: string, opening = "hello"): void => {
  const dir = sessionDirFor(state.config.sessionsDir, "/repo");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date(atMs).toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const line = { type: "message", message: { role: "user", content: opening } };
  writeFileSync(join(dir, `${stamp}_${session}.jsonl`), `${JSON.stringify(line)}\n`);
};
const pane = { paneId: "w:p1", cwd: "/repo" };
const lane = { key: "k1", pane: "w:p1", cwd: "/repo", openedAt: new Date(T0 - 60 * SEC).toISOString() };

test("processTable reads pid, parent, age and command from ps", async () => {
  world.processes = [
    { pid: 2, ppid: 1, elapsed: "05", command: "nmr" },
    { pid: 3, ppid: 2, elapsed: "02:03", command: "bash -c a  b" },
    { pid: 4, ppid: 2, elapsed: "1-02:03:04", command: "x" },
  ];
  expect(await processTable(deps.run)).toEqual([
    { pid: 2, ppid: 1, ageMs: 5 * SEC, command: "nmr" },
    { pid: 3, ppid: 2, ageMs: 123 * SEC, command: "bash -c a  b" },
    { pid: 4, ppid: 2, ageMs: 93_784 * SEC, command: "x" },
  ]);
});

test("the environment of the newest child names the session the pane is in now", async () => {
  world.processes = [root, child(3, 2, "00:50", id(1)), child(4, 2, "00:05", id(2)), child(9, 1, "00:01", id(3))];
  expect((await paneSession(deps, pane, new Set())).live).toBe(id(2));
});

test("processes under a nested nmr belong to that one, not to the pane", async () => {
  world.processes = [
    root,
    child(3, 2, "00:50", id(1), "/usr/bin/nmr -p helper"),
    child(4, 3, "00:05", id(2)),
  ];
  expect((await paneSession(deps, pane, new Set())).live).toBe(id(1));
});

test("an id the agent itself inherited from outside is not its session", async () => {
  world.processes = [child(2, 1, "01:00", id(1), "nmr"), child(3, 2, "00:50", id(1))];
  expect((await paneSession(deps, pane, new Set())).live).toBeUndefined();
});

test("without a child: the --session argument, then the only file begun within three minutes of the start", async () => {
  world.processes = [{ ...root, command: `nmr --session ${id(4)}` }];
  expect(await paneSession(deps, pane, new Set())).toEqual({ started: id(4) });

  world.processes = [{ ...root, elapsed: "10:00" }];
  const start = T0 - 600 * SEC;
  putSession(start - 60 * SEC, id(1));
  putSession(start + 20 * SEC, id(2));
  putSession(start + 200 * SEC, id(3));
  expect(await paneSession(deps, pane, new Set())).toEqual({ started: id(2) });

  // Two candidates: no guess, unless one is known to belong to another lane.
  putSession(start + 90 * SEC, id(5));
  expect(await paneSession(deps, pane, new Set())).toEqual({});
  expect(await paneSession(deps, pane, new Set([id(5)]))).toEqual({ started: id(2) });
});

test("a pane whose agent has ended, and a failing ps, give no session", async () => {
  world.processes = [root, child(3, 2, "00:05", id(1))];
  world.shellInFront.push("w:p1");
  expect(await paneSession(deps, pane, new Set())).toEqual({});
  world.shellInFront = [];
  delete world.processes;
  expect(await paneSession(deps, pane, new Set())).toEqual({});
});

test("laneSession: live child, then the recorded id, then the lane marker, then the start window", async () => {
  world.processes = [root];
  putSession(T0 - 50 * SEC, id(1));
  expect(await laneSession(deps, lane, new Set())).toBe(id(1));
  putSession(T0 - 45 * SEC, id(2), "You are the k1 lane");
  expect(await laneSession(deps, lane, new Set())).toBe(id(2));
  expect(await laneSession(deps, { ...lane, session: id(3) }, new Set())).toBe(id(3));
  world.processes = [root, child(3, 2, "00:05", id(4))];
  expect(await laneSession(deps, { ...lane, session: id(3) }, new Set())).toBe(id(4));
});
