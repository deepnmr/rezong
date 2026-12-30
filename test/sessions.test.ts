import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  openingText,
  goalActive,
  laneGoalActive,
  laneSessionFile,
  laneSessionId,
  sessionDirFor,
  sessionFileInfo,
} from "../src/sessions.ts";

let dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "rezong-sessions-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

const messageLine = (content: unknown): string =>
  JSON.stringify({ type: "message", id: "m1", message: { role: "user", content } });

const goalLine = (goal: { state: string } | null | undefined, paused: boolean): string =>
  JSON.stringify({ type: "custom", customType: "layer:numaru:numaru:goal", data: { goal, paused } });

const fileName = (atMs: number, id: string): string =>
  `${new Date(atMs).toISOString().replaceAll(":", "-").replaceAll(".", "-")}_${id}.jsonl`;

const writeSession = (
  sessionsDir: string,
  cwd: string,
  atMs: number,
  id: string,
  lines: string[],
): string => {
  const dir = sessionDirFor(sessionsDir, cwd);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, fileName(atMs, id));
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
};

const uuidA = "01a2c4f2-8d31-76bf-a981-49b7795614d4";
const uuidB = "02b3d5e3-9e42-87c0-b092-5ac88a6725e5";

test("sessionDirFor encodes the cwd between double dashes", () => {
  expect(sessionDirFor("/s", "/private/tmp/rezong-it/work")).toBe(
    "/s/--private-tmp-rezong-it-work--",
  );
});

test("sessionFileInfo round-trips the timestamp and rejects other names", () => {
  const atMs = Date.parse("2026-12-30T03:15:59.313Z");
  const name = `2026-12-30T03-15-59-313Z_${uuidA}.jsonl`;
  expect(fileName(atMs, uuidA)).toBe(name);
  expect(sessionFileInfo(name)).toEqual({ id: uuidA, atMs });
  expect(sessionFileInfo("notes.jsonl")).toBeUndefined();
  expect(sessionFileInfo(`2026-12-30T03-15-59-313Z_${uuidA}.json`)).toBeUndefined();
  expect(sessionFileInfo(`2026-12-30T03-15-59_${uuidA}.jsonl`)).toBeUndefined();
  expect(sessionFileInfo("2026-12-30T03-15-59-313Z_not-a-uuid.jsonl")).toBeUndefined();
});

test("openingText reads string and text-part array content", () => {
  expect(openingText(messageLine("You are the alpha lane."))).toBe("You are the alpha lane.");
  const parts = [
    { type: "text", text: "You are the " },
    { type: "image", url: "x" },
    { type: "text", text: "alpha lane." },
  ];
  expect(openingText(messageLine(parts))).toBe("You are the alpha lane.");
  expect(openingText("")).toBe("");
});

test("goalActive: active / paused / completed / absent / resumed, last entry wins", () => {
  expect(goalActive(goalLine({ state: "active" }, false))).toBe(true);
  expect(goalActive(goalLine({ state: "active" }, true))).toBe(false);
  expect(goalActive(goalLine({ state: "completed" }, false))).toBe(false);
  expect(goalActive(goalLine(undefined, false))).toBe(false);
  expect(goalActive(goalLine(null, false))).toBe(false);
  expect(goalActive(messageLine("hello"))).toBe(false);
  const resumed = [
    goalLine({ state: "active" }, false),
    goalLine({ state: "active" }, true),
    goalLine({ state: "active" }, false),
  ].join("\n");
  expect(goalActive(resumed)).toBe(true);
  const thenPaused = [goalLine({ state: "active" }, false), goalLine({ state: "active" }, true)];
  expect(goalActive(thenPaused.join("\n"))).toBe(false);
});

test("a half-written final line is skipped", () => {
  const jsonl = goalLine({ state: "active" }, false) + '\n{"type":"custom","customT';
  expect(goalActive(jsonl)).toBe(true);
});

test("laneSessionFile finds the newest matching session with 5 s slack", () => {
  const sessionsDir = tmp();
  const cwd = "/private/tmp/rezong-it/work";
  const sinceMs = Date.parse("2026-12-30T03:16:00.000Z");
  // 3 s older than sinceMs: still within the clock slack.
  const early = writeSession(sessionsDir, cwd, sinceMs - 3000, uuidA, [
    messageLine("You are the alpha lane. Do the work."),
    goalLine({ state: "active" }, false),
  ]);
  expect(laneSessionFile(sessionsDir, cwd, "alpha", sinceMs)).toBe(early);

  // A newer session of the same lane wins.
  const later = writeSession(sessionsDir, cwd, sinceMs + 60000, uuidB, [
    messageLine([{ type: "text", text: "You are the alpha lane again." }]),
    goalLine({ state: "active" }, true),
  ]);
  expect(laneSessionFile(sessionsDir, cwd, "alpha", sinceMs)).toBe(later);
  expect(laneSessionId(sessionsDir, cwd, "alpha", sinceMs)).toBe(uuidB);
  expect(laneGoalActive(sessionsDir, cwd, "alpha", sinceMs)).toBe(false);
});

test("too-old files, other lanes and a missing dir never match", () => {
  const sessionsDir = tmp();
  const cwd = "/private/tmp/rezong-it/work";
  const sinceMs = Date.parse("2026-12-30T03:16:00.000Z");
  writeSession(sessionsDir, cwd, sinceMs - 6000, uuidA, [
    messageLine("You are the alpha lane."),
    goalLine({ state: "active" }, false),
  ]);
  writeSession(sessionsDir, cwd, sinceMs + 1000, uuidB, [
    messageLine("You are the beta lane."),
    goalLine({ state: "active" }, false),
  ]);
  expect(laneSessionFile(sessionsDir, cwd, "alpha", sinceMs)).toBeUndefined();
  expect(laneGoalActive(sessionsDir, cwd, "alpha", sinceMs)).toBe(false);
  expect(laneSessionId(sessionsDir, cwd, "alpha", sinceMs)).toBeUndefined();
  expect(laneSessionFile(sessionsDir, "/no/such/cwd", "alpha", sinceMs)).toBeUndefined();
});
