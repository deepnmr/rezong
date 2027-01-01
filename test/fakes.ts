import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultConfig, type RezongConfig } from "../src/config.ts";
import type { Clock, ExecResult, Http, Runner } from "../src/types.ts";

export type FakePane = {
  pane_id: string;
  workspace_id: string;
  tab_id?: string;
  agent?: string;
  agent_status?: string;
  cwd?: string;
  terminal_title?: string;
};

export type FakeTree = {
  path: string;
  branch?: string;
  /** What `git status --porcelain` prints for tracked files. */
  changes?: string;
  /** Commits no remote-tracking branch has. */
  unpushed?: number;
  /** The checked-out commit; excluding it from a rev-list leaves nothing. */
  head?: string;
  /** What `git log -g --format="%H %gs"` prints: how HEAD moved in this folder. */
  reflog?: string[];
};

export type FakePull = {
  state: string;
  headRefOid: string;
  headRefName?: string;
  isDraft?: boolean;
  commits?: { oid: string }[];
  statusCheckRollup?: Record<string, string>[];
  mergeCommit?: { oid: string } | null;
};

/** A remote by its name, or with push URLs of its own. */
export type FakeRemote = string | { name: string; push?: string[] };

export type World = {
  panes: FakePane[];
  /** Per pane, the screens each `pane read` returns in order; the last one repeats. */
  screens: Record<string, string[]>;
  /** Per pane, the state `agent prompt --wait` and `agent wait` report; default "idle". */
  waitStates: Record<string, string>;
  /** Panes herdr refuses `agent prompt` for because it did not start their agent (numaru lanes). */
  notReady: string[];
  /** Panes whose agent ended, leaving the shell in the foreground. */
  shellInFront: string[];
  /** Runs after each `pane send-text`. */
  onTyped?: () => void;
  /** Runs after each `pane send-keys`. */
  onKeys?: () => void;
  /** Text typed with `pane send-text`. */
  typed: { pane: string; text: string }[];
  /** Appended on every `agent prompt`: { pane, text }. */
  prompts: { pane: string; text: string }[];
  tabsCreated: { workspace?: string; cwd?: string; label?: string; env: string[] }[];
  tabsClosed: string[];
  panesClosed: string[];
  /** Git repositories; the first tree of each is its main one. */
  repos: { remotes: FakeRemote[]; trees: FakeTree[] }[];
  treesRemoved: string[];
  runs: { pane: string; command: string }[];
  keys: { pane: string; keys: string }[];
  /** gh pr/issue state by "owner/repo#n": "MERGED" | "OPEN" | "CLOSED". */
  refs: Record<string, string>;
  /** The merge commit gh reports for a MERGED ref; null = none. */
  mergeCommit: string | null;
  /** The head commit gh reports for a pull request. */
  headCommit: string;
  /** Pull requests with more to them than a state, by "owner/repo#n"; `gh pr merge` works on these. */
  pulls: Record<string, FakePull>;
  /** Workflow runs of the `pull_request` event by "owner/repo@sha". */
  workflowRuns: Record<string, { workflow_id: number; name: string; run_number: number; status: string; conclusion: string | null }[]>;
  /** The ways of merging a repository allows; absent = all. */
  mergeMethods?: string[];
  /** npm view answers by "name@version": the printed version or "" for a 404. */
  published: Record<string, string>;
  /** Exit codes (or whole results) of every other program, by its argv joined with spaces; absent = 1. */
  commands: Record<string, number | ExecResult>;
  /** Rows `ps` prints; absent = ps fails. */
  processes?: { pid: number; ppid: number; elapsed: string; command: string }[];
  calls: string[][];
  /** The runner options of each call, in step with `calls`. */
  options: { timeoutMs?: number; cwd?: string }[];
  nextPane: number;
};

/** The end of a numaru screen with `text` in the input. */
export const inputScreen = (text = ""): string => {
  const rule = "─".repeat(20);
  return `${rule}\n${text}\n${rule}\n~/project`;
};

export const MERGE_SHA = "a".repeat(40);
export const HEAD_SHA = "b".repeat(40);

