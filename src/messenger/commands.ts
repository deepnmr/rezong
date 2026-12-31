// The messenger commands of the CLI (`send`, `reply`, `thread-done`, `react`, `thread`, `transcribe`, `fetch`). HTTP, clock, runner, environment and
// output come in as arguments, so the whole path from argv to request is tested without a process.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { parseCommand } from "../args.ts";
import { fill } from "../config.ts";
import type { Clock, Http, Runner } from "../types.ts";
import { UsageError } from "../usage.ts";
import { Discord, DISCORD_API } from "./discord.ts";
import { Ledger } from "./ledger.ts";
import { Slack, SLACK_API, type OnPost } from "./slack.ts";
import { Telegram, TELEGRAM_API, telegramTarget } from "./telegram.ts";
import { formatThreadRef, isFullRef, parseThreadRef, type Platform, type ThreadRef } from "./thread-ref.ts";

export type MessengerDeps = {
  http: Http;
  clock: Clock;
  run: Runner;
  /** Reads a `REZONG_*` variable by its name without the prefix. */
  env: (name: string) => string | undefined;
  print: (line: string) => void;
  /** The usage line of the running command, for error messages. */
  usage: string;
  /** Fetched files are kept in `<stateDir>/voice` and `<stateDir>/files`. */
  stateDir: string;
};

export const required = (deps: MessengerDeps, value: string | undefined, what: string): string => {
  if (value === undefined || value === "") throw new UsageError(`${what} is required\n${deps.usage}`);
  if (value.trim() === "") throw new UsageError(`${what} is blank\n${deps.usage}`);
  return value;
};

export const numeric = (what: string, raw: string): number => {
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new UsageError(`${what} must be numeric, got "${raw}"`);
  return value;
};

export const tokenOf = (deps: MessengerDeps, cmd: string, name: string): string => {
  const value = deps.env(name);
  if (value === undefined || value === "") throw new UsageError(`${cmd}: REZONG_${name} is not set`);
  return value;
};

