// The git folders a lane worked in: is everything in them pushed, and can they go (docs/SPEC.md "Worktrees").

import { basename } from "node:path";

import type { ExecResult, Runner } from "./types.ts";

export type Worktree = {
  path: string;
  /** The repository's main folder, from which the others are removed. */
  main: string;
  /** Carries the lane's name, so it was made for the lane and goes with it. */
  named: boolean;
  /** Why its work would be lost from sight, or why that cannot be told. */
  problem?: string;
};

const GIT_TIMEOUT_MS = 30_000;

export const git = (run: Runner, folder: string, ...args: string[]): Promise<ExecResult> =>
  run(["git", "--no-optional-locks", "-C", folder, ...args], { timeoutMs: GIT_TIMEOUT_MS });

const reason = ({ code, err }: ExecResult): string => err.replace(/\s+/g, " ").trim() || `exit ${code}`;

/** Answers of git that mean there is no work to look after, as opposed to work it cannot show. */
const nothingThere = ({ code, err }: ExecResult): boolean =>
  code === 127 || /not a git repository|cannot change to/i.test(err);

/**
 * The worktrees named after the lane (folder `<key>`, branch `<key>` or `…/<key>`), else the one its `cwd`
 * is in. `pushedCommits` are known to be on the server although no remote-tracking branch may hold them.
 */
export const laneWorktrees = async (
  run: Runner,
  lane: { key: string; cwd: string },
  pushedCommits: readonly string[],
): Promise<Worktree[]> => {
  const listed = await git(run, lane.cwd, "worktree", "list", "--porcelain");
  if (nothingThere(listed)) return [];
  if (listed.code !== 0)
    return [{ path: lane.cwd, main: lane.cwd, named: false, problem: `git cannot be asked: ${reason(listed)}` }];

  const entries = listed.out
    .split("\n\n")
    .map((block) => ({
      path: /^worktree (.*)$/m.exec(block)?.[1] ?? "",
      branch: /^branch refs\/heads\/(.*)$/m.exec(block)?.[1] ?? "",
      gone: /^prunable/m.test(block),
    }))
    .filter((entry) => entry.path !== "");
  const main = entries[0]?.path ?? lane.cwd;
  const found: Worktree[] = entries
    .slice(1)
    .filter(({ path, branch, gone }) => !gone && (basename(path) === lane.key || basename(branch) === lane.key))
    .map(({ path }) => ({ path, main, named: true }));
  if (found.length === 0) {
    const top = await git(run, lane.cwd, "rev-parse", "--show-toplevel");
    // Only a bare repository's own folder has no top level, and nothing is checked out in it.
    if (top.code === 0) found.push({ path: top.out.trim(), main, named: false });
  }

  const trees: Worktree[] = [];
  for (const tree of found) {
    const problem = await unsavedWork(run, tree.path, pushedCommits);
    trees.push(problem === undefined ? tree : { ...tree, problem });
  }
  return trees;
};

const count = (amount: number, one: string, many: string): string => `${amount} ${amount === 1 ? one : many}`;

const unsavedWork = async (
  run: Runner,
  path: string,
  pushedCommits: readonly string[],
): Promise<string | undefined> => {
  const problems: string[] = [];
  const status = await git(run, path, "status", "--porcelain", "--untracked-files=no");
  if (status.code !== 0) return `git cannot be asked: ${reason(status)}`;
  const changes = status.out.split("\n").filter((line) => line !== "").length;
  if (changes > 0) problems.push(count(changes, "changed tracked file", "changed tracked files"));

  const remotes = await git(run, path, "remote");
  if (remotes.out.trim() !== "") {
    const known: string[] = [];
    for (const commit of pushedCommits)
      if ((await git(run, path, "cat-file", "-e", `${commit}^{commit}`)).code === 0) known.push(commit);
    const ahead = await git(run, path, "rev-list", "--count", "HEAD", "--not", "--remotes", ...known);
    if (ahead.code !== 0) problems.push(`git cannot be asked: ${reason(ahead)}`);
    else if (Number(ahead.out) > 0) problems.push(`${count(Number(ahead.out), "commit", "commits")} on no remote`);
  }
  return problems.length > 0 ? problems.join(", ") : undefined;
};

/** Removes a worktree the way git allows without force; the reason when git refuses. Its branch stays. */
export const removeWorktree = async (run: Runner, tree: Worktree): Promise<string | undefined> => {
  const removed = await git(run, tree.main, "worktree", "remove", tree.path);
  return removed.code === 0 ? undefined : reason(removed);
};
