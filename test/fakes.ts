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
  /** Text typed with `pane send-text`. */
  typed: { pane: string; text: string }[];
  /** Appended on every `agent prompt`: { pane, text }. */
  prompts: { pane: string; text: string }[];
  tabsCreated: { workspace?: string; cwd?: string; label?: string; env: string[] }[];
  tabsClosed: string[];
  runs: { pane: string; command: string }[];
  keys: { pane: string; keys: string }[];
  /** gh pr/issue state by "owner/repo#n": "MERGED" | "OPEN" | "CLOSED". */
  refs: Record<string, string>;
  /** The merge commit gh reports for a MERGED ref; null = none. */
  mergeCommit: string | null;
  /** The head commit gh reports for a pull request. */
  headCommit: string;
  /** npm view answers by "name@version": the printed version or "" for a 404. */
  published: Record<string, string>;
  /** Exit codes (or whole results) of every other program, by its argv joined with spaces; absent = 1. */
  commands: Record<string, number | ExecResult>;
  calls: string[][];
  /** The runner options of each call, in step with `calls`. */
  options: { timeoutMs?: number; cwd?: string }[];
  nextPane: number;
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
  runs: [],
  keys: [],
  refs: {},
  mergeCommit: MERGE_SHA,
  headCommit: HEAD_SHA,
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
        return ok({});
      }
      return { code: 1, out: "", err: `fake herdr: unknown ${argv.join(" ")}` };
    }
    if (program === "gh") {
      const repo = flag(argv, "--repo") ?? "";
      const number = argv[3] ?? "";
      const state = world.refs[`${repo}#${number}`];
      if (!state) return { code: 1, out: "", err: "not found" };
      const mergeCommit = state === "MERGED" && world.mergeCommit !== null ? { oid: world.mergeCommit } : null;
      return { code: 0, out: JSON.stringify({ state, mergeCommit, headRefOid: world.headCommit }), err: "" };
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
  const http = (async (url, init) => {
    requests.push({ url, method: init.method, ...(init.body !== undefined ? { body: init.body } : {}) });
    const route = handler(url, init);
    return {
      status: route.status ?? 200,
      headers: route.headers ?? {},
      text: typeof route.body === "string" ? route.body : JSON.stringify(route.body),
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
