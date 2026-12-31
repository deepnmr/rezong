// Runbooks the lead approved: who may approve what, the ledger, and which ones a new lane is shown (docs/SPEC.md "Runbooks").

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { RezongConfig } from "./config.ts";
import { candidatePath, closedAtOf, excerptOf, EXCERPT_END, EXCERPT_START, familyOf, judgeLane, MARKER, settle } from "./distill.ts";
import { appendSynced, readJsonl } from "./journal.ts";
import type { Lane, Registry } from "./registry.ts";
import { lineProblem } from "./secret-scan.ts";
import type { Clock } from "./types.ts";

export type RunbookDeps = { config: RezongConfig; registry: Registry; clock: Clock };

type Approval = {
  at: string;
  name: string;
  family: string;
  path: string;
  sha256: string;
  by: string;
  from: { key: string; closedAt: string }[];
  expiresAt: string;
};

export type ApproveInput = {
  file: string;
  from: readonly string[];
  by: string;
  name?: string;
  days?: number;
  callerPane?: string;
};

const DAY_MS = 86_400_000;
const STANDARD_DAYS = 60;
const MOST_DAYS = 180;
const MOST_LINES = 60;
const SHOWN = 2;
/** Shorter sentences ("Done.") may well be written twice without being copied. */
const COPIED_LENGTH = 20;

const ledgerPath = (config: RezongConfig): string => join(config.stateDir, "runbooks.jsonl");
const runbooksDir = (config: RezongConfig): string =>
  resolve(config.runbooksDir === "" ? join(config.stateDir, "runbooks") : config.runbooksDir);

const sha256 = (content: string | Uint8Array): string => new Bun.CryptoHasher("sha256").update(content).digest("hex");

/** The approval in force for each name: the last one. */
const approvals = async (config: RezongConfig): Promise<Approval[]> => {
  const last = new Map<string, Approval>();
  for (const item of await readJsonl<Approval>(ledgerPath(config))) {
    last.delete(item.name);
    last.set(item.name, item);
  }
  return [...last.values()];
};

type State = "ok" | "expired" | "changed" | "missing";

const stateOf = async (item: Approval, nowMs: number): Promise<State> => {
  const content = await readFile(item.path).catch(() => undefined);
  if (content === undefined) return "missing";
  if (sha256(content) !== item.sha256) return "changed";
  return Date.parse(item.expiresAt) > nowMs ? "ok" : "expired";
};

const bare = (line: string): string => line.replace(/^[\s>*+-]+/, "").replace(/\s+/g, " ").trim().toLowerCase();

/** The numbers of the lines that still are the lane's own output instead of the lead's words. */
const copiedLines = async (config: RezongConfig, lines: readonly string[], lanes: readonly Lane[]): Promise<number[]> => {
  const raw: string[] = [];
  for (const lane of lanes) {
    raw.push(...excerptOf(config, lane).lines);
    const candidate = await readFile(candidatePath(config.stateDir, lane.key), "utf8").catch(() => "");
    raw.push(...(candidate.split(EXCERPT_START)[1]?.split(EXCERPT_END)[0]?.split("\n") ?? []));
  }
  const sentences = new Set(raw.filter((line) => line.startsWith(">")).map(bare).filter((line) => line.length >= COPIED_LENGTH));
  const commands = new Set(raw.filter((line) => line.startsWith("$")));
  return lines.flatMap((line, at) =>
    line.includes(MARKER) || sentences.has(bare(line)) || commands.has(line.trim()) ? [at + 1] : [],
  );
};

const textRefusals = async (config: RezongConfig, text: string, lanes: readonly Lane[]): Promise<string[]> => {
  const refusals: string[] = [];
  const lines = text.trimEnd().split("\n");
  if (text.trim() === "") refusals.push("the file is empty");
  if (lines.length > MOST_LINES) refusals.push(`${lines.length} lines, at most ${MOST_LINES} are allowed`);
  const copied = await copiedLines(config, lines, lanes);
  if (copied.length > 0) refusals.push(`copied from the candidate instead of rewritten: line ${copied.join(", ")}`);
  const unfit = lines.flatMap((line, at) => {
    const problem = lineProblem(line);
    return problem === undefined ? [] : [`line ${at + 1} (${problem})`];
  });
  if (unfit.length > 0) refusals.push(`not fit to be passed on: ${unfit.join(", ")}`);
  return refusals;
};

