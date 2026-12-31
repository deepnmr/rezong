// What a closed lane has to teach: the queue, the verdict on a lane and the candidate text (docs/SPEC.md "Distill").

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { RezongConfig } from "./config.ts";
import { readFinalReport, readLaneReviews, type LaneReview } from "./distill-inputs.ts";
import { appendSynced, readJsonl, type Journal } from "./journal.ts";
import { parseReport, type LaneReport } from "./lane-report.ts";
import { REOPENED_NOTE, type Lane, type Registry } from "./registry.ts";
import { describeDropped, filterLines, type DropKind, type Dropped } from "./secret-scan.ts";
import { ownWords, sessionText } from "./sessions.ts";
import type { Clock } from "./types.ts";

export type DistillDeps = { config: RezongConfig; registry: Registry; journal: Journal; clock: Clock };

export type DistillResult = { lines: string[]; code: 0 | 1 };

type QueueEvent = { at: string; op: "queued" | "settled"; key: string; closedAt: string };

const EXCERPT_LINES = 40;
const LINE_LENGTH = 200;

export const MARKER = "<!-- rezong ";
export const EXCERPT_START = `${MARKER}excerpt start -->`;
export const EXCERPT_END = `${MARKER}excerpt end -->`;

/** The kind of job a lane name stands for: the name without the numbers and dates at its end. */
export const familyOf = (key: string): string => {
  const family = key.replace(/(?:-+\d+)+-*$/, "");
  return /[a-z]/.test(family) ? family : key;
};

export const closedAtOf = (lane: Lane): string | undefined =>
  lane.status === "closed" ? lane.history.findLast((item) => item.status === "closed")?.at : undefined;

const distillDir = (stateDir: string): string => join(stateDir, "distill");
const queuePath = (stateDir: string): string => join(distillDir(stateDir), "queue.jsonl");
const keptReportPath = (stateDir: string, key: string): string => join(distillDir(stateDir), "reports", `${key}.json`);
export const candidatePath = (stateDir: string, key: string): string =>
  join(distillDir(stateDir), "candidates", `${key}.md`);

/** The closings nobody has looked at yet, oldest first; of a lane closed several times only the last. */
export const pending = async (stateDir: string): Promise<{ key: string; closedAt: string }[]> => {
  const open = new Map<string, string>();
  for (const { op, key, closedAt } of await readJsonl<QueueEvent>(queuePath(stateDir))) {
    const known = open.get(key);
    if (op === "queued" && (known === undefined || known < closedAt)) {
      open.delete(key);
      open.set(key, closedAt);
    }
    if (op === "settled" && known !== undefined && known <= closedAt) open.delete(key);
  }
  return [...open].map(([key, closedAt]) => ({ key, closedAt }));
};

/** Puts a closing on the queue once, and keeps the lane's report: its folder may be removed next. */
export const enqueue = async (stateDir: string, lane: Lane, nowMs: number): Promise<void> => {
  const closedAt = closedAtOf(lane);
  if (closedAt === undefined) return;
  const seen = await readJsonl<QueueEvent>(queuePath(stateDir));
  if (seen.some((item) => item.key === lane.key && item.closedAt === closedAt)) return;
  await mkdir(join(distillDir(stateDir), "reports"), { recursive: true });
  const report = await readFinalReport(lane, stateDir);
  if (!("problem" in report))
    await writeFile(keptReportPath(stateDir, lane.key), JSON.stringify({ closedAt, report }, null, 2));
  const event: QueueEvent = { at: new Date(nowMs).toISOString(), op: "queued", key: lane.key, closedAt };
  await appendSynced(queuePath(stateDir), JSON.stringify(event));
};

export const settle = async (stateDir: string, key: string, nowMs: number): Promise<boolean> => {
  const entry = (await pending(stateDir)).find((item) => item.key === key);
  if (entry === undefined) return false;
  const event: QueueEvent = { at: new Date(nowMs).toISOString(), op: "settled", ...entry };
  await appendSynced(queuePath(stateDir), JSON.stringify(event));
  return true;
};

