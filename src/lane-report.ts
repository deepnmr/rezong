// The report a lane writes about its own work, as a file, per docs/SPEC.md "The lane's report file".

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { underHome } from "./config.ts";
import type { Lane } from "./registry.ts";
import { parseDone } from "./signals.ts";

const STATUSES = ["done", "partial", "blocked"] as const;

export type LaneReport = {
  /** The key of the lane that wrote it: a report.json in a shared folder may be another lane's. */
  lane: string;
  status: (typeof STATUSES)[number];
  summary: string;
  notDone: string[];
  risks: string[];
  /** What cost time and would cost the next one time again. */
  pitfalls: string[];
  /** Whether anything outside the lane's own files was changed: pushed, sent, published, paid, deleted. */
  externalEffects: boolean;
  ownerDecisions: string[];
  runbook?: string[];
};

export type FoundReport = { path: string; writtenAt: number; report: LaneReport };

/** Where a lane is told to write its report: a place of its own, outside every repository. */
export const reportPath = (stateDir: string, key: string): string => resolve(join(stateDir, "reports", `${key}.json`));

export const reportShape = (key: string): string =>
  `{"lane":"${key}","status":"done|partial|blocked","summary":"...","notDone":[],"risks":[],"pitfalls":[],"externalEffects":false,"ownerDecisions":[]}`;

const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isFilled = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** The report in a parsed JSON value, or what is wrong with it. Nothing that matters is guessed. */
export const parseReport = (raw: unknown): LaneReport | string => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "is not a JSON object";
  const given = raw as Record<string, unknown>;
  const { lane, summary, externalEffects, runbook } = given;
  const status = STATUSES.find((name) => name === given["status"]);
  if (status === undefined) return `needs status ${STATUSES.join("|")}`;
  if (!isFilled(lane)) return "needs a lane";
  if (!isFilled(summary)) return "needs a summary";
  if (typeof externalEffects !== "boolean") return "needs externalEffects true or false";
  const { notDone, risks = [], pitfalls = [], ownerDecisions = [] } = given;
  if (!isTexts(notDone)) return "needs notDone as a list of texts";
  if (!isTexts(risks)) return "needs risks as a list of texts";
  if (!isTexts(pitfalls)) return "needs pitfalls as a list of texts";
  if (!isTexts(ownerDecisions)) return "needs ownerDecisions as a list of texts";
  if (runbook !== undefined && !isTexts(runbook)) return "needs runbook as a list of texts";
  return {
    lane,
    status,
    summary,
    notDone,
    risks,
    pitfalls,
    externalEffects,
    ownerDecisions,
    ...(runbook !== undefined ? { runbook } : {}),
  };
};

/** The lane's own place first, then `report.json` beside each `file` signal of its done text. */
const candidates = (lane: Lane, stateDir: string, home: string): string[] => {
  const parsed = parseDone(lane.done);
  const files = "signals" in parsed ? parsed.signals.flatMap((signal) => (signal.kind === "file" ? [signal.path] : [])) : [];
  const beside = files.map((file) => {
    const path = resolve(lane.cwd, underHome(file, home));
    return basename(path) === "report.json" ? path : join(dirname(path), "report.json");
  });
  return [...new Set([reportPath(stateDir, lane.key), ...beside])];
};

export const readLaneReport = async (
  lane: Lane,
  stateDir: string,
  home = homedir(),
): Promise<FoundReport | { problem: string }> => {
  let newest: FoundReport | undefined;
  let problem: string | undefined;
  for (const path of candidates(lane, stateDir, home)) {
    let text: string;
    let writtenAt: number;
    try {
      text = await readFile(path, "utf8");
      writtenAt = (await stat(path)).mtimeMs;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") problem ??= `${path} cannot be read`;
      continue;
    }
    let report: LaneReport | string;
    try {
      report = parseReport(JSON.parse(text));
    } catch {
      report = "is not valid JSON";
    }
    if (typeof report === "string") problem ??= `${path} ${report}`;
    else if (report.lane !== lane.key) problem ??= `${path} is the report of ${report.lane}`;
    else if (newest === undefined || writtenAt > newest.writtenAt) newest = { path, writtenAt, report };
  }
  return newest ?? { problem: problem ?? "no report file" };
};
