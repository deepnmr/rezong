// The messenger commands of the CLI (`send`, `react`, `thread`, `transcribe`). HTTP, clock, runner, environment and
// output come in as arguments, so the whole path from argv to request is tested without a process.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { parseCommand } from "../args.ts";
import { fill } from "../config.ts";
import type { Clock, Http, Runner } from "../types.ts";
import { UsageError } from "../usage.ts";
import { Discord, DISCORD_API } from "./discord.ts";
import { Slack, SLACK_API } from "./slack.ts";
import { Telegram, TELEGRAM_API, telegramTarget } from "./telegram.ts";

export type MessengerDeps = {
  http: Http;
  clock: Clock;
  run: Runner;
  /** Reads a `REZONG_*` variable by its name without the prefix. */
  env: (name: string) => string | undefined;
  print: (line: string) => void;
  /** The usage line of the running command, for error messages. */
  usage: string;
  /** Fetched voice files are kept in `<stateDir>/voice`. */
  stateDir: string;
};

const required = (deps: MessengerDeps, value: string | undefined, what: string): string => {
  if (value === undefined || value === "") throw new UsageError(`${what} is required\n${deps.usage}`);
  return value;
};

const numeric = (what: string, raw: string): number => {
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new UsageError(`${what} must be numeric, got "${raw}"`);
  return value;
};

const tokenOf = (deps: MessengerDeps, cmd: string, name: string): string => {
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

const slackOf = (deps: MessengerDeps, cmd: string): Slack =>
  new Slack(
    deps.http,
    deps.clock,
    tokenOf(deps, cmd, "SLACK_TOKEN"),
    deps.env("SLACK_COOKIE"),
    apiOf(deps, "SLACK", SLACK_API),
  );
const telegramOf = (deps: MessengerDeps, cmd: string): Telegram =>
  new Telegram(deps.http, deps.clock, tokenOf(deps, cmd, "TELEGRAM_TOKEN"), apiOf(deps, "TELEGRAM", TELEGRAM_API));
const discordOf = (deps: MessengerDeps, cmd: string): Discord =>
  new Discord(deps.http, deps.clock, tokenOf(deps, cmd, "DISCORD_TOKEN"), apiOf(deps, "DISCORD", DISCORD_API));

/** `send <platform> --to TARGET --text T [--thread REF] [--edit ID] [--file PATH] [--literal]` */
export const sendCommand = async (deps: MessengerDeps, args: readonly string[]): Promise<number> => {
  const platform = required(deps, args[0], "send: <platform>");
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
  const to = required(deps, values.to, "send: --to");
  const { edit, file } = values;
  // A hook fills in an empty thread for a lane that has none.
  const thread = values.thread || undefined;
  // `$(` is what is left when a shell command was quoted wrongly: the reader would get the command.
  if (values.literal !== true && values.text?.includes("$("))
    throw new UsageError("send: --text holds $(, which looks like an unexpanded shell command; add --literal if it is meant");
  if (file !== undefined) {
    if (platform !== "slack") throw new UsageError("send: --file works on slack only");
    if (edit !== undefined) throw new UsageError("send: --file cannot be combined with --edit");
    const slack = slackOf(deps, "send");
    const bytes = new Uint8Array(await readFile(file));
    if (bytes.length === 0) throw new UsageError(`send: ${file} is empty`);
    const options = {
      ...(thread !== undefined ? { thread } : {}),
      ...(values.text ? { text: values.text } : {}),
    };
    deps.print(`SENT ${await slack.upload(to, { name: basename(file), bytes }, options)}`);
    return 0;
  }
  const text = required(deps, values.text, "send: --text");
  let id: string | number;
  if (platform === "slack") {
    id = await slackOf(deps, "send").send(to, text, {
      ...(thread !== undefined ? { thread } : {}),
      ...(edit !== undefined ? { edit } : {}),
    });
  } else if (platform === "telegram") {
    const { chat, topic } = telegramTarget(to, thread);
    id = await telegramOf(deps, "send").send(chat, text, {
      ...(topic !== undefined ? { topic } : {}),
      ...(edit !== undefined ? { edit: numeric("send: --edit", edit) } : {}),
    });
  } else if (platform === "discord") {
    id = await discordOf(deps, "send").send(to, text, {
      ...(thread !== undefined ? { thread } : {}),
      ...(edit !== undefined ? { edit } : {}),
    });
  } else {
    throw new UsageError(`send: unknown platform "${platform}"\n${deps.usage}`);
  }
  deps.print(`SENT ${id}`);
  return 0;
};

/** `react <platform> --to TARGET --message ID [--thread REF] [--remove]`: the "seen" mark on a new message. */
export const reactCommand = async (deps: MessengerDeps, args: readonly string[]): Promise<number> => {
  const platform = required(deps, args[0], "react: <platform>");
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
  const to = required(deps, values.to, "react: --to");
  const message = required(deps, values.message, "react: --message");
  const act = values.remove === true ? "unreact" : "react";
  if (platform === "slack") await slackOf(deps, "react")[act](to, message);
  else if (platform === "telegram") await telegramOf(deps, "react")[act](to, numeric("react: --message", message));
  else if (platform === "discord") await discordOf(deps, "react")[act](values.thread || to, message);
  else throw new UsageError(`react: unknown platform "${platform}"\n${deps.usage}`);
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
  const to = required(deps, values.to, "thread: --to");
  const name = action === "create" || action === "rename" ? required(deps, values.name, "thread: --name") : "";
  let id = action === "create" ? "" : required(deps, values.thread, "thread: --thread");
  if (platform === "telegram") {
    const telegram = telegramOf(deps, "thread");
    if (action === "create") id = String(await telegram.createThread(to, name));
    else {
      const { chat, topic } = telegramTarget(to, id);
      if (topic === undefined) throw new UsageError(`thread: --thread names no topic, got "${id}"`);
      if (action === "rename") await telegram.renameThread(chat, topic, name);
      else await telegram.setThreadOpen(chat, topic, action === "reopen");
    }
  } else {
    const discord = discordOf(deps, "thread");
    if (action === "create") id = await discord.createThread(to, name);
    else if (action === "rename") await discord.renameThread(id, name);
    else await discord.setThreadOpen(id, action === "reopen");
  }
  deps.print(`THREAD ${action} ${id}`);
  return 0;
};

const fetchVoice = async (deps: MessengerDeps, fileId: string): Promise<string> => {
  const { name, bytes } = await telegramOf(deps, "transcribe").file(fileId);
  const folder = join(deps.stateDir, "voice");
  await mkdir(folder, { recursive: true });
  const path = join(folder, name);
  await writeFile(path, bytes, { mode: 0o600 });
  return path;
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
      ? await fetchVoice(deps, required(deps, values.telegram, "transcribe: --telegram"))
      : required(deps, positionals[0], "transcribe: <file>");
  const result = await deps.run(fill(hook, { file }));
  if (result.code !== 0) throw new Error(`transcribe failed: ${result.err.trim() || `exit ${result.code}`}`);
  if (result.out.trim() === "") throw new Error(`transcribe failed: the hook printed no text for ${file}`);
  deps.print(result.out.replace(/\n$/, ""));
  return 0;
};