/** A name is only what the caller says, and a pane id can be hidden: this stops mistakes, not a lane set on cheating. */
const isLaneItself = async ({ config, registry }: RunbookDeps, input: ApproveInput, from: readonly Lane[]): Promise<boolean> => {
  const lanes = await registry.list();
  if (lanes.some((lane) => lane.key === input.by)) return true;
  const pane = input.callerPane;
  if (pane === undefined || pane === "") return false;
  if (from.some((lane) => lane.pane === pane)) return true;
  return pane !== config.leadPane && lanes.some((lane) => lane.status !== "closed" && lane.pane === pane);
};

export const approveRunbook = async (
  deps: RunbookDeps,
  input: ApproveInput,
): Promise<{ lines: string[]; code: 0 | 1 }> => {
  const { config, registry, clock } = deps;
  const refusals: string[] = [];
  const lanes: Lane[] = [];
  for (const key of new Set(input.from)) {
    const lane = await registry.read(key);
    if (lane === null) {
      refusals.push(`unknown lane ${key}`);
      continue;
    }
    lanes.push(lane);
    const { verdict } = await judgeLane(config.stateDir, lane);
    if (verdict.kind !== "procedure") refusals.push(`lane ${key} proves no procedure: ${verdict.reasons.join("; ")}`);
  }

  const families = new Set(lanes.map((lane) => familyOf(lane.key)));
  if (families.size > 1) refusals.push(`the lanes are of different families: ${[...families].join(", ")}`);
  const family = [...families][0] ?? "";
  const name = input.name ?? family;
  const taken = (await approvals(config)).find((item) => item.name === name);
  if (lanes.length > 0) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) refusals.push(`invalid name "${name}"`);
    if (taken !== undefined && taken.family !== family) refusals.push(`the name ${name} belongs to the family ${taken.family}`);
  }

  const days = input.days ?? STANDARD_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MOST_DAYS) refusals.push(`--days must be 1 to ${MOST_DAYS}`);
  if (await isLaneItself(deps, input, lanes)) refusals.push("a lane cannot approve: that is for the lead");

  const text = await readFile(input.file, "utf8").catch(() => undefined);
  if (text === undefined) refusals.push(`file not found: ${input.file}`);
  else refusals.push(...(await textRefusals(config, text, lanes)));
  if (refusals.length > 0 || text === undefined) return { lines: refusals.map((why) => `RUNBOOK_REFUSED ${why}`), code: 1 };

  const dir = runbooksDir(config);
  const path = join(dir, `${name}.md`);
  await mkdir(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, path);
  const now = clock.now();
  const approval: Approval = {
    at: new Date(now).toISOString(),
    name,
    family,
    path,
    sha256: sha256(text),
    by: input.by,
    from: lanes.map((lane) => ({ key: lane.key, closedAt: closedAtOf(lane) ?? "" })),
    expiresAt: new Date(now + days * DAY_MS).toISOString(),
  };
  await mkdir(config.stateDir, { recursive: true });
  await appendSynced(ledgerPath(config), JSON.stringify(approval));
  for (const lane of lanes) await settle(config.stateDir, lane.key, now);
  return { lines: [`RUNBOOK_APPROVED ${name} family=${family} expires=${approval.expiresAt} ${path}`], code: 0 };
};

/** All approved runbooks with their state; with a lane name, its family and that family's runbooks. */
export const listRunbooks = async ({ config, clock }: RunbookDeps, key?: string): Promise<string[]> => {
  const family = key === undefined ? undefined : familyOf(key);
  const lines = family === undefined ? [] : [`FAMILY ${key} -> ${family}`];
  for (const item of await approvals(config)) {
    if (family !== undefined && item.family !== family) continue;
    const from = item.from.map((lane) => lane.key).join(",");
    const state = await stateOf(item, clock.now());
    lines.push(`RUNBOOK ${item.name} family=${item.family} state=${state} expires=${item.expiresAt} by=${JSON.stringify(item.by)} from=${from} ${item.path}`);
  }
  return lines;
};

/** The paths a new lane of this name is shown: approved, unexpired, unchanged since; the newest first. */
export const runbooksFor = async (config: RezongConfig, key: string, nowMs: number): Promise<string[]> => {
  const paths: string[] = [];
  for (const item of (await approvals(config)).reverse()) {
    if (paths.length === SHOWN) break;
    if (item.family === familyOf(key) && (await stateOf(item, nowMs)) === "ok") paths.push(item.path);
  }
  return paths;
};
