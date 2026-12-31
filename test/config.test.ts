import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigError, configPath, defaultConfig, envVar, fill, loadConfig } from "../src/config.ts";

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
  expect([c.continueMax, c.continueMaxHours]).toEqual([2, 3]);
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
      runbooksDir: "~/books",
      someFutureKey: { nested: true },
      hooks: { threadReply: ["notify", "{thread}", "{text}"], transcribe: "not-a-template" },
    }),
  );
  const c = await loadConfig(path, "/home/ana");
  expect(c.stateDir).toBe("/home/ana/custom/state");
  expect(c.runbooksDir).toBe("/home/ana/books");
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

const put = (path: string, text: string): void => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

test("an install that only has ~/.dori/config.json keeps its folder, config and state", async () => {
  const home = tmp();
  put(join(home, ".dori", "config.json"), JSON.stringify({ laneWorkspace: "w6" }));
  expect(configPath(home)).toBe(join(home, ".dori", "config.json"));
  const c = await loadConfig(configPath(home), home);
  expect(c.laneWorkspace).toBe("w6");
  expect(c.stateDir).toBe(join(home, ".dori", "state"));

  put(join(home, ".dori", "config.json"), JSON.stringify({ stateDir: "~/elsewhere" }));
  expect((await loadConfig(configPath(home), home)).stateDir).toBe(join(home, "elsewhere"));
});

test("~/.rezong wins over ~/.dori as soon as it holds a config or a state folder", async () => {
  const withConfig = tmp();
  put(join(withConfig, ".dori", "config.json"), "{}");
  put(join(withConfig, ".rezong", "config.json"), "{}");
  expect(configPath(withConfig)).toBe(join(withConfig, ".rezong", "config.json"));
  expect((await loadConfig(configPath(withConfig), withConfig)).stateDir).toBe(join(withConfig, ".rezong", "state"));

  const withState = tmp();
  put(join(withState, ".dori", "config.json"), "{}");
  mkdirSync(join(withState, ".rezong", "state"), { recursive: true });
  expect(configPath(withState)).toBe(join(withState, ".rezong", "config.json"));

  expect(configPath(tmp())).toEndWith(join(".rezong", "config.json"));
});

test("REZONG_CONFIG beats both folders", () => {
  const home = tmp();
  put(join(home, ".dori", "config.json"), "{}");
  process.env["REZONG_CONFIG"] = "/given/config.json";
  try {
    expect(configPath(home)).toBe("/given/config.json");
  } finally {
    delete process.env["REZONG_CONFIG"];
  }
});

test("inbound takes ids as text or whole numbers, one or a list; a list with anything else counts as not given", async () => {
  const path = join(tmp(), "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      inbound: {
        telegram: { owners: [77, "78"], channels: "-100/7" },
        slack: { owners: "U1", channels: ["C1", null] },
        // Too long for a JSON number: it would arrive rounded, as the id of somebody else.
        discord: { owners: [112233445566778899] },
        irc: { owners: ["x"] },
      },
    }),
  );
  expect((await loadConfig(path, "/home/ana")).inbound).toEqual({
    telegram: { owners: ["77", "78"], channels: ["-100/7"] },
    slack: { owners: ["U1"], channels: [] },
    discord: { owners: [], channels: [] },
  });
});
