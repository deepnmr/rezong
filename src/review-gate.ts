// Review receipts and the merge gate, per docs/SPEC.md "Review and merge".

import { mkdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { appendSynced } from "./journal.ts";
import type { Lane, Registry } from "./registry.ts";
import { parseDone, pullRef, type PullRef } from "./signals.ts";
import type { Clock, Runner } from "./types.ts";
import { git, laneWorktrees, ownerOf } from "./worktrees.ts";

export type ReviewDeps = { stateDir: string; defaultCwd: string; registry: Registry; run: Runner; clock: Clock };

export type GateResult = { lines: string[]; code: 0 | 1 | 3 | 5 };

export const VERDICTS = ["CLEAR", "BLOCK"] as const;
export type Verdict = (typeof VERDICTS)[number];
/** Takes an earlier CLEAR of the same commit back, because a new review of it has begun. */
const WITHDRAWN = "WITHDRAWN";

/** One line of `<stateDir>/reviews.jsonl`. `by` and `pane` are what the caller said of itself, not proof. */
export type Review = {
  at: string;
  repo: string;
  number: number;
  sha: string;
  verdict: Verdict | typeof WITHDRAWN;
  by?: string;
  pane?: string;
};

export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

const LOOKUP_TIMEOUT_MS = 60_000;
const MERGE_TIMEOUT_MS = 120_000;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ");
const nameOf = ({ repo, number }: PullRef): string => `${repo}#${number}`;
const samePull = (left: PullRef, right: PullRef): boolean =>
  left.number === right.number && left.repo.toLowerCase() === right.repo.toLowerCase();

const badRef = (text: string): GateResult => ({
  lines: [`"${text}" is no pull request (expected <owner>/<repo>#<n> or https://github.com/<owner>/<repo>/pull/<n>)`],
  code: 1,
});

const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])\s+/;

/**
 * The lines of a Markdown text, each with whether it is the writer's own statement. What stands in a code block, a
 * quote or a list is an example, somebody else's word or a detail. A fence that is never closed runs to the end.
 */