export const newWorld = (): World => ({
  panes: [],
  screens: {},
  waitStates: {},
  notReady: [],
  shellInFront: [],
  typed: [],
  prompts: [],
  tabsCreated: [],
  tabsClosed: [],
  panesClosed: [],
  repos: [],
  treesRemoved: [],
  runs: [],
  keys: [],
  refs: {},
  mergeCommit: MERGE_SHA,
  headCommit: HEAD_SHA,
  pulls: {},
  workflowRuns: {},
  published: {},
  commands: {},
  calls: [],
  options: [],
  nextPane: 9,
});

const ok = (result: unknown): ExecResult => ({ code: 0, out: JSON.stringify({ id: "t", result }), err: "" });
const flag = (argv: readonly string[], name: string): string | undefined => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};

const screenOf = (world: World, pane: string): string => {
  const list = world.screens[pane];
  if (!list || list.length === 0) return "";
  return list.length > 1 ? (list.shift() as string) : (list[0] as string);
};

const remoteOf = (remote: FakeRemote): Exclude<FakeRemote, string> =>
  typeof remote === "string" ? { name: remote } : remote;

const fakeGit = (world: World, dir: string, args: readonly string[]): ExecResult => {
  const said = (out: string): ExecResult => ({ code: 0, out, err: "" });
  const fatal = (message: string): ExecResult => ({ code: 128, out: "", err: `fatal: ${message}\n` });
  const holds = (tree: FakeTree): boolean => dir === tree.path || dir.startsWith(`${tree.path}/`);
  const repo = world.repos.find((item) => item.trees.some(holds));
  const tree = repo?.trees.filter(holds).sort((left, right) => right.path.length - left.path.length)[0];
  if (!repo || !tree) return fatal("not a git repository (or any of the parent directories): .git");
  const command = args.slice(0, 2).join(" ");
  if (command === "worktree list") {
    const blocks = repo.trees.map(
      ({ path, branch }) => `worktree ${path}\nHEAD ${"c".repeat(40)}\n${branch ? `branch refs/heads/${branch}` : "detached"}\n`,
    );
    return said(`${blocks.join("\n")}\n`);
  }
  if (command === "worktree remove") {
    const target = repo.trees.find((item) => item.path === args[2]);
    if (!target || target.changes) return fatal(`'${args[2]}' contains modified or untracked files`);
    repo.trees = repo.trees.filter((item) => item !== target);
    world.treesRemoved.push(target.path);
    return said("");
  }
  if (command === "rev-parse --show-toplevel") return said(`${tree.path}\n`);
  if (args[0] === "status") return said(tree.changes ?? "");
  if (args[0] === "log") return said((tree.reflog ?? []).map((line) => `${line}\n`).join(""));
  if (command === "remote") return said(repo.remotes.map((remote) => `${remoteOf(remote).name}\n`).join(""));
  if (command === "remote get-url") {
    const remote = repo.remotes.map(remoteOf).find(({ name }) => name === args.at(-1));
    if (!remote) return fatal(`No such remote '${args.at(-1)}'`);
    const fetchUrl = `https://git.example/${remote.name}.git`;
    return said((args.includes("--push") ? (remote.push ?? [fetchUrl]) : [fetchUrl]).map((url) => `${url}\n`).join(""));
  }
  if (args[0] === "ls-remote") {
    const path = join(dir, args[1] ?? "");
    const there = world.repos.some(({ trees }) => trees[0]?.path === path);
    return there ? said("") : fatal(`'${args[1]}' does not appear to be a git repository`);
  }
  if (args[0] === "cat-file") return args[2] === `${tree.head}^{commit}` ? said("") : fatal("Not a valid object name");
  if (args[0] === "rev-list") return said(`${tree.head && args.includes(tree.head) ? 0 : (tree.unpushed ?? 0)}\n`);
  return fatal(`fake git: unknown ${args.join(" ")}`);
};

