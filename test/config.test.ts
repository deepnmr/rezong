import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigError, defaultConfig, envVar, fill, loadConfig } from "../src/config.ts";

let dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "rezong-config-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  delete process.env["REZONG_STATE_DIR"];
  delete process.env["DORI_STATE_DIR"];
});

test("a missing config file yields the defaults with numaru paths", async () => {
  const c = await loadConfig("/nonexistent/config.json", "/home/ana");
  expect(c.agentCommand).toEqual(["nmr", "--model", "{model}", "{prompt}"]);
  expect(c.sessionsDir).toBe("/home/ana/.numaru/agent/sessions");
  expect(c.stateDir).toBe("/home/ana/.rezong/state");
  expect(c.guard.panesMax).toBe(20);
});

test("file values win, unknown keys are ignored, wrong types fall back, ~ expands", async () => {
  const dir = tmp();
  const path = join(dir, "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      stateDir: "~/custom/state",
      laneWorkspace: "w6",
      nudgeAfterMin: "soon",
      guard: { panesMax: 5, memFreeMinPct: "lots" },
      heavySlots: 1,
      someFutureKey: { nested: true },
      hooks: { threadReply: ["notify", "{thread}", "{text}"], transcribe: "not-a-template" },
    }),
  );
  const c = await loadConfig(path, "/home/ana");
  expect(c.stateDir).toBe("/home/ana/custom/state");
  expect(c.laneWorkspace).toBe("w6");
  expect(c.nudgeAfterMin).toBe(15);
  expect(c.guard.panesMax).toBe(5);
  expect(c.guard.memFreeMinPct).toBe(20);
  expect(c.heavySlots).toBe(1);
  expect(c.hooks.threadReply).toEqual(["notify", "{thread}", "{text}"]);
  expect(c.hooks.transcribe).toBeUndefined();
});

test("REZONG_STATE_DIR wins over the file, and DORI_STATE_DIR is read as a fallback", async () => {
  const dir = tmp();
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ stateDir: "/from/file" }));
  process.env["DORI_STATE_DIR"] = "/from/dori";
  expect((await loadConfig(path, "/home/ana")).stateDir).toBe("/from/dori");
  process.env["REZONG_STATE_DIR"] = "/from/rezong";
  expect((await loadConfig(path, "/home/ana")).stateDir).toBe("/from/rezong");
  expect(envVar("STATE_DIR")).toBe("/from/rezong");
});

test("a malformed config file is a hard error, never silent defaults", async () => {
  const dir = tmp();
  const path = join(dir, "config.json");
  writeFileSync(path, "{broken");
  expect(loadConfig(path, "/home/ana")).rejects.toThrow(ConfigError);
  writeFileSync(path, "[1,2]");
  expect(loadConfig(path, "/home/ana")).rejects.toThrow(ConfigError);
});

test("fill replaces placeholders as whole arguments, so spaces and quotes survive", () => {
  const argv = fill(defaultConfig("/h").agentCommand, {
    model: "anthropic/claude-fable-5",
    prompt: 'do "this" and $(that)',
  });
  expect(argv).toEqual(["nmr", "--model", "anthropic/claude-fable-5", 'do "this" and $(that)']);
});

test("fill leaves names alone that every object inherits", () => {
  expect(fill(["{constructor}", "{toString}"], {})).toEqual(["{constructor}", "{toString}"]);
});
