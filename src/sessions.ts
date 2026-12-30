// Reads the numaru session store per docs/SPEC.md, "numaru sessions".

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** numaru names the session folder after the working directory: `/a/b` is kept in `--a-b--`. */
export const sessionDirFor = (sessionsDir: string, cwd: string): string => {
  const path = cwd.startsWith("/") ? cwd.slice(1) : cwd;
  return join(sessionsDir, ["--", path.split("/").join("-"), "--"].join(""));
};

const fileNameRe =
  /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/** Parses `<ISO with ":" and "." as "-">_<uuid>.jsonl`; undefined for other names. */
export const sessionFileInfo = (name: string): { id: string; atMs: number } | undefined => {
  const m = fileNameRe.exec(name);
  if (!m) return undefined;
  const [, date, hh, mm, ss, ms, id] = m;
  const atMs = Date.parse(`${date}T${hh}:${mm}:${ss}.${ms}Z`);
  if (Number.isNaN(atMs) || id === undefined) return undefined;
  return { id, atMs };
};

const parseLine = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined; // a file mid-write: skip the half line
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const userContent = (line: string): unknown => {
  const entry = parseLine(line);
  const message = isRecord(entry) && entry["type"] === "message" ? entry["message"] : undefined;
  return isRecord(message) && message["role"] === "user" ? (message["content"] ?? "") : undefined;
};

/** What the session was opened with: the text of its first user message, "" when there is none. */
export const openingText = (jsonl: string): string => {
  let content: unknown;
  for (const line of jsonl.split("\n")) {
    content = userContent(line);
    if (content !== undefined) break;
  }
  const parts: unknown[] = Array.isArray(content) ? content : [{ type: "text", text: content }];
  let opening = "";
  for (const part of parts) {
    if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") opening += part["text"];
  }
  return opening;
};

/** The LAST goal entry wins; no entry means no active goal. */
export const goalActive = (jsonl: string): boolean => {
  let active = false;
  for (const line of jsonl.split("\n")) {
    const entry = parseLine(line);
    if (!isRecord(entry) || entry["type"] !== "custom") continue;
    if (entry["customType"] !== "layer:numaru:numaru:goal") continue;
    const data = entry["data"];
    if (!isRecord(data)) {
      active = false;
      continue;
    }
    const goal = data["goal"];
    active = isRecord(goal) && goal["state"] === "active" && data["paused"] !== true;
  }
  return active;
};

/** Ids of the sessions of `cwd` that began between the two times. */
export const sessionsBegun = (sessionsDir: string, cwd: string, fromMs: number, toMs: number): string[] => {
  let names: string[];
  try {
    names = readdirSync(sessionDirFor(sessionsDir, cwd));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const info = sessionFileInfo(name);
    return info !== undefined && info.atMs >= fromMs && info.atMs <= toMs ? [info.id] : [];
  });
};

/** The text of session `id` of `cwd`, undefined when there is no such file. */
export const sessionText = (sessionsDir: string, cwd: string, id: string): string | undefined => {
  const dir = sessionDirFor(sessionsDir, cwd);
  try {
    const name = readdirSync(dir).find((item) => sessionFileInfo(item)?.id === id);
    return name === undefined ? undefined : readFileSync(join(dir, name), "utf8");
  } catch {
    return undefined;
  }
};

/** Newest session of lane `key` in `cwd` started at or after `sinceMs` minus 5 s slack. */
export const laneSessionFile = (
  sessionsDir: string,
  cwd: string,
  key: string,
  sinceMs: number,
): string | undefined => {
  const dir = sessionDirFor(sessionsDir, cwd);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  const marker = `You are the ${key} lane`;
  let best: { path: string; atMs: number } | undefined;
  for (const name of names) {
    const info = sessionFileInfo(name);
    if (!info || info.atMs < sinceMs - 5000) continue;
    const path = join(dir, name);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    if (!openingText(text).includes(marker)) continue;
    if (!best || info.atMs > best.atMs) best = { path, atMs: info.atMs };
  }
  return best?.path;
};

export const laneGoalActive = (
  sessionsDir: string,
  cwd: string,
  key: string,
  sinceMs: number,
): boolean => {
  const file = laneSessionFile(sessionsDir, cwd, key, sinceMs);
  if (file === undefined) return false;
  try {
    return goalActive(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
};

export const laneSessionId = (
  sessionsDir: string,
  cwd: string,
  key: string,
  sinceMs: number,
): string | undefined => {
  const file = laneSessionFile(sessionsDir, cwd, key, sinceMs);
  if (file === undefined) return undefined;
  const name = file.slice(file.lastIndexOf("/") + 1);
  return sessionFileInfo(name)?.id;
};
