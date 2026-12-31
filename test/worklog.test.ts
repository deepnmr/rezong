import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

import { Worklog } from "../src/worklog.ts";
import { withState } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");

let state: ReturnType<typeof withState>;
let worklog: Worklog;
beforeEach(() => {
  state = withState();
  worklog = new Worklog(state.config.stateDir);
});
afterEach(() => {
  state.done();
});

describe("Worklog", () => {
  test("add returns an 8-hex id and list folds in add order", async () => {
    const first = await worklog.add("fix the build", "slack", T0);
    const second = await worklog.add("fix the build", "telegram", T0);
    expect(first.id).toMatch(/^[0-9a-f]{8}$/);
    expect(second.id).toMatch(/^[0-9a-f]{8}$/);
    expect(first.id).not.toBe(second.id);
    const all = await worklog.list(false);
    expect(all.map((entry) => entry.id)).toEqual([first.id, second.id]);
    expect(all[0]).toEqual({
      id: first.id,
      at: "2026-01-01T00:00:00.000Z",
      title: "fix the build",
      source: "slack",
      notes: [],
    });
  });

  test("note appends and shows in the folded view", async () => {
    const entry = await worklog.add("ship release", "slack", T0);
    await worklog.note(entry.id, "tests green", T0 + 1000);
    await worklog.note(entry.id, "tagged v1", T0 + 2000);
    const [folded] = await worklog.list(false);
    expect(folded?.notes).toEqual(["tests green", "tagged v1"]);
  });

  test("note throws on unknown and on closed ids", async () => {
    expect(worklog.note("deadbeef", "x", T0)).rejects.toThrow("unknown id");
    const entry = await worklog.add("ship", "slack", T0);
    await worklog.close(entry.id, "shipped", T0 + 1000);
    expect(worklog.note(entry.id, "late note", T0 + 2000)).rejects.toThrow("closed");
  });

  test("close throws on unknown id, is idempotent with the same result, conflicts otherwise", async () => {
    expect(worklog.close("deadbeef", "x", T0)).rejects.toThrow("unknown id");
    const entry = await worklog.add("ship", "slack", T0);
    await worklog.close(entry.id, "shipped", T0 + 1000);
    await worklog.close(entry.id, "shipped", T0 + 2000);
    expect(worklog.close(entry.id, "abandoned", T0 + 3000)).rejects.toThrow("different result");
    const [folded] = await worklog.list(false);
    expect(folded?.closedAt).toBe("2026-01-01T00:00:01.000Z");
    expect(folded?.result).toBe("shipped");
  });

  test("list(openOnly) hides closed entries", async () => {
    const open = await worklog.add("open job", "slack", T0);
    const closed = await worklog.add("closed job", "slack", T0);
    await worklog.close(closed.id, "done", T0 + 1000);
    expect((await worklog.list(true)).map((entry) => entry.id)).toEqual([open.id]);
    expect((await worklog.list(false)).map((entry) => entry.id)).toEqual([open.id, closed.id]);
  });

  test("an entry after a torn line is kept", async () => {
    const first = await worklog.add("one", "slack", T0);
    appendFileSync(join(state.config.stateDir, "worklog.jsonl"), '{"at":"20');
    const second = await worklog.add("two", "slack", T0);
    expect((await worklog.list(true)).map((entry) => entry.id)).toEqual([first.id, second.id]);
  });

  test("find matches title or notes, case-insensitively", async () => {
    const first = await worklog.add("Fix Slack Webhook", "slack", T0);
    const second = await worklog.add("other job", "telegram", T0);
    await worklog.note(second.id, "waiting on WEBHOOK secret", T0 + 1000);
    await worklog.add("unrelated", "discord", T0);
    const found = await worklog.find("webhook");
    expect(found.map((entry) => entry.id).sort()).toEqual([first.id, second.id].sort());
    expect(await worklog.find("nothing-here")).toEqual([]);
  });
});
