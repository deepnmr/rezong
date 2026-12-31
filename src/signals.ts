import { homedir } from "node:os";
import { resolve } from "node:path";

import { underHome } from "./config.ts";
import { fetchHttp, type Http, type Runner } from "./types.ts";
import { shellSyntax, splitSignals, type Word } from "./words.ts";

export type Signal = { raw: string } & (
  | { kind: "merged" | "closed"; repo: string; number: number }
  | { kind: "published"; pkg: string; version: string }
  | { kind: "file"; path: string; sha256?: string; json: { field: string; value: string }[] }
  | { kind: "url"; url: string; status: number; body?: string }
  | { kind: "cmd"; argv: string[] }
);

export type Check = {
  signal: string;
  ok: boolean;
  detail: string;
  /** `merged` only: the last commit of the pull request, which GitHub therefore has. */
  head?: string;
};

export type VerifyTools = {
  run: Runner;
  /** The lane's folder: commands run in it and relative paths start from it. */
  cwd: string;
  exists?: (path: string) => Promise<boolean>;
  http?: Http;
  home?: string;
};

const LOOKUP_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 120_000;
const OUTPUT_TAIL = 300;

const REF = /^([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#(\d+)$/;
const ADDRESS = /^https?:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/(pull|issues)\/(\d+)(?:[/?#]\S*)?$/;
const PACKAGE = /^(?:@[a-z0-9~][\w.~-]*\/)?[a-z0-9~][\w.~-]*$/i;

export type PullRef = { repo: string; number: number };

/** Reads `<owner>/<repo>#<n>`, or the GitHub address of a page of that kind. */
const readRef = (text: string, page: "pull" | "issues"): PullRef | undefined => {
  const ref = REF.exec(text);
  if (ref) return { repo: ref[1] as string, number: Number(ref[2]) };
  const address = ADDRESS.exec(text);
  return address?.[2] === page ? { repo: address[1] as string, number: Number(address[3]) } : undefined;
};

export const pullRef = (text: string): PullRef | undefined => readRef(text, "pull");

/** Parse a done text (signals joined by " and ") into signals or syntax errors. */
export const parseDone = (text: string): { signals: Signal[] } | { errors: string[] } => {
  const split = splitSignals(text);
  if ("error" in split) return { errors: [split.error] };
  if (split.parts.length === 0) return { errors: ["empty done text"] };

  const signals: Signal[] = [];
  const errors: string[] = [];
  for (const { raw, words } of split.parts) {
    const signal = parseSignal(raw, words);
    if (typeof signal === "string") errors.push(signal);
    else signals.push(signal);
  }
  return errors.length > 0 ? { errors } : { signals };
};

/** One signal, or what is wrong with it. */
const parseSignal = (raw: string, [head, ...words]: readonly Word[]): Signal | string => {
  const rest = words.map((word) => word.text).join(" ");
  switch (head?.text) {
    case "merged":
    case "closed": {
      const kind = head.text;
      const page = kind === "merged" ? "pull" : "issues";
      const ref = readRef(rest, page);
      if (ref) return { kind, raw, ...ref };
      return `malformed repo ref in "${raw}" (expected <owner>/<repo>#<n> or https://github.com/<owner>/<repo>/${page}/<n>)`;
    }
    case "published": {
      const at = rest.lastIndexOf("@");
      const pkg = rest.slice(0, Math.max(0, at));
      const version = rest.slice(at + 1);
      if (!PACKAGE.test(pkg) || !/^\S+$/.test(version))
        return `malformed published signal "${raw}" (expected <name>@<version>)`;
      return { kind: "published", raw, pkg, version };
    }
    case "file":
      return parseFile(raw, words);
    case "url":
      return parseUrl(raw, words);
    case "cmd": {
      if (words.length === 0) return `empty command in "${raw}"`;
      const syntax = shellSyntax(words);
      if (syntax !== undefined)
        return `"${raw}" needs a shell for ${syntax}: quote it, or write cmd sh -c '<command line>'`;
      return { kind: "cmd", raw, argv: words.map((word) => word.text) };
    }
    default:
      return `unknown signal "${raw}" (expected merged|closed|published|file|url|cmd; quote an " and " that belongs to a signal)`;
  }
};

const parseFile = (raw: string, words: readonly Word[]): Signal | string => {
  const texts = words.map((word) => word.text);
  const first = texts.findIndex((word) => /^(sha256=|json:)/.test(word));
  const path = texts.slice(0, first < 0 ? texts.length : first).join(" ");
  if (path === "") return `file path is missing in "${raw}"`;
  const signal: Signal & { kind: "file" } = { kind: "file", raw, path, json: [] };
  for (const option of first < 0 ? [] : texts.slice(first)) {
    const sha256 = /^sha256=([0-9a-f]{64})$/i.exec(option)?.[1];
    const json = /^json:([^=]+)=(.*)$/s.exec(option);
    if (sha256 !== undefined) signal.sha256 = sha256.toLowerCase();
    else if (json) signal.json.push({ field: json[1] as string, value: json[2] as string });
    else return `malformed "${option}" in "${raw}" (expected sha256=<64 hex digits> or json:<field>=<value>)`;
  }
  return signal;
};

const parseUrl = (raw: string, words: readonly Word[]): Signal | string => {
  const [url = "", ...conditions] = words.map((word) => word.text);
  if (!/^https?:\/\//.test(url) || !URL.canParse(url)) return `url must start with http:// or https:// in "${raw}"`;
  const status = /^\d{3}$/.test(conditions[0] ?? "") ? Number(conditions.shift()) : 200;
  const [body, ...more] = conditions;
  if (more.length > 0) return `too many words in "${raw}" (expected url <address> [status] ["body pattern"])`;
  if (body === undefined) return { kind: "url", raw, url, status };
  try {
    new RegExp(body);
  } catch {
    return `body pattern is no regular expression in "${raw}"`;
  }
  return { kind: "url", raw, url, status, body };
};

export const realExists = (path: string): Promise<boolean> => Bun.file(path).exists();

/** Verify every signal live, in order, never caching. A check that cannot be made is a failed check. */
export const verify = async (signals: readonly Signal[], tools: VerifyTools): Promise<Check[]> => {
  const results: Check[] = [];
  for (const signal of signals) {
    let result: Omit<Check, "signal">;
    try {
      result = await check(signal, tools);
    } catch (error) {
      result = failed(error instanceof Error ? error.message : String(error));
    }
    results.push({ signal: signal.raw, ...result });
  }
  return results;
};

const passed = (detail: string): Omit<Check, "signal"> => ({ ok: true, detail });
const failed = (detail: string): Omit<Check, "signal"> => ({ ok: false, detail });

const check = async (signal: Signal, tools: VerifyTools): Promise<Omit<Check, "signal">> => {
  switch (signal.kind) {
    case "merged":
    case "closed":
      return checkRef(signal, tools.run);
    case "published": {
      const result = await tools.run(["npm", "view", `${signal.pkg}@${signal.version}`, "version"], {
        timeoutMs: LOOKUP_TIMEOUT_MS,
      });
      if (result.code !== 0) return failed(result.err.trim() || `exit ${result.code}`);
      const printed = result.out.trim();
      return printed === signal.version ? passed(printed) : failed(`version ${printed}`);
    }
    case "file":
      return checkFile(signal, tools);
    case "url":
      return checkUrl(signal, tools.http ?? fetchHttp);
    case "cmd": {
      const { code, out, err } = await tools.run(signal.argv, { cwd: tools.cwd, timeoutMs: COMMAND_TIMEOUT_MS });
      if (code === 0) return passed("exit 0");
      const tail = `${out}\n${err}`.replace(/\s+/g, " ").trim().slice(-OUTPUT_TAIL);
      return failed(tail === "" ? `exit ${code}` : `exit ${code}: ${tail}`);
    }
  }
};

const checkRef = async (
  signal: Signal & { kind: "merged" | "closed" },
  run: Runner,
): Promise<Omit<Check, "signal">> => {
  const issue = signal.kind === "closed";
  const fields = issue ? "state" : "state,mergeCommit,headRefOid";
  const result = await run(
    ["gh", issue ? "issue" : "pr", "view", String(signal.number), "--repo", signal.repo, "--json", fields],
    { timeoutMs: LOOKUP_TIMEOUT_MS },
  );
  if (result.code !== 0) return failed(result.err.trim() || `exit ${result.code}`);
  let answer: { state?: string; mergeCommit?: { oid?: string } | null; headRefOid?: string };
  try {
    answer = JSON.parse(result.out) as typeof answer;
  } catch {
    return failed("unparseable gh output");
  }
  const state = String(answer.state ?? "");
  if (state !== (issue ? "CLOSED" : "MERGED")) return failed(`state ${state}`);
  if (issue) return passed(state);
  if (!answer.mergeCommit?.oid) return failed("MERGED without a merge commit");
  return {
    ...passed(`MERGED ${answer.mergeCommit.oid}`),
    ...(answer.headRefOid ? { head: answer.headRefOid } : {}),
  };
};

const checkFile = async (signal: Signal & { kind: "file" }, tools: VerifyTools): Promise<Omit<Check, "signal">> => {
  const path = resolve(tools.cwd, underHome(signal.path, tools.home ?? homedir()));
  if (!(await (tools.exists ?? realExists)(path))) return failed("missing");
  const found = ["present"];
  if (signal.sha256 !== undefined) {
    const hasher = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
    const actual = hasher.digest("hex");
    if (actual !== signal.sha256) return failed(`sha256 is ${actual}`);
    found.push("sha256 matches");
  }
  if (signal.json.length > 0) {
    let content: unknown;
    try {
      content = JSON.parse(await Bun.file(path).text());
    } catch {
      return failed("not valid JSON");
    }
    for (const { field, value } of signal.json) {
      const actual = fieldOf(content, field);
      const shown = typeof actual === "string" ? actual : JSON.stringify(actual);
      if (shown !== value) return failed(`${field} is ${shown ?? "missing"}, expected ${value}`);
    }
    found.push(`${signal.json.length} JSON field${signal.json.length === 1 ? " matches" : "s match"}`);
  }
  return passed(found.join(", "));
};

const fieldOf = (content: unknown, field: string): unknown =>
  field
    .split(".")
    .reduce<unknown>(
      (value, name) =>
        typeof value === "object" && value !== null && Object.hasOwn(value, name)
          ? (value as Record<string, unknown>)[name]
          : undefined,
      content,
    );

const checkUrl = async (signal: Signal & { kind: "url" }, http: Http): Promise<Omit<Check, "signal">> => {
  const response = await http(signal.url, { method: "GET", timeoutMs: LOOKUP_TIMEOUT_MS });
  if (response.status !== signal.status) return failed(`status ${response.status}, expected ${signal.status}`);
  if (signal.body === undefined) return passed(`status ${response.status}`);
  return new RegExp(signal.body).test(response.text)
    ? passed(`status ${response.status}, body matches`)
    : failed(`status ${response.status}, body does not match ${signal.body}`);
};