export const fakeRunner = (world: World): Runner => {
  return async (argv, options) => {
    world.calls.push([...argv]);
    world.options.push({ ...options });
    const [program, a, b] = argv;
    if (program === "herdr") {
      if (a === "pane" && b === "list") return ok({ panes: world.panes });
      if (a === "agent" && b === "list") return ok({ agents: world.panes.filter((pane) => pane.agent) });
      if (a === "pane" && b === "read") return { code: 0, out: screenOf(world, argv[3] ?? ""), err: "" };
      if (a === "tab" && b === "create") {
        const paneId = `w:p${world.nextPane}`;
        const tabId = `w:t${world.nextPane++}`;
        const env = argv.flatMap((arg, at) => (arg === "--env" ? [argv[at + 1] ?? ""] : []));
        const workspace = flag(argv, "--workspace");
        const cwd = flag(argv, "--cwd");
        const label = flag(argv, "--label");
        world.tabsCreated.push({
          ...(workspace !== undefined ? { workspace } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(label !== undefined ? { label } : {}),
          env,
        });
        world.panes.push({
          pane_id: paneId,
          workspace_id: "w",
          tab_id: tabId,
          agent: "pi",
          agent_status: "working",
          ...(label !== undefined ? { terminal_title: label } : {}),
        });
        return ok({ root_pane: { pane_id: paneId, tab_id: tabId }, tab: { tab_id: tabId } });
      }
      if (a === "tab" && b === "close") {
        const tab = argv[3] ?? "";
        world.tabsClosed.push(tab);
        world.panes = world.panes.filter((pane) => pane.tab_id !== tab);
        return ok({});
      }
      if (a === "pane" && b === "close") {
        const pane = argv[3] ?? "";
        world.panesClosed.push(pane);
        world.panes = world.panes.filter((item) => item.pane_id !== pane);
        return ok({});
      }
      if (a === "pane" && b === "run") {
        world.runs.push({ pane: argv[3] ?? "", command: String(argv[4] ?? "") });
        return ok({});
      }
      if (a === "agent" && (b === "prompt" || b === "wait")) {
        const pane = argv[3] ?? "";
        if (b === "prompt" && world.notReady.includes(pane)) {
          const message = `agent ${pane} is not an active named agent`;
          return { code: 1, out: "", err: JSON.stringify({ error: { code: "agent_not_ready", message } }) };
        }
        if (b === "prompt") world.prompts.push({ pane, text: argv[4] ?? "" });
        const state = world.waitStates[pane] ?? "idle";
        if (state === "timeout") return { code: 1, out: "", err: "timeout waiting for agent state" };
        if (state === "error") return { code: 1, out: "", err: "pane not found" };
        return ok({ agent_status: state });
      }
      if (a === "pane" && b === "send-text") {
        world.typed.push({ pane: argv[3] ?? "", text: argv[4] ?? "" });
        world.onTyped?.();
        return { code: 0, out: "", err: "" };
      }
      if (a === "pane" && b === "process-info") {
        const shell = world.shellInFront.includes(flag(argv, "--pane") ?? "");
        return ok({
          process_info: {
            shell_pid: 1,
            foreground_process_group_id: shell ? 1 : 2,
            foreground_processes: [{ argv0: shell ? "-zsh" : "nmr", pid: shell ? 1 : 2 }],
          },
        });
      }
      if (a === "pane" && b === "send-keys") {
        world.keys.push({ pane: argv[3] ?? "", keys: argv.slice(4).join(" ") });
        world.onKeys?.();
        return ok({});
      }
      return { code: 1, out: "", err: `fake herdr: unknown ${argv.join(" ")}` };
    }
    if (program === "gh" && a === "api") {
      const asked = /^repos\/(.+)\/actions\/runs\?event=pull_request&head_sha=(\w+)&/.exec(b ?? "");
      if (!asked) return { code: 1, out: "", err: `fake gh api: unknown ${b}` };
      const runs = world.workflowRuns[`${asked[1]}@${asked[2]}`] ?? [];
      return { code: 0, out: runs.map((run) => `${JSON.stringify(run)}\n`).join(""), err: "" };
    }
    if (program === "gh" && a === "repo") {
      const allowed = world.mergeMethods ?? ["merge", "squash", "rebase"];
      const out = {
        mergeCommitAllowed: allowed.includes("merge"),
        squashMergeAllowed: allowed.includes("squash"),
        rebaseMergeAllowed: allowed.includes("rebase"),
      };
      return { code: 0, out: JSON.stringify(out), err: "" };
    }
    if (program === "gh") {
      const repo = flag(argv, "--repo") ?? "";
      const number = argv[3] ?? "";
      const pull = world.pulls[`${repo}#${number}`];
      if (pull && b === "merge") {
        if (world.mergeMethods?.every((method) => !argv.includes(`--${method}`)))
          return { code: 1, out: "", err: "GraphQL: This way of merging is not allowed on this repository." };
        if (flag(argv, "--match-head-commit") !== pull.headRefOid)
          return { code: 1, out: "", err: "GraphQL: Head branch was modified. Review and try the merge again." };
        pull.state = "MERGED";
        pull.mergeCommit = { oid: MERGE_SHA };
        return { code: 0, out: "", err: "" };
      }
      if (pull) {
        const fields = (flag(argv, "--json") ?? "").split(",") as (keyof FakePull)[];
        return { code: 0, out: JSON.stringify(Object.fromEntries(fields.map((name) => [name, pull[name]]))), err: "" };
      }
      const state = world.refs[`${repo}#${number}`];
      if (!state) return { code: 1, out: "", err: "not found" };
      const mergeCommit = state === "MERGED" && world.mergeCommit !== null ? { oid: world.mergeCommit } : null;
      return { code: 0, out: JSON.stringify({ state, mergeCommit, headRefOid: world.headCommit }), err: "" };
    }
    if (program === "git") return fakeGit(world, flag(argv, "-C") ?? "", argv.slice(argv.indexOf("-C") + 2));
    if (program === "ps") {
      if (!world.processes) return { code: 1, out: "", err: "fake ps: no processes" };
      const rows = world.processes.map((row) => `  ${row.pid}   ${row.ppid} ${row.elapsed.padStart(11)} ${row.command}`);
      return { code: 0, out: `${rows.join("\n")}\n`, err: "" };
    }
    if (program === "npm") {
      const version = world.published[argv[2] ?? ""];
      return version ? { code: 0, out: `${version}\n`, err: "" } : { code: 1, out: "", err: "E404" };
    }
    const answer = world.commands[argv.join(" ")] ?? 1;
    return typeof answer === "number" ? { code: answer, out: "", err: "" } : answer;
  };
};

export const fakeClock = (start: number): Clock & { advance(ms: number): void } => {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    advance: (ms) => {
      now += ms;
    },
  };
};

