import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { CheckpointConflict, Journal, onTornLine } from "../src/journal.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { withState } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => {
  state.done();
});

describe("reports", () => {
  test("report returns the display line and lastReport reads it back", async () => {
    const journal = new Journal(state.config.stateDir);
    const line = await journal.report("alpha", "milestone", "tests pass", T0);
    expect(line).toBe("[REPORT] alpha | milestone | tests pass");
    expect(await journal.lastReport("alpha")).toEqual({
      at: "2026-01-01T00:00:00.000Z",
      kind: "milestone",
      text: "tests pass",
    });
  });

  test("reports lists all lines in order and skips unparsable ones", async () => {
    const journal = new Journal(state.config.stateDir);
    await journal.report("alpha", "milestone", "one", T0);
    appendFileSync(join(state.config.stateDir, "lanes", "alpha.reports.jsonl"), "{half a line\n");
    await journal.report("alpha", "blocker", "two", T0 + 1000);
    const all = await journal.reports("alpha");
    expect(all.map((item) => item.text)).toEqual(["one", "two"]);
    expect((await journal.lastReport("alpha"))?.kind).toBe("blocker");
  });

  test("a report after a line somebody died in is not lost with it, and the torn line is told of once", async () => {
    const torn: string[] = [];
    onTornLine((line) => torn.push(line));
    const journal = new Journal(state.config.stateDir);
    const path = join(state.config.stateDir, "lanes", "alpha.reports.jsonl");
    await journal.report("alpha", "milestone", "one", T0);
    appendFileSync(path, '{"at":"2026-01-01T00:00:0');
    await journal.report("alpha", "question", "A or B?", T0 + 1000);
    expect((await journal.reports("alpha")).map((item) => item.text)).toEqual(["one", "A or B?"]);
    await journal.reports("alpha");
    onTornLine(() => {});
    expect(torn).toEqual([`TORN_LINE ${path}:2`]);
    await journal.report("alpha", "milestone", "three", T0 + 2000);
    expect(readFileSync(path, "utf8").split("\n")).toHaveLength(5);
  });

  test("lastReport is undefined for a lane with no reports", async () => {
    const journal = new Journal(state.config.stateDir);
    expect(await journal.lastReport("silent")).toBeUndefined();
  });

  test("report bumps lastActivityAt when the lane exists", async () => {
    const registry = new Registry(state.config.stateDir);
    const lane: Lane = {
      key: "alpha",
      title: "Alpha",
      brief: "/b.md",
      done: "file /tmp/x",
      cwd: "/repo",
      model: "m",
      pane: "w:p1",
      tab: "w:t1",
      openedAt: "2026-01-01T00:00:00.000Z",
      status: "working",
      lastActivityAt: 0,
      history: [],
    };
    await registry.write(lane);
    await new Journal(state.config.stateDir).report("alpha", "milestone", "hello", T0);
    expect((await registry.read("alpha"))?.lastActivityAt).toBe(T0);
  });
});

describe("checkpoints", () => {
  const input = {
    step: "build",
    result: "ok",
    evidence: ["bun test: 0 fail"],
    remoteEffects: [],
  };

  test("records then is idempotent for identical content", async () => {
    const journal = new Journal(state.config.stateDir);
    expect(await journal.checkpoint("alpha", input, T0)).toBe("recorded");
    expect(await journal.checkpoint("alpha", { ...input, evidence: ["bun test: 0 fail"] }, T0 + 5000)).toBe(
      "already",
    );
    const all = await journal.checkpoints("alpha");
    expect(all).toHaveLength(1);
    expect(all[0]).toEqual({ at: "2026-01-01T00:00:00.000Z", ...input });
  });

  test("throws CheckpointConflict on a different result or evidence", async () => {
    const journal = new Journal(state.config.stateDir);
    await journal.checkpoint("alpha", input, T0);
    expect(journal.checkpoint("alpha", { ...input, result: "fail" }, T0)).rejects.toThrow(CheckpointConflict);
    expect(journal.checkpoint("alpha", { ...input, evidence: ["other"] }, T0)).rejects.toThrow(
      CheckpointConflict,
    );
    expect(await journal.checkpoints("alpha")).toHaveLength(1);
  });

  test("a remote effect added to or left out of a finished step is a conflict, not 'already'", async () => {
    const journal = new Journal(state.config.stateDir);
    await journal.checkpoint("alpha", input, T0);
    const pushed = { ...input, remoteEffects: ["push abc123"] };
    await expect(journal.checkpoint("alpha", pushed, T0)).rejects.toThrow("(remote effects)");
    await journal.checkpoint("alpha", { ...pushed, step: "push" }, T0);
    await expect(journal.checkpoint("alpha", { ...input, step: "push" }, T0)).rejects.toThrow(CheckpointConflict);
    expect(await journal.checkpoint("alpha", { ...pushed, step: "push" }, T0)).toBe("already");
    expect(await journal.checkpoints("alpha")).toHaveLength(2);
  });

  test("a remote effect another step has recorded is refused, and the step is named", async () => {
    const journal = new Journal(state.config.stateDir);
    await journal.checkpoint("alpha", { ...input, remoteEffects: ["push abc123"] }, T0);
    const again = { ...input, step: "release", remoteEffects: ["mail to ana", "push abc123"] };
    await expect(journal.checkpoint("alpha", again, T0)).rejects.toThrow('already recorded with step "build"');
    expect(await journal.checkpoints("alpha")).toHaveLength(1);
    expect(await journal.checkpoint("beta", again, T0)).toBe("recorded");
  });

  test("different steps both record", async () => {
    const journal = new Journal(state.config.stateDir);
    await journal.checkpoint("alpha", input, T0);
    expect(await journal.checkpoint("alpha", { ...input, step: "deploy" }, T0)).toBe("recorded");
    expect((await journal.checkpoints("alpha")).map((item) => item.step)).toEqual(["build", "deploy"]);
  });
});
