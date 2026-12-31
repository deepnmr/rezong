import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { Herdr } from "../src/herdr.ts";
import { inboxCommand, type InboxDeps } from "../src/inbox.ts";
import { Journal } from "../src/journal.ts";
import { takeLock } from "../src/lock.ts";
import { Registry } from "../src/registry.ts";
import { fakeClock, fakeRunner, inputScreen, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const LEAD = "w:p0";

let state: ReturnType<typeof withState>;
let world: World;
let deps: InboxDeps;
beforeEach(async () => {
  state = withState();
  world = newWorld();
  world.screens[LEAD] = [inputScreen()];
  deps = {
    config: { ...state.config, leadPane: LEAD },
    herdr: new Herdr(fakeRunner(world), async () => {}),
    registry: new Registry(state.config.stateDir),
    journal: new Journal(state.config.stateDir),
    clock: fakeClock(T0),
  };
  await deps.registry.write({
    key: "alpha", title: "a", brief: "/b.md", done: "cmd true", cwd: "/repo", model: "m", pane: "w:p1", tab: "w:t1",
    openedAt: new Date(T0).toISOString(), status: "working", lastActivityAt: T0, history: [],
  });
  await deps.journal.report("alpha", "question", "A\nor B?", T0);
});
afterEach(() => {
  state.done();
});

const leadIs = (status: string): void => {
  world.panes = [{ pane_id: LEAD, workspace_id: "w", agent: "numaru", agent_status: status }];
};
const inbox = async (flush: boolean, callerPane?: string): Promise<{ lines: string[]; code: number }> => {
  const lines: string[] = [];
  const code = await inboxCommand(deps, (line) => lines.push(line), { flush, callerPane });
  return { lines, code };
};
const EMPTY = { lines: ["INBOX_EMPTY"], code: 0 };

test("inbox shows what waits and changes nothing", async () => {
  leadIs("idle");
  for (const _ of [1, 2])
    expect(await inbox(false)).toEqual({
      lines: [`INBOX alpha | question | ${new Date(T0).toISOString()} | A or B?`, `INBOX_WAITING ${LEAD} reports=1 lead=free`],
      code: 0,
    });
  expect(world.prompts).toEqual([]);
});

test("--flush gives it to a free lead, once", async () => {
  leadIs("idle");
  expect(await inbox(true, "w:p7")).toEqual({ lines: [`INBOX_SENT ${LEAD} reports=1 delivery=delivered`], code: 0 });
  expect(world.prompts).toEqual([{ pane: LEAD, text: "[REPORT] alpha | question | A or B?" }]);
  expect(await inbox(true)).toEqual(EMPTY);
  expect(await inbox(false)).toEqual(EMPTY);
});

test("--flush leaves it waiting for a busy lead and says so with exit 3", async () => {
  leadIs("working");
  expect(await inbox(true)).toEqual({ lines: [`INBOX_WAITING ${LEAD} reports=1 lead=busy`], code: 3 });
  expect(world.prompts).toEqual([]);
});

test("--flush in the lead's own pane prints it there, since a lead that runs a command is at work", async () => {
  leadIs("working");
  expect(await inbox(true, LEAD)).toEqual({ lines: ["REPORT alpha | question | A or B?"], code: 0 });
  expect(world.prompts).toEqual([]);
  expect(await inbox(true, LEAD)).toEqual(EMPTY);
});

test("without a lead pane the reports are left to watch", async () => {
  deps = { ...deps, config: { ...deps.config, leadPane: "" } };
  expect(await inbox(true)).toEqual({ lines: ["INBOX_WAITING - reports=1 lead=none"], code: 3 });
});

test("while another process is sending, nothing is sent or printed a second time", async () => {
  leadIs("idle");
  const release = takeLock(join(state.config.stateDir, "inbox.lock"));
  for (const caller of [undefined, LEAD])
    expect(await inbox(true, caller)).toEqual({ lines: [`INBOX_WAITING ${LEAD} reports=1 lead=busy`], code: 3 });
  expect(world.prompts).toEqual([]);
  release?.();
  expect((await inbox(true)).code).toBe(0);
});
