// Which lane reports the lead has not been given yet, and how it gets them (docs/SPEC.md "Lead inbox").
// The reports lie in the lanes' journals. `<stateDir>/watch-reports.json` counts per lane how many the lead
// has, whichever way they went, so none comes twice and one whose delivery fails or dies is still waiting.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { RezongConfig } from "./config.ts";
import { deliver } from "./delivery.ts";
import type { Herdr } from "./herdr.ts";
import { inputLine, type InputLine } from "./input-line.ts";
import type { Journal, Report } from "./journal.ts";
import { takeLock } from "./lock.ts";
import type { Registry } from "./registry.ts";
import type { Clock } from "./types.ts";

export type InboxDeps = {
  config: RezongConfig;
  herdr: Herdr;
  registry: Registry;
  journal: Journal;
  clock: Clock;
};

/**
 * `typing`: text stands in the lead's input, and a report would be joined to it. `unclear`: no input can be made out.
 * `away`: herdr shows no agent in the lead's pane, or cannot be asked.
 */
type LeadState = "free" | "busy" | "typing" | "unclear" | "away" | "none";

type Waiting = Report & { key: string; pane: string | undefined };
type Given = Record<string, number>;

/** What `watch` remembers between ticks: how often in a row the lead could not be given its reports, and the unreadable lanes it has named. */
export type LeadSight = {
  missed: number;
  namedUnreadable?: string[];
};

const MISSES_BEFORE_PRINTING = 3;
const BATCH_CHARS = 20_000;
const LOCK_TRIES = 10;
const LOCK_WAIT_MS = 200;
const SCREEN_LINES = 60;

const oneLine = (text: string): string => text.trim().replace(/\s*[\r\n]+\s*/g, " ");
const shown = ({ key, kind, text }: Waiting): string => `${key} | ${kind} | ${oneLine(text)}`;

const ledgerPath = (deps: InboxDeps): string => join(deps.config.stateDir, "watch-reports.json");

const readGiven = async (deps: InboxDeps): Promise<Given> => {
  try {
    return JSON.parse(await readFile(ledgerPath(deps), "utf8")) as Given;
  } catch {
    return {};
  }
};

const saveGiven = async (deps: InboxDeps, given: Given): Promise<void> => {
  const path = ledgerPath(deps);
  await mkdir(deps.config.stateDir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(given));
  await rename(tmp, path);
};

const markGiven = (given: Given, reports: readonly Waiting[]): void => {
  for (const { key } of reports) given[key] = (given[key] ?? 0) + 1;
};

/**
 * The reports the lead does not have, oldest first; `before` is the ledger as it was, `given` the same with an
 * entry for every lane. `reporter` has just reported: that report counts even when its lane is closed or unknown.
 */
const lookUp = async (
  deps: InboxDeps,
  reporter?: string,
): Promise<{ before: Given; given: Given; waiting: Waiting[] }> => {
  const before = await readGiven(deps);
  const given = { ...before };
  const lanes = new Map((await deps.registry.list()).map((lane) => [lane.key, lane]));
  const waiting: (Waiting & { order: number })[] = [];
  for (const key of new Set([...lanes.keys(), ...Object.keys(given), ...(reporter !== undefined ? [reporter] : [])])) {
    const lane = lanes.get(key);
    const reports = await deps.journal.reports(key);
    // A lane that was closed before anyone looked is history, not news.
    const old = lane !== undefined && lane.status !== "closed" ? 0 : reports.length - (key === reporter ? 1 : 0);
    given[key] ??= Math.max(0, old);
    let order = 0;
    for (const report of reports.slice(given[key])) {
      // Never before an earlier report of its lane, whatever the clock said: the ledger only counts.
      order = Math.max(order, Date.parse(report.at) || 0);
      waiting.push({ ...report, key, pane: lane?.pane, order });
    }
  }
  return { before, given, waiting: waiting.sort((left, right) => left.order - right.order) };
};

/** Without those of a lane that lives in the lead's own pane: writing them there would only answer the lane. */
const forLeadPane = (deps: InboxDeps, waiting: readonly Waiting[]): Waiting[] =>
  waiting.filter(({ pane }) => deps.config.leadPane === "" || pane !== deps.config.leadPane);

/** Runs `work` while no other process gives reports to the lead; undefined when one does so for too long. */
const alone = async <T>(deps: InboxDeps, work: () => Promise<T>): Promise<T | undefined> => {
  for (let attempt = 0; attempt < LOCK_TRIES; attempt++) {
    const release = takeLock(join(deps.config.stateDir, "inbox.lock"));
    if (release === undefined) {
      await deps.clock.sleep(LOCK_WAIT_MS);
      continue;
    }
    try {
      return await work();
    } finally {
      release();
    }
  }
  return undefined;
};

const leadInput = async ({ config, herdr }: InboxDeps): Promise<InputLine> =>
  inputLine(await herdr.read(config.leadPane, SCREEN_LINES).catch(() => ""));

const leadState = async (deps: InboxDeps): Promise<LeadState> => {
  const { config, herdr } = deps;
  if (config.leadPane === "") return "none";
  const status = await herdr.agentStatus(config.leadPane).catch(() => undefined);
  if (status === "working" || status === "blocked") return "busy";
  if (status !== "idle" && status !== "done") return "away";
  const input = await leadInput(deps);
  return input === "empty" ? "free" : input === "text" ? "typing" : "unclear";
};