const markdownLines = (text: string): { line: string; own: boolean }[] => {
  let fence: { mark: string; deepest: number } | undefined;
  let inList = false;
  return text.split(/\r?\n/).map((raw) => {
    const line = raw.replaceAll("\t", "    ");
    const indent = line.length - line.trimStart().length;
    if (fence) {
      const closing = /^(`{3,}|~{3,})\s*$/.exec(line.trimStart())?.[1];
      if (closing?.startsWith(fence.mark) && indent <= fence.deepest) fence = undefined;
      return { line, own: false };
    }
    const item = LIST_ITEM.test(line);
    const opening = /^((?:\s*(?:[-*+]|\d{1,9}[.)])\s+)*\s*)(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line);
    if (item) inList = true;
    else if (line.trim() !== "" && indent < 2) inList = false;
    if (opening) {
      const column = opening[1]?.length ?? 0;
      fence = { mark: opening[2] ?? opening[3] ?? "", deepest: item || column > 3 ? column + 3 : 3 };
      return { line, own: false };
    }
    return { line, own: !inList && indent < 4 && !line.trimStart().startsWith(">") };
  });
};

/** What a line says as a verdict: the words after a label, or the whole line when it begins with CLEAR or BLOCK. */
const verdictOf = (raw: string): string | undefined => {
  const line = raw.replace(/[*_`#]/g, "").trim();
  const labelled = /^(?:final\s+)?(?:verdict|판정)\s*[:：](.*)$/i.exec(line)?.[1]?.trim();
  return labelled ?? (/^(?:CLEAR|BLOCK(?:ED)?)\b/.test(line) ? line : undefined);
};

const PLAIN_CLEAR = /^CLEAR[.!]?$/;

/**
 * The last verdict in a reviewer's text. Emphasis and headings around a line do not count; code, quotes and lists
 * hold no verdict. A verdict line is CLEAR or BLOCK at its start, or anything after "Verdict:"; a CLEAR with more on
 * its line ("CLEAR once X is fixed") is no CLEAR, and an unreadable last verdict never falls back to an earlier one.
 */
export const lastVerdict = (text: string): { verdict: Verdict } | { problem: string } => {
  let last: string | undefined;
  /** Whether anything after the last verdict, wherever it stands, speaks against a CLEAR. */
  let doubted = false;
  for (const { line, own } of markdownLines(text)) {
    const found = verdictOf(line);
    // A label alone announces the verdict on a later line.
    if (own && found !== undefined) {
      last = found;
      doubted = false;
      continue;
    }
    const inside = verdictOf(line.replace(/^(?:\s*(?:>|[-*+]\s|\d{1,9}[.)]\s))+/, ""));
    if (inside !== undefined && !PLAIN_CLEAR.test(inside)) doubted = true;
    if (/\bBLOCK(?:ED)?\b|\bNOT\s+CLEAR\b/i.test(line.replace(/[*_`]/g, ""))) doubted = true;
  }
  if (last === undefined) return { problem: "no verdict line (CLEAR or BLOCK, outside of code, quotes and lists)" };
  if (PLAIN_CLEAR.test(last)) {
    // Toward refusal: such wording after the last plain CLEAR leaves no single reading.
    if (doubted) return { problem: "a BLOCK or a conditional verdict appears after the last CLEAR line, so the text has no single verdict" };
    return { verdict: "CLEAR" };
  }
  if (/^BLOCK(?:ED)?\b/.test(last) && !/\bCLEAR\b/.test(last)) return { verdict: "BLOCK" };
  return { problem: `the last verdict line is neither a plain CLEAR nor a BLOCK: ${JSON.stringify(last.slice(0, 120))}` };
};

const reviewsPath = (stateDir: string): string => join(stateDir, "reviews.jsonl");

/** All receipts in the order they were made. A line that cannot be read may be a BLOCK, so it is an error. */
export const readReviews = async (stateDir: string): Promise<Review[]> => {
  const path = reviewsPath(stateDir);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text.split("\n").flatMap((line, at) => {
    if (line.trim() === "") return [];
    try {
      return [JSON.parse(line) as Review];
    } catch {
      throw new Error(`unreadable review receipt at ${path}:${at + 1}`);
    }
  });
};

/** Asks gh and reads its answer; `what` names the question in an error. */
const ask = async <T>(run: Runner, args: readonly string[], what: string, parse: (out: string) => T): Promise<T> => {
  const { code, out, err } = await run(["gh", ...args], { timeoutMs: LOOKUP_TIMEOUT_MS });
  if (code !== 0) throw new Error(`gh ${what}: ${err.trim() || `exit ${code}`}`);
  try {
    return parse(out);
  } catch {
    throw new Error(`gh ${what}: unparseable output`);
  }
};

const viewPull = <T>(run: Runner, pull: PullRef, fields: string): Promise<T> =>
  ask(
    run,
    ["pr", "view", String(pull.number), "--repo", pull.repo, "--json", fields],
    `pr view ${nameOf(pull)}`,
    (out) => JSON.parse(out) as T,
  );

type Origin = { headRefOid?: string; headRefName?: string; commits?: { oid?: string }[] };

/** Whether a line of the HEAD reflog says that the commit was made in that folder, not fetched or checked out. */
const madeHere = (subject: string): boolean => {
  const action = subject.split(":")[0] ?? "";
  return /^(commit|cherry-pick|revert|am|rebase)\b/.test(action) && !/\((start|finish)\)/.test(action);
};

const authorship = async (
  { run, registry, defaultCwd }: ReviewDeps,
  lane: Lane,
  pull: PullRef,
  origin: Origin,
): Promise<string | undefined> => {
  const done = parseDone(lane.done);
  if ("signals" in done && done.signals.some((signal) => signal.kind === "merged" && samePull(signal, pull)))
    return "its done signals name the pull request";
  const branch = origin.headRefName ?? "";
  const otherKeys = (await registry.list()).map(({ key }) => key).filter((key) => key !== lane.key);
  if (ownerOf(basename(branch), [lane.key, ...otherKeys]) === lane.key) return `the branch ${branch} carries its name`;
  const commits = new Set((origin.commits ?? []).flatMap(({ oid }) => (oid ? [oid] : [])));
  if (origin.headRefOid) commits.add(origin.headRefOid);
  const trees = await laneWorktrees(run, lane, [], { defaultCwd, otherKeys });
  let unread = trees.length === 0;
  for (const { path } of trees) {
    // The reflog of HEAD belongs to one worktree, so a reviewer who only checked the branch out is not in it.
    const log = await git(run, path, "log", "-g", "--format=%H %gs", "HEAD");
    if (log.code !== 0) {
      unread = true;
      continue;
    }
    for (const line of log.out.split("\n")) {
      const [sha = "", ...subject] = line.split(" ");
      if (commits.has(sha) && madeHere(subject.join(" "))) return `commit ${sha.slice(0, 10)} was made in ${path}`;
    }
  }
  // No repository of the lane could be read: nothing tells the receipt apart from its own work.
  if (unread && lane.status !== "closed")
    return "no repository of this lane could be read; record the receipt from the lead pane";
  return undefined;
};

/** The lane working in the caller's pane. Closed lanes count only when no open lane has the pane. */
const lanesOfPane = async (registry: Registry, pane: string | undefined): Promise<Lane[]> => {
  if (!pane) return [];
  const lanes = (await registry.list()).filter((lane) => lane.pane === pane);
  const open = lanes.filter((lane) => lane.status !== "closed");
  return open.length > 0 ? open : lanes;
};

export type ReceiptInput = { pull: string; sha: string; by?: string } & ({ verdict: Verdict } | { from: string });

/** Appends that a CLEAR of this commit no longer holds; false when there was none. Receipts nobody can read may hold one. */
const withdrawClear = async ({ stateDir, clock }: ReviewDeps, pull: PullRef, sha: string): Promise<boolean> => {
  const reviews = await readReviews(stateDir).catch(() => undefined);
  const last = reviews?.findLast((review) => samePull(review, pull) && review.sha === sha);
  if (reviews !== undefined && last?.verdict !== "CLEAR") return false;
  const line: Review = { at: new Date(clock.now()).toISOString(), ...pull, sha, verdict: WITHDRAWN };
  await appendSynced(reviewsPath(stateDir), JSON.stringify(line));
  return true;
};

/**
 * Records a verdict for the commit that was reviewed, as long as that is still the head of the pull request. An
 * earlier CLEAR of that commit is taken back before anything can go wrong: a review that fails leaves no pass behind.
 */
export const reviewReceipt = async (
  deps: ReviewDeps,
  input: ReceiptInput,
  callerPane?: string,
): Promise<GateResult> => {
  const pull = pullRef(input.pull);
  if (!pull) return badRef(input.pull);
  const name = nameOf(pull);
  let withdrawn = false;
  const refused = (why: string, code: 1 | 5): GateResult => ({
    lines: [`RECEIPT_REFUSED ${name} ${why}`, ...(withdrawn ? [`REVIEW_WITHDRAWN ${name} CLEAR ${input.sha.toLowerCase()}`] : [])],
    code,
  });

  const sha = input.sha.toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) return refused("--sha takes the full 40 digits of the reviewed commit", 1);
  withdrawn = await withdrawClear(deps, pull, sha);
  let verdict: Verdict;
  if ("verdict" in input) verdict = input.verdict;
  else {
    let text: string;
    try {
      text = await readFile(input.from, "utf8");
    } catch (error) {
      return refused(message(error), 1);
    }
    const found = lastVerdict(text);
    if ("problem" in found) return refused(`${input.from}: ${found.problem}`, 1);
    verdict = found.verdict;
  }

  let origin: Origin;
  try {
    origin = await viewPull<Origin>(deps.run, pull, "headRefOid,headRefName,commits");
  } catch (error) {
    return refused(message(error), 1);
  }
  if (origin.headRefOid !== sha) return refused(`reviewed ${sha}, but the head is now ${origin.headRefOid ?? "unknown"}`, 5);
  // A BLOCK only ever closes the gate, so even the lane's own one is kept.
  if (verdict === "CLEAR")
    for (const lane of await lanesOfPane(deps.registry, callerPane)) {
      const why = await authorship(deps, lane, pull, origin);
      if (why !== undefined) return refused(`lane ${lane.key} made it and cannot review it: ${why}`, 5);
    }

  const review: Review = {
    at: new Date(deps.clock.now()).toISOString(),
    ...pull,
    sha,
    verdict,
    ...(input.by !== undefined ? { by: input.by } : {}),
    ...(callerPane ? { pane: callerPane } : {}),
  };
  await mkdir(deps.stateDir, { recursive: true });
  await appendSynced(reviewsPath(deps.stateDir), JSON.stringify(review));
  return { lines: [`REVIEW_RECORDED ${name} ${verdict} ${sha}`], code: 0 };
};

/** An entry of `statusCheckRollup`: a check run (status, conclusion) or a commit status (context, state). */
type RolledCheck = {
  name?: string;
  workflowName?: string;
  status?: string;
  conclusion?: string;
  startedAt?: string;
  context?: string;
  state?: string;
};

type CheckState = "passed" | "skipped" | "pending" | "failed";

const checkState = (check: RolledCheck): CheckState => {
  const running = check.status !== undefined && check.status !== "COMPLETED";
  const result = check.state ?? check.conclusion ?? "";
  if (running || result === "PENDING" || result === "EXPECTED") return "pending";
  if (result === "SUCCESS") return "passed";
  // A result this code does not know is no pass.
  return result === "SKIPPED" || result === "NEUTRAL" ? "skipped" : "failed";
};

/** A run cancelled because a newer one of the same check took its place says nothing about the commit. */
const replaced = (check: RolledCheck, all: readonly RolledCheck[]): boolean =>
  check.conclusion === "CANCELLED" &&
  all.some(
    (other) =>
      other.name === check.name &&
      other.workflowName === check.workflowName &&
      Date.parse(other.startedAt ?? "") > Date.parse(check.startedAt ?? ""),
  );

const checkProblems = (rollup: readonly RolledCheck[]): { passed: number; problems: string[] } => {
  const names: Record<CheckState, string[]> = { passed: [], skipped: [], pending: [], failed: [] };
  for (const check of rollup)
    if (!replaced(check, rollup)) names[checkState(check)].push(check.name ?? check.context ?? "unnamed");
  const problems: string[] = [];
  if (names.failed.length > 0) problems.push(`failed checks: ${names.failed.join(", ")}`);
  if (names.pending.length > 0) problems.push(`pending checks: ${names.pending.join(", ")}`);
  if (names.passed.length === 0)
    problems.push(names.skipped.length > 0 ? "no check passed, some were skipped" : "no check passed");
  return { passed: names.passed.length, problems };
};

/** A run of a GitHub Actions workflow, as the REST API names it. */
type WorkflowRun = { workflow_id: number; name: string | null; run_number: number; status: string | null; conclusion: string | null };

/**
 * The `pull_request` runs of the commit. One that waits for an approval, or whose workflow could not start, has no
 * jobs and so no entry among the checks of the pull request.
 */
const workflowRuns = (run: Runner, pull: PullRef, sha: string): Promise<WorkflowRun[]> =>
  ask(
    run,
    [
      "api",
      `repos/${pull.repo}/actions/runs?event=pull_request&head_sha=${sha}&per_page=100`,
      "--paginate",
      "--jq",
      ".workflow_runs[] | {workflow_id, name, run_number, status, conclusion}",
    ],
    `api actions/runs ${nameOf(pull)}`,
    (out) => out.split("\n").flatMap((line) => (line.trim() === "" ? [] : [JSON.parse(line) as WorkflowRun])),
  );

const runProblems = (runs: readonly WorkflowRun[]): string[] => {
  const unfinished: string[] = [];
  const unapproved: string[] = [];
  const unstarted: string[] = [];
  for (const run of runs) {
    const list =
      run.status !== "completed"
        ? unfinished
        : run.conclusion === "action_required"
          ? unapproved
          : run.conclusion === "startup_failure"
            ? unstarted
            : undefined;
    // GitHub cannot repeat a run that never started, so a later one that went through takes its place.
    const again = runs.some(
      (other) => other.workflow_id === run.workflow_id && other.run_number > run.run_number && other.conclusion === "success",
    );
    if (list && !again) list.push(list === unfinished ? `${run.name ?? "unnamed"} (${run.status ?? "unknown"})` : (run.name ?? "unnamed"));
  }
  return [
    ...(unapproved.length > 0 ? [`workflows waiting for approval: ${unapproved.join(", ")}`] : []),
    ...(unstarted.length > 0 ? [`workflows that could not start: ${unstarted.join(", ")}`] : []),
    ...(unfinished.length > 0 ? [`unfinished workflows: ${unfinished.join(", ")}`] : []),
  ];
};

/** The first way of merging, in the order of `MERGE_METHODS`, that the repository allows. */
const allowedMethod = async (run: Runner, { repo }: PullRef): Promise<MergeMethod | undefined> => {
  const fields = { merge: "mergeCommitAllowed", squash: "squashMergeAllowed", rebase: "rebaseMergeAllowed" } as const;
  const allowed = await ask(
    run,
    ["repo", "view", repo, "--json", Object.values(fields).join(",")],
    `repo view ${repo}`,
    (out) => JSON.parse(out) as Record<string, unknown>,
  );
  return MERGE_METHODS.find((method) => allowed[fields[method]] === true);
};

type Gate = { state?: string; isDraft?: boolean; headRefOid?: string; statusCheckRollup?: RolledCheck[] | null };

/** Passes only a reviewed and checked head; with `method` it also merges exactly that commit, `allowed` being a way the repository allows. */
export const mergeGate = async (
  deps: ReviewDeps,
  input: { pull: string; method?: MergeMethod | "allowed" },
): Promise<GateResult> => {
  const pull = pullRef(input.pull);
  if (!pull) return badRef(input.pull);
  const name = nameOf(pull);
  const unknown = (error: unknown): GateResult => ({ lines: [`GATE_UNKNOWN ${name} ${message(error)}`], code: 1 });
  let gate: Gate;
  let reviews: Review[];
  let runs: WorkflowRun[];
  try {
    gate = await viewPull<Gate>(deps.run, pull, "state,isDraft,headRefOid,statusCheckRollup");
    reviews = await readReviews(deps.stateDir);
    runs = gate.headRefOid ? await workflowRuns(deps.run, pull, gate.headRefOid) : [];
  } catch (error) {
    return unknown(error);
  }

  const sha = gate.headRefOid ?? "";
  const problems: string[] = [];
  if (sha === "") problems.push("GitHub names no head commit");
  if (gate.state !== "OPEN") problems.push(`state ${gate.state ?? "unknown"}`);
  if (gate.isDraft === true) problems.push("still a draft");
  const own = reviews.filter((review) => samePull(review, pull));
  const review = own.findLast((item) => item.sha === sha);
  const older = own.at(-1);
  if (review === undefined)
    problems.push(`no review of the head ${sha}${older === undefined ? "" : `: the last one was of ${older.sha}`}`);
  else if (review.verdict === WITHDRAWN)
    problems.push(`the review of ${sha} was begun again and has no new verdict`);
  else if (review.verdict !== "CLEAR") problems.push(`the last review of ${sha} is ${review.verdict}`);
  const checks = checkProblems(gate.statusCheckRollup ?? []);
  problems.push(...checks.problems, ...runProblems(runs));
  if (problems.length > 0) return { lines: problems.map((problem) => `GATE_REFUSED ${name} ${problem}`), code: 5 };

  const passed = `GATE_PASSED ${name} ${sha} checks=${checks.passed} reviewed=${review?.at}`;
  if (input.method === undefined) return { lines: [passed], code: 0 };
  let method: MergeMethod | undefined;
  try {
    method = input.method === "allowed" ? await allowedMethod(deps.run, pull) : input.method;
  } catch (error) {
    return unknown(error);
  }
  if (method === undefined) return { lines: [passed, `MERGE_REFUSED ${name} ${pull.repo} allows no way of merging`], code: 5 };
  const merged = await mergeAt(deps.run, pull, sha, method);
  return { lines: [passed, ...merged.lines], code: merged.code };
};

/** Merges once, pinned to `sha`, and then looks: what gh answers is not the proof, and a merge is never repeated. */
const mergeAt = async (run: Runner, pull: PullRef, sha: string, method: MergeMethod): Promise<GateResult> => {
  const name = nameOf(pull);
  const argv = ["gh", "pr", "merge", String(pull.number), "--repo", pull.repo, `--${method}`, "--match-head-commit", sha];
  const { code, err } = await run(argv, { timeoutMs: MERGE_TIMEOUT_MS });
  const said = code === 0 ? "" : err.replace(/\s+/g, " ").trim() || `exit ${code}`;
  let after: { state?: string; headRefOid?: string; mergeCommit?: { oid?: string } | null };
  try {
    after = await viewPull(run, pull, "state,headRefOid,mergeCommit");
  } catch (error) {
    return { lines: [`MERGE_UNVERIFIED ${name} ${said === "" ? "" : `${said}; `}${message(error)}`], code: 3 };
  }
  if (after.state === "MERGED" && after.headRefOid === sha)
    return { lines: [`MERGED ${name} ${after.mergeCommit?.oid ?? "-"} head=${sha}`], code: 0 };
  // Stopped after its time limit, the merge may still be on its way; accepted but open, it waits in a merge queue.
  if (code === 0 || code === 124)
    return { lines: [`MERGE_UNVERIFIED ${name} state ${after.state ?? "unknown"}${said === "" ? "" : `: ${said}`}`], code: 3 };
  return { lines: [`MERGE_REFUSED ${name} ${said}`], code: 5 };
};