/** Where a platform's API is: `REZONG_<PLATFORM>_API_URL`, for a proxy or a stand-in server, else the real one. */
export const apiOf = (deps: MessengerDeps, platform: "SLACK" | "TELEGRAM" | "DISCORD", standard: string): string => {
  const given = deps.env(`${platform}_API_URL`);
  if (given === undefined || given === "") return standard;
  if (!/^https?:\/\//.test(given))
    throw new UsageError(`REZONG_${platform}_API_URL must begin with http:// or https://, got "${given}"`);
  return given.replace(/\/+$/, "");
};

/** Notes the thread of each message, for `inbound slack`. The message is out, so a failure here is only told. */
const followThread =
  (deps: MessengerDeps): OnPost =>
  (channel, thread, ts) => {
    try {
      new Ledger(deps.stateDir, "slack").joined(channel, thread, ts, deps.clock.now());
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      deps.print(`LEDGER_FAIL slack:${channel}/${thread} ${reason.replace(/\s+/g, " ")}`);
    }
  };

export const slackOf = (deps: MessengerDeps, cmd: string): Slack =>
  new Slack(
    deps.http,
    deps.clock,
    tokenOf(deps, cmd, "SLACK_TOKEN"),
    deps.env("SLACK_COOKIE"),
    apiOf(deps, "SLACK", SLACK_API),
    followThread(deps),
  );
const telegramOf = (deps: MessengerDeps, cmd: string): Telegram =>
  new Telegram(deps.http, deps.clock, tokenOf(deps, cmd, "TELEGRAM_TOKEN"), apiOf(deps, "TELEGRAM", TELEGRAM_API));
export const discordOf = (deps: MessengerDeps, cmd: string): Discord =>
  new Discord(deps.http, deps.clock, tokenOf(deps, cmd, "DISCORD_TOKEN"), apiOf(deps, "DISCORD", DISCORD_API));

/** A place to write to; for Slack and Discord the ids may still be what an older caller gave, unchecked. */
type Target = { channel: string; thread?: string };

/**
 * Where a command goes. A full ref names platform, channel and thread by itself and wins over `--to`; any other
 * ref belongs to the channel in `--to`. An empty one, as a hook fills in for a lane without a thread, is none.
 */
const targetOf = (
  deps: MessengerDeps,
  cmd: string,
  platform: Platform,
  to: string | undefined,
  thread: string | undefined,
): Target => {
  if (thread !== undefined && isFullRef(thread)) {
    const ref = parseThreadRef(thread);
    if (ref.platform !== platform) throw new UsageError(`${cmd}: ${thread} is not on ${platform}`);
    return ref;
  }
  const channel = required(deps, to, `${cmd}: --to`);
  if (platform !== "telegram") return { channel, ...(thread ? { thread } : {}) };
  const { chat, topic } = telegramTarget(channel, thread);
  return { channel: chat, ...(topic !== undefined ? { thread: String(topic) } : {}) };
};

const platformOf = (deps: MessengerDeps, cmd: string, name: string | undefined): Platform => {
  const platform = required(deps, name, `${cmd}: <platform>`);
  if (platform === "slack" || platform === "telegram" || platform === "discord") return platform;
  throw new UsageError(`${cmd}: unknown platform "${platform}"\n${deps.usage}`);
};

/** `$(` is what is left when a shell command was quoted wrongly: the reader would get the command. */
const refuseLeftover = (cmd: string, text: string | undefined, literal: boolean | undefined): void => {
  if (literal !== true && text?.includes("$("))
    throw new UsageError(`${cmd}: --text holds $(, which looks like an unexpanded shell command; add --literal if it is meant`);
};

/** Sends one text and returns its id; `edit` and `quote` are message ids. */
const post = async (
  deps: MessengerDeps,
  cmd: string,
  platform: Platform,
  { channel, thread }: Target,
  text: string,
  { edit, quote }: { edit?: string | undefined; quote?: string | undefined } = {},
): Promise<string> => {
  const inThread = thread !== undefined ? { thread } : {};
  if (platform === "slack") {
    if (quote !== undefined) throw new UsageError(`${cmd}: Slack has no quotes; a reply goes into the thread`);
    return await slackOf(deps, cmd).send(channel, text, { ...inThread, ...(edit !== undefined ? { edit } : {}) });
  }
  if (platform === "discord")
    return await discordOf(deps, cmd).send(channel, text, {
      ...inThread,
      ...(edit !== undefined ? { edit } : {}),
      ...(quote !== undefined ? { quote } : {}),
    });
  const id = await telegramOf(deps, cmd).send(channel, text, {
    ...(thread !== undefined ? { topic: Number(thread) } : {}),
    ...(edit !== undefined ? { edit: numeric(`${cmd}: --edit`, edit) } : {}),
    ...(quote !== undefined ? { quote: numeric(`${cmd}: --quote`, quote) } : {}),
  });
  return String(id);
};

/** `send <platform> --to TARGET --text T [--thread REF] [--edit ID] [--file PATH] [--literal]` */
export const sendCommand = async (deps: MessengerDeps, args: readonly string[]): Promise<number> => {
  const platform = platformOf(deps, "send", args[0]);
  const { values } = parseCommand({
    args: args.slice(1),
    options: {
      to: { type: "string" },
      text: { type: "string" },
      thread: { type: "string" },
      edit: { type: "string" },
      file: { type: "string" },
      literal: { type: "boolean" },
    },
    allowPositionals: true,
  });
  const target = targetOf(deps, "send", platform, values.to, values.thread);
  const { edit, file } = values;
  refuseLeftover("send", values.text, values.literal);
  if (file !== undefined) {
    if (platform !== "slack") throw new UsageError("send: --file works on slack only");
    if (edit !== undefined) throw new UsageError("send: --file cannot be combined with --edit");
    const slack = slackOf(deps, "send");
    const bytes = new Uint8Array(await readFile(file));
    if (bytes.length === 0) throw new UsageError(`send: ${file} is empty`);
    const options = {
      ...(target.thread !== undefined ? { thread: target.thread } : {}),
      ...(values.text ? { text: required(deps, values.text, "send: --text") } : {}),
    };
    deps.print(`SENT ${await slack.upload(target.channel, { name: basename(file), bytes }, options)}`);
    return 0;
  }
  const text = required(deps, values.text, "send: --text");
  deps.print(`SENT ${await post(deps, "send", platform, target, text, { edit })}`);
  return 0;
};

/** `reply --thread REF --text T [--quote ID] [--literal]`: an answer to where the ref points, on any platform. */
export const replyCommand = async (deps: MessengerDeps, args: readonly string[]): Promise<number> => {
  const { values } = parseCommand({
    args,
    options: {
      thread: { type: "string" },
      text: { type: "string" },
      quote: { type: "string" },
      literal: { type: "boolean" },
    },
    allowPositionals: true,
  });
  const ref = parseThreadRef(required(deps, values.thread, "reply: --thread"));
  const text = required(deps, values.text, "reply: --text");
  refuseLeftover("reply", text, values.literal);
  deps.print(`SENT ${await post(deps, "reply", ref.platform, ref, text, { quote: values.quote })}`);
  return 0;
};

/**
 * Marks a thread as finished and names the mark. One try only: the text before it is out, and a hook that is
 * stopped at its time limit while a retry waits would count as failed and have the text sent again.
 */
const markDone = async (deps: MessengerDeps, { platform, channel, thread }: ThreadRef): Promise<string> => {
  if (thread === undefined) return "none";
  if (platform === "slack") {
    await slackOf(deps, "thread-done").check(channel, thread);
    return "check";
  }
  if (platform === "telegram") {
    await telegramOf(deps, "thread-done").setThreadOpen(channel, Number(thread), false, 1);
    return "closed";
  }
  await discordOf(deps, "thread-done").setThreadOpen(thread, false, 1);
  return "archived";
};

/** `thread-done --thread REF --text T [--literal]`: the last text, then the mark; only the text can fail the command. */
export const threadDoneCommand = async (deps: MessengerDeps, args: readonly string[]): Promise<number> => {
  const { values } = parseCommand({
    args,
    options: { thread: { type: "string" }, text: { type: "string" }, literal: { type: "boolean" } },
    allowPositionals: true,
  });
  const ref = parseThreadRef(required(deps, values.thread, "thread-done: --thread"));
  const text = required(deps, values.text, "thread-done: --text");
  refuseLeftover("thread-done", text, values.literal);
  deps.print(`SENT ${await post(deps, "thread-done", ref.platform, ref, text)}`);
  try {
    deps.print(`THREAD_DONE ${formatThreadRef(ref)} mark=${await markDone(deps, ref)}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    deps.print(`MARK_FAIL ${formatThreadRef(ref)} ${reason.replace(/\s+/g, " ")}`);
  }
  return 0;
};

/** `react <platform> --to TARGET --message ID [--thread REF] [--remove]`: the "seen" mark on a new message. */
export const reactCommand = async (deps: MessengerDeps, args: readonly string[]): Promise<number> => {
  const platform = platformOf(deps, "react", args[0]);
  const { values } = parseCommand({
    args: args.slice(1),
    options: {
      to: { type: "string" },
      message: { type: "string" },
      thread: { type: "string" },
      remove: { type: "boolean" },
    },
    allowPositionals: true,
  });
  const { channel, thread } = targetOf(deps, "react", platform, values.to, values.thread);
  const message = required(deps, values.message, "react: --message");
  const act = values.remove === true ? "unreact" : "react";
  if (platform === "slack") await slackOf(deps, "react")[act](channel, message);
  else if (platform === "telegram") await telegramOf(deps, "react")[act](channel, numeric("react: --message", message));
  else await discordOf(deps, "react")[act](thread ?? channel, message);
  deps.print(`${values.remove === true ? "UNREACTED" : "REACTED"} ${message}`);
  return 0;
};

const THREAD_ACTIONS: readonly string[] = ["create", "rename", "close", "reopen"];

/** `thread <telegram|discord> <create|rename|close|reopen> --to TARGET [--thread REF] [--name N]` */
export const threadCommand = async (deps: MessengerDeps, args: readonly string[]): Promise<number> => {
  const platform = required(deps, args[0], "thread: <platform>");
  const action = required(deps, args[1], "thread: <action>");
  if (platform !== "telegram" && platform !== "discord")
    throw new UsageError(`thread: only telegram and discord, not "${platform}" (on Slack a reply opens the thread)`);
  if (!THREAD_ACTIONS.includes(action)) throw new UsageError(`thread: unknown action "${action}"\n${deps.usage}`);
  const { values } = parseCommand({
    args: args.slice(2),
    options: { to: { type: "string" }, thread: { type: "string" }, name: { type: "string" } },
    allowPositionals: true,
  });
  const name = action === "create" || action === "rename" ? required(deps, values.name, "thread: --name") : "";
  if (action === "create") {
    const channel = required(deps, values.to, "thread: --to");
    const thread =
      platform === "telegram"
        ? String(await telegramOf(deps, "thread").createThread(channel, name))
        : await discordOf(deps, "thread").createThread(channel, name);
    deps.print(`THREAD create ${formatThreadRef({ platform, channel, thread })}`);
    return 0;
  }
  const ref = required(deps, values.thread, "thread: --thread");
  const { channel, thread } = targetOf(deps, "thread", platform, values.to, ref);
  if (thread === undefined) throw new UsageError(`thread: --thread names no thread, got "${ref}"`);
  if (platform === "telegram") {
    const telegram = telegramOf(deps, "thread");
    if (action === "rename") await telegram.renameThread(channel, Number(thread), name);
    else await telegram.setThreadOpen(channel, Number(thread), action === "reopen");
  } else {
    const discord = discordOf(deps, "thread");
    if (action === "rename") await discord.renameThread(thread, name);
    else await discord.setThreadOpen(thread, action === "reopen");
  }
  deps.print(`THREAD ${action} ${ref}`);
  return 0;
};

const fetchFile = async (deps: MessengerDeps, cmd: string, fileId: string, kind: "voice" | "files"): Promise<string> => {
  const { name, bytes } = await telegramOf(deps, cmd).file(fileId);
  const folder = join(deps.stateDir, kind);
  await mkdir(folder, { recursive: true });
  const path = join(folder, name);
  await writeFile(path, bytes, { mode: 0o600 });
  return path;
};

/** `fetch --telegram FILE_ID`: saves a file of an `INBOUND` line and prints where. */
export const fetchCommand = async (deps: MessengerDeps, args: readonly string[]): Promise<number> => {
  const { values } = parseCommand({ args, options: { telegram: { type: "string" } } });
  const id = required(deps, values.telegram, "fetch: --telegram");
  deps.print(`FETCHED ${await fetchFile(deps, "fetch", id, "files")}`);
  return 0;
};

/** `transcribe <file> | --telegram FILE_ID`: the hook's stdout is the text; no text is an error. */
export const transcribeCommand = async (
  deps: MessengerDeps,
  args: readonly string[],
  hook: readonly string[] | undefined,
): Promise<number> => {
  const { values, positionals } = parseCommand({
    args,
    options: { telegram: { type: "string" } },
    allowPositionals: true,
  });
  if (hook === undefined) throw new UsageError("transcribe: hooks.transcribe is not configured");
  const file =
    values.telegram !== undefined
      ? await fetchFile(deps, "transcribe", required(deps, values.telegram, "transcribe: --telegram"), "voice")
      : required(deps, positionals[0], "transcribe: <file>");
  const result = await deps.run(fill(hook, { file }));
  if (result.code !== 0) throw new Error(`transcribe failed: ${result.err.trim() || `exit ${result.code}`}`);
  if (result.out.trim() === "") throw new Error(`transcribe failed: the hook printed no text for ${file}`);
  deps.print(result.out.replace(/\n$/, ""));
  return 0;
};