export type Verdict = {
  /** `procedure`: proven, its steps may be taught. `pitfalls`: only what went wrong. `none`: nothing to learn from. */
  kind: "procedure" | "pitfalls" | "none";
  reasons: string[];
};

export const judge = (
  lane: Lane,
  report: LaneReport | { problem: string },
  reviews: readonly LaneReview[],
): Verdict => {
  if (lane.status !== "closed") return { kind: "none", reasons: ["the lane is not closed"] };
  if ("problem" in report) return { kind: "none", reasons: [report.problem] };

  const reasons: string[] = [];
  const begun = lane.history.findLast((item) => item.note === REOPENED_NOTE)?.at ?? lane.openedAt;
  if (lane.objection !== undefined && lane.objection.at >= (lane.claim?.at ?? begun))
    reasons.push("an objection came after its last claim");
  if (report.status !== "done") reasons.push(`its report says ${report.status}`);
  if (report.notDone.length > 0) reasons.push(`${report.notDone.length} not done in its report`);

  const basis = lane.claim?.at ?? lane.receipt?.at;
  const latest = new Map<string, LaneReview>();
  for (const review of reviews)
    if (review.basis === basis && review.reviewer !== lane.key) latest.set(review.reviewer, review);
  if (latest.size === 0) reasons.push("no independent review of its last claim");
  for (const { reviewer, items } of latest.values()) {
    const proven = (items ?? []).filter((item) => item.verdict === "PASS" && (item.evidence ?? "").trim() !== "");
    if (proven.length === 0 || proven.length < items.length) reasons.push(`the review of ${reviewer} is not PASS throughout`);
  }
  return { kind: reasons.length === 0 ? "procedure" : "pitfalls", reasons };
};

/** The verdict on a lane as things stand now, with the report it rests on. */
export const judgeLane = async (stateDir: string, lane: Lane): Promise<{ verdict: Verdict; report?: LaneReport }> => {
  const kept: unknown = await Bun.file(keptReportPath(stateDir, lane.key)).json().catch(() => undefined);
  const { closedAt, report: raw } = (kept ?? {}) as { closedAt?: string; report?: unknown };
  const sameClosing = closedAt !== undefined && closedAt === closedAtOf(lane);
  const read = sameClosing ? parseReport(raw) : await readFinalReport(lane, stateDir);
  const report = typeof read === "string" ? { problem: `its kept report ${read}` } : read;
  const verdict = judge(lane, report, await readLaneReviews(stateDir, lane.key));
  return { verdict, ...("problem" in report ? {} : { report }) };
};

const addDropped = (sum: Dropped, more: Dropped): void => {
  for (const [kind, amount] of Object.entries(more) as [DropKind, number][]) sum[kind] = (sum[kind] ?? 0) + amount;
};

const shorten = (line: string): string => (line.length > LINE_LENGTH ? `${line.slice(0, LINE_LENGTH)}…` : line);

/** Everything the lane said (`> …`) and the first line of each command it ran (`$ …`), without unfit lines. */
export const excerptOf = (config: RezongConfig, lane: Lane): { lines: string[]; dropped: Dropped } => {
  const dropped: Dropped = {};
  const session = lane.session === undefined ? undefined : sessionText(config.sessionsDir, lane.cwd, lane.session);
  const lines = ownWords(session ?? "", Date.parse(lane.openedAt)).flatMap(({ kind, text }) => {
    const filtered = filterLines(kind === "said" ? text : (text.trim().split("\n")[0] ?? ""));
    addDropped(dropped, filtered.dropped);
    const mark = kind === "said" ? ">" : "$";
    return filtered.lines.filter((line) => line.trim() !== "").map((line) => `${mark} ${shorten(line.trim())}`);
  });
  return { lines, dropped };
};

