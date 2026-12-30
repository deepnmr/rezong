// How a lane's reports reach the lead, per docs/SPEC.md "Reports to the lead".

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { RezongConfig } from "./config.ts";
import type { Herdr } from "./herdr.ts";
import type { Journal, ReportKind } from "./journal.ts";
import type { Registry } from "./registry.ts";
import type { Clock } from "./types.ts";

export type RelayDeps = {
  config: RezongConfig;
  herdr: Herdr;
  registry: Registry;
  journal: Journal;
  clock: Clock;
};

/** The lane cannot go on without an answer to these, so they do not wait for the next watch tick. */
const URGENT: ReadonlySet<ReportKind> = new Set<ReportKind>(["question", "blocker"]);
const PROMPT_TIMEOUT_MS = 15_000;

const oneLine = (text: string): string => text.trim().replace(/\s*[\r\n]+\s*/g, " ");

/** Records a report and prompts the lead pane when it is urgent. A lead that cannot be reached is a line, not an error. */
export const reportLane = async (
  deps: RelayDeps,
  key: string,
  kind: ReportKind,
  text: string,
): Promise<string[]> => {
  const { config, herdr, registry, journal, clock } = deps;
  const line = await journal.report(key, kind, text, clock.now());
  const lead = config.leadPane;
  if (!URGENT.has(kind) || lead === "" || (await registry.read(key))?.pane === lead) return [line];
  try {
    await herdr.prompt(lead, oneLine(line), PROMPT_TIMEOUT_MS);
    return [line];
  } catch (error) {
    return [line, `PROMPT_FAIL ${lead} ${error instanceof Error ? error.message : String(error)}`];
  }
};

const readCounts = async (path: string): Promise<Record<string, number>> => {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
};

/**
 * Prints `REPORT <key> | <kind> | <text>` for every report not printed before. How many of each lane's
 * reports are out is kept in `<stateDir>/watch-reports.json`, written after printing, so a restart
 * repeats a line rather than losing one.
 */
export const announceReports = async (
  deps: Pick<RelayDeps, "config" | "registry" | "journal">,
  print: (line: string) => void,
): Promise<void> => {
  const { stateDir } = deps.config;
  const path = join(stateDir, "watch-reports.json");
  const counts = await readCounts(path);
  let changed = false;
  for (const lane of await deps.registry.list()) {
    const reports = await deps.journal.reports(lane.key);
    // A lane that was closed before any watch saw it is history, not news.
    const printed = counts[lane.key] ?? (lane.status === "closed" ? reports.length : 0);
    for (const report of reports.slice(printed)) print(`REPORT ${lane.key} | ${report.kind} | ${oneLine(report.text)}`);
    if (counts[lane.key] === reports.length) continue;
    counts[lane.key] = reports.length;
    changed = true;
  }
  if (!changed) return;
  await mkdir(stateDir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(counts));
  await rename(tmp, path);
};