export type FakeRoute = { status?: number; body: unknown; headers?: Record<string, string> };

export const fakeFetch = (
  handler: (url: string, init: { method: string; body?: string }) => FakeRoute,
): Http & { requests: { url: string; method: string; body?: string }[] } => {
  const requests: { url: string; method: string; body?: string }[] = [];
  const http = (async (url, given) => {
    // Raw bytes are recorded as text, so a test compares them like any other body.
    const body = given.body instanceof Uint8Array ? new TextDecoder().decode(given.body) : given.body;
    const init = { method: given.method, ...(body !== undefined ? { body } : {}) };
    requests.push({ url, ...init });
    const route = handler(url, init);
    const text = typeof route.body === "string" ? route.body : JSON.stringify(route.body);
    return {
      status: route.status ?? 200,
      headers: route.headers ?? {},
      text,
      ...(given.binary === true ? { bytes: new TextEncoder().encode(text) } : {}),
    };
  }) as Http & { requests: typeof requests };
  http.requests = requests;
  return http;
};

export const withState = (): { dir: string; config: RezongConfig; done(): void } => {
  const dir = mkdtempSync(join(tmpdir(), "rezong-test-"));
  const config: RezongConfig = {
    ...defaultConfig("/home/test"),
    stateDir: join(dir, "state"),
    sessionsDir: join(dir, "sessions"),
    defaultCwd: "/repo",
  };
  return { dir, config, done: () => rmSync(dir, { recursive: true, force: true }) };
};