const candidate = async (
  { config, journal }: DistillDeps,
  lane: Lane,
  report: LaneReport,
  verdict: Verdict,
): Promise<string> => {
  const dropped: Dropped = {};
  const fit = (texts: readonly string[]): string[] =>
    texts.flatMap((text) => {
      const filtered = filterLines(text);
      addDropped(dropped, filtered.dropped);
      const line = filtered.lines.join(" ").replace(/\s+/g, " ").trim();
      return line === "" ? [] : [line];
    });
  const bullets = (texts: readonly string[]): string => fit(texts).map((text) => `- ${text}`).join("\n") || "(none)";

  const why = verdict.reasons.length > 0 ? ` (${fit(verdict.reasons).join("; ")})` : "";
  const parts = [
    `${MARKER}candidate -->`,
    `# ${fit([lane.title])[0] ?? lane.key}`,
    `Lane ${lane.key}, family ${familyOf(lane.key)}, closed ${closedAtOf(lane)}. Verdict: ${verdict.kind}${why}.`,
    `## Summary\n\n${fit([report.summary])[0] ?? "(none)"}`,
  ];
  if (verdict.kind === "procedure") {
    const recorded = (await journal.checkpoints(lane.key)).map(({ step, result }) => `${step}: ${result}`);
    parts.push(`## Steps\n\n${bullets(report.runbook?.length ? report.runbook : recorded)}`);
  }
  parts.push(`## Pitfalls\n\n${bullets(report.pitfalls)}`);
  if (verdict.kind === "procedure") {
    const excerpt = excerptOf(config, lane);
    addDropped(dropped, excerpt.dropped);
    const last = excerpt.lines.slice(-EXCERPT_LINES);
    parts.push(
      `## Excerpt\n\nThe last ${last.length} of ${excerpt.lines.length} lines the lane said or ran. Raw material: none of it may stay.`,
      [EXCERPT_START, ...last, EXCERPT_END].join("\n"),
    );
  }
  const left = describeDropped(dropped);
  if (left !== undefined) parts.push(`[${left}]`);
  return `${parts.join("\n\n")}\n`;
};

/** `distill`: the queue, each lane with its verdict. */
export const distillList = async ({ config, registry }: DistillDeps): Promise<DistillResult> => {
  const lines: string[] = [];
  for (const { key, closedAt } of await pending(config.stateDir)) {
    const lane = await registry.read(key);
    // A lane at work again has nothing to teach yet; its next closing puts it back.
    if (lane === null || closedAtOf(lane) !== closedAt) continue;
    const { verdict } = await judgeLane(config.stateDir, lane);
    const why = verdict.reasons.length > 0 ? ` (${verdict.reasons.join("; ")})` : "";
    lines.push(`DISTILL ${key} ${closedAt} family=${familyOf(key)} kind=${verdict.kind}${why}`);
  }
  return { lines, code: 0 };
};

/** `distill <key>`: the candidate of one lane, printed or written; `drop` takes the lane off the queue. */
export const distillLane = async (
  deps: DistillDeps,
  key: string,
  options: { write?: boolean; drop?: boolean } = {},
): Promise<DistillResult> => {
  const { stateDir } = deps.config;
  const lane = await deps.registry.read(key);
  if (lane === null) return { lines: [`DISTILL_REFUSED ${key} unknown lane`], code: 1 };
  if (options.drop === true) {
    const dropped = await settle(stateDir, key, deps.clock.now());
    return dropped
      ? { lines: [`DISTILL_DROPPED ${key}`], code: 0 }
      : { lines: [`DISTILL_REFUSED ${key} is not on the queue`], code: 1 };
  }

  const { verdict, report } = await judgeLane(stateDir, lane);
  if (verdict.kind === "none" || report === undefined)
    return { lines: [`DISTILL_NONE ${key} ${verdict.reasons.join("; ")}`], code: 0 };
  const text = await candidate(deps, lane, report, verdict);
  if (options.write !== true) return { lines: [text.trimEnd()], code: 0 };

  const path = candidatePath(stateDir, key);
  const before = await readFile(path, "utf8").catch(() => undefined);
  // The lead may be rewriting that very file.
  if (before !== undefined && before !== text)
    return { lines: [`DISTILL_REFUSED ${key} ${path} is there with another text: move it away first`], code: 1 };
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
  return { lines: [`CANDIDATE ${key} kind=${verdict.kind} ${path}`], code: 0 };
};
