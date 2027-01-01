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

type Entry = { path: string; branch: string };

const listTrees = async (run: Runner, folder: string): Promise<{ main: string; linked: Entry[] } | ExecResult> => {
  const listed = await git(run, folder, "worktree", "list", "--porcelain");
  if (listed.code !== 0) return listed;
  const entries = listed.out
    .split("\n\n")
    .map((block) => ({
      path: /^worktree (.*)$/m.exec(block)?.[1] ?? "",
      branch: /^branch refs\/heads\/(.*)$/m.exec(block)?.[1] ?? "",
      gone: /^prunable/m.test(block),
    }))
    .filter((entry) => entry.path !== "");
  return { main: entries[0]?.path ?? folder, linked: entries.slice(1).filter((entry) => !entry.gone) };
};

/** The lane a name belongs to: `x-fix` is of lane `x`, unless there is a lane `x-fix`. */
export const ownerOf = (name: string, keys: readonly string[]): string | undefined =>
  keys
    .filter((key) => name === key || name.startsWith(`${key}-`))
    .sort((left, right) => right.length - left.length)[0];

/** Whether a worktree was made for lane `key`: called exactly that, or `<key>-…` with nothing in its names that is another lane's. */
const madeFor = (key: string, otherKeys: readonly string[], { path, branch }: Entry): boolean => {
  const names = [basename(path), basename(branch)];
  if (names.includes(key)) return true;
  const owners = names.map((name) => ownerOf(name, [key, ...otherKeys]));
  return owners.includes(key) && owners.every((owner) => owner === undefined || owner === key);
};

/**
 * The worktrees named after the lane (folder, or last part of the branch, `<key>` or `<key>-…`) in the repository
 * at its `cwd`, else the one the `cwd` is in; and those named after it in the repository at `defaultCwd`.
 * `pushedCommits` are known to be on the server although no remote-tracking branch may hold them.
 */
export const laneWorktrees = async (
  run: Runner,
  lane: { key: string; cwd: string },
  pushedCommits: readonly string[],
  { defaultCwd, otherKeys = [] }: { defaultCwd?: string; otherKeys?: readonly string[] } = {},
): Promise<Worktree[]> => {
  const found: Worktree[] = [];
  const addNamed = ({ main, linked }: { main: string; linked: Entry[] }): void => {
    for (const entry of linked)
      if (madeFor(lane.key, otherKeys, entry) && !found.some((tree) => tree.path === entry.path))
        found.push({ path: entry.path, main, named: true });
  };

  const own = await listTrees(run, lane.cwd);
  if ("linked" in own) {
    addNamed(own);
    if (found.length === 0) {
      const top = await git(run, lane.cwd, "rev-parse", "--show-toplevel");
      // Only a bare repository's own folder has no top level, and nothing is checked out in it.
      if (top.code === 0) found.push({ path: top.out.trim(), main: own.main, named: false });
    }
  } else if (!nothingThere(own)) {
    found.push({ path: lane.cwd, main: lane.cwd, named: false, problem: `git cannot be asked: ${reason(own)}` });
  }
  if (defaultCwd !== undefined && defaultCwd !== lane.cwd) {
    // Most lanes never touch this repository, so one that cannot be read holds none of them back.
    const standard = await listTrees(run, defaultCwd);
    if ("linked" in standard) addNamed(standard);
  }

  const trees: Worktree[] = [];
  for (const tree of found) {
    const problem = tree.problem ?? (await unsavedWork(run, tree, pushedCommits));
    trees.push(problem === undefined ? tree : { ...tree, problem });
  }
  return trees;
};

const count = (amount: number, one: string, many: string): string => `${amount} ${amount === 1 ? one : many}`;

/** What git reads as an address wherever it stands: a scheme, `host:path`, or a path written as one. */
const ADDRESS = /^(\/|~|\.\.?\/)|:/;

/** Whether `url`, a push URL as git reports it, is a mere word put there to make every push fail. */
const leadsNowhere = async (run: Runner, { path, main }: Worktree, url: string): Promise<boolean> => {
  if (ADDRESS.test(url)) return false;
  // Git takes such a word for a relative path, so a repository of that name can be pushed to.
  for (const folder of new Set([path, main])) {
    const asked = await git(run, folder, "ls-remote", `./${url}`);
    if (asked.code === 0 || !/does not appear to be a git repository/.test(asked.err)) return false;
  }
  return true;
};

/** Whether pushing to `remote` was switched off: it has push URLs of its own, and none of them leads anywhere. */
const pushBlocked = async (run: Runner, tree: Worktree, remote: string): Promise<boolean> => {
  const urls = async (...kind: string[]): Promise<string[]> => {
    const asked = await git(run, tree.path, "remote", "get-url", ...kind, "--all", remote);
    return asked.code === 0 ? asked.out.split("\n").filter((line) => line !== "") : [];
  };
  const fetchUrls = await urls();
  const pushUrls = await urls("--push");
  if (fetchUrls.length === 0 || pushUrls.length === 0) return false;
  for (const url of pushUrls) if (fetchUrls.includes(url) || !(await leadsNowhere(run, tree, url))) return false;
  return true;
};

const canPushSomewhere = async (run: Runner, tree: Worktree, remotes: readonly string[]): Promise<boolean> => {
  for (const remote of remotes) if (!(await pushBlocked(run, tree, remote))) return true;
  return false;
};

const unsavedWork = async (
  run: Runner,
  tree: Worktree,
  pushedCommits: readonly string[],
): Promise<string | undefined> => {
  const { path } = tree;
  const problems: string[] = [];
  const status = await git(run, path, "status", "--porcelain", "--untracked-files=no");
  if (status.code !== 0) return `git cannot be asked: ${reason(status)}`;
  const changes = status.out.split("\n").filter((line) => line !== "").length;
  if (changes > 0) problems.push(count(changes, "changed tracked file", "changed tracked files"));

  const remotes = await git(run, path, "remote");
  if (remotes.code !== 0) problems.push(`git cannot be asked: ${reason(remotes)}`);
  else if (await canPushSomewhere(run, tree, remotes.out.split("\n").filter((name) => name !== ""))) {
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