const waitingLine = (deps: InboxDeps, reports: number, lead: LeadState): string =>
  `INBOX_WAITING ${deps.config.leadPane || "-"} reports=${reports} lead=${lead}`;

/** Sends the oldest reports as one text; what is too much for one text waits for the next time. */
const sendBatch = async (
  deps: InboxDeps,
  given: Given,
  waiting: readonly Waiting[],
): Promise<{ sent: number; lines: string[] }> => {
  const texts: string[] = [];
  let chars = 0;
  for (const report of waiting) {
    const text = `[REPORT] ${shown(report)}`;
    chars += text.length;
    if (texts.length > 0 && chars > BATCH_CHARS) break;
    texts.push(text);
  }
  // A ledger that cannot be written must show before the text is out, or every tick would send it again.
  await saveGiven(deps, given);
  const { outcome, lines } = await deliver(deps.herdr, deps.config.leadPane, texts.join(" "));
  if (outcome === "failed") return { sent: 0, lines };
  // Not seen going to work, and the text still stands in the input: Enter did not take.
  if (outcome === "unconfirmed" && (await leadInput(deps)) === "text")
    return { sent: 0, lines: [`PROMPT_FAIL ${deps.config.leadPane} the text stands in its input and was not submitted`] };
  markGiven(given, waiting.slice(0, texts.length));
  await saveGiven(deps, given);
  return { sent: texts.length, lines: [`INBOX_SENT ${deps.config.leadPane} reports=${texts.length} delivery=${outcome}`] };
};

/** Gives the lead what waits when it is free; `left` counts what still waits after that. */
export const flushInbox = async (deps: InboxDeps, reporter?: string): Promise<{ lines: string[]; left: number }> => {
  const done = await alone(deps, async () => {
    const { given, waiting: all } = await lookUp(deps, reporter);
    const waiting = forLeadPane(deps, all);
    if (waiting.length === 0) return { lines: [], left: 0 };
    const lead = await leadState(deps);
    if (lead !== "free") {
      await saveGiven(deps, given);
      return { lines: [waitingLine(deps, waiting.length, lead)], left: waiting.length };
    }
    const { sent, lines } = await sendBatch(deps, given, waiting);
    const left = waiting.length - sent;
    return { lines: left > 0 ? [...lines, waitingLine(deps, left, sent > 0 ? "busy" : lead)] : lines, left };
  });
  if (done) return done;
  const left = forLeadPane(deps, (await lookUp(deps)).waiting).length;
  return { lines: [waitingLine(deps, left, "busy")], left };
};

/**
 * The share of `watch`: gives a free lead what waits, leaves it waiting for a busy one, and prints
 * `REPORT <key> | <kind> | <text>` where there is no lead pane to write into, for a lane that lives in the
 * lead's own pane, and when the lead could not be reached, or its input was not empty, on three ticks in a row.
 */
export const watchInbox = async (deps: InboxDeps, print: (line: string) => void, sight: LeadSight): Promise<void> => {
  await alone(deps, async () => {
    const { before, given, waiting } = await lookUp(deps);
    const printOut = (reports: readonly Waiting[]): void => {
      for (const report of reports) print(`REPORT ${shown(report)}`);
      markGiven(given, reports);
    };
    const forPane = deps.config.leadPane === "" ? [] : forLeadPane(deps, waiting);
    printOut(waiting.filter((report) => !forPane.includes(report)));

    if (forPane.length > 0) {
      const lead = await leadState(deps);
      let sent = 0;
      if (lead === "free") {
        const result = await sendBatch(deps, given, forPane);
        sent = result.sent;
        result.lines.forEach(print);
      }
      if (sent > 0) sight.missed = 0;
      else if (lead !== "busy" && ++sight.missed >= MISSES_BEFORE_PRINTING) printOut(forPane);
    }
    if (!Bun.deepEquals(before, given)) await saveGiven(deps, given);
  });
};

/** `rezong inbox`: shows what waits. With `flush` it is given out now: here when the lead itself asks, else into its pane. */
export const inboxCommand = async (
  deps: InboxDeps,
  print: (line: string) => void,
  input: { flush: boolean; callerPane?: string | undefined },
): Promise<0 | 3> => {
  const { leadPane } = deps.config;
  if (!input.flush) {
    const { waiting } = await lookUp(deps);
    for (const report of waiting) print(`INBOX ${report.key} | ${report.kind} | ${report.at} | ${oneLine(report.text)}`);
    print(waiting.length === 0 ? "INBOX_EMPTY" : waitingLine(deps, waiting.length, await leadState(deps)));
    return 0;
  }
  if (leadPane === "" || input.callerPane !== leadPane) {
    const { lines, left } = await flushInbox(deps);
    (lines.length > 0 ? lines : ["INBOX_EMPTY"]).forEach(print);
    return left > 0 ? 3 : 0;
  }
  const read = await alone(deps, async () => {
    const { given, waiting } = await lookUp(deps);
    for (const report of waiting) print(`REPORT ${shown(report)}`);
    if (waiting.length === 0) print("INBOX_EMPTY");
    markGiven(given, waiting);
    await saveGiven(deps, given);
    return true;
  });
  if (read) return 0;
  print(waitingLine(deps, (await lookUp(deps)).waiting.length, "busy"));
  return 3;
};
