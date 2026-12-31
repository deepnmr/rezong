import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";

import type { Clock, Http } from "../types.ts";
import { download, MessengerError, request } from "./http.ts";
import { oneLine } from "./lines.ts";
import { formatThreadRef } from "./thread-ref.ts";

type TgMessage = {
  message_id: number;
  from?: { id: number };
  chat: { id: number };
  message_thread_id?: number;
  text?: string;
  caption?: string;
  forward_origin?: { type: string; sender_user?: { id: number }; sender_chat?: { id: number }; chat?: { id: number } };
  is_topic_message?: boolean;
  reply_to_message?: TgMessage;
  /** Set instead of `reply_to_message` when the original is in another chat or topic. */
  external_reply?: object;
  /** The part of the original the sender marked. */
  quote?: { text: string };
  voice?: { file_id: string };
  audio?: { file_id: string };
  video_note?: { file_id: string };
  location?: object;
  /** One picture in several sizes, the largest last. */
  photo?: { file_id: string }[];
  document?: { file_id: string };
  video?: { file_id: string };
  animation?: { file_id: string };
};

type TgUpdate = { update_id: number; message?: TgMessage; edited_message?: TgMessage };

export const TELEGRAM_API = "https://api.telegram.org";

/** What clients call the General topic of a group. The Bot API gives its messages no topic, and one sent without a topic lands there. */
const GENERAL_TOPIC = 1;

/** Telegram Bot API client: `sendMessage` / `editMessageText` over an injected Http. */
export class Telegram {
  constructor(
    private readonly http: Http,
    private readonly clock: Clock,
    private readonly token: string,
    private readonly api = TELEGRAM_API,
  ) {}

  /** Sends (or, with `options.edit`, edits) a message, as an answer to message `options.quote`; returns its `message_id`. */
  async send(
    chatId: string,
    text: string,
    options: { topic?: number; edit?: number; quote?: number } = {},
  ): Promise<number> {
    const { topic, edit, quote } = options;
    const method = edit === undefined ? "sendMessage" : "editMessageText";
    const payload =
      edit === undefined
        ? {
            chat_id: chatId,
            text,
            ...(topic !== undefined && topic !== GENERAL_TOPIC ? { message_thread_id: topic } : {}),
            ...(quote !== undefined ? { reply_parameters: { message_id: quote, allow_sending_without_reply: true } } : {}),
          }
        : { chat_id: chatId, message_id: edit, text };
    const result = await this.call<{ message_id?: number }>(method, payload);
    if (typeof result.message_id !== "number") throw new MessengerError(`telegram ${method}: no message id`);
    return result.message_id;
  }

  /** Puts the eyes reaction on a message. */
  async react(chatId: string, messageId: number): Promise<void> {
    await this.setReaction(chatId, messageId, [{ type: "emoji", emoji: "\u{1F440}" }]);
  }

  /** Takes the eyes off again. */
  async unreact(chatId: string, messageId: number): Promise<void> {
    await this.setReaction(chatId, messageId, []);
  }

  private async setReaction(chatId: string, messageId: number, reaction: object[]): Promise<void> {
    await this.call("setMessageReaction", { chat_id: chatId, message_id: messageId, reaction });
  }

  /** Shows "typing" for about 5 s; use `whileTyping` to keep it up. One try only. */
  async typing(chatId: string, topic?: number): Promise<void> {
    const thread = topic === undefined ? {} : { message_thread_id: topic };
    await this.call("sendChatAction", { chat_id: chatId, action: "typing", ...thread }, 1);
  }

  /** Opens a forum topic and returns the id that `send` takes as `topic`. */
  async createThread(chatId: string, name: string): Promise<number> {
    const topic = await this.call<{ message_thread_id?: number }>("createForumTopic", { chat_id: chatId, name });
    if (typeof topic.message_thread_id !== "number") throw new MessengerError("telegram createForumTopic: no topic id");
    return topic.message_thread_id;
  }

  async renameThread(chatId: string, topic: number, name: string): Promise<void> {
    await this.call("editForumTopic", { chat_id: chatId, message_thread_id: topic, name });
  }

  async setThreadOpen(chatId: string, topic: number, open: boolean, attempts?: number): Promise<void> {
    const method = open ? "reopenForumTopic" : "closeForumTopic";
    await this.call(method, { chat_id: chatId, message_thread_id: topic }, attempts);
  }

  /** Fetches a file by the `file_id` of a message. Bots get files up to 20 MB. */
  async file(fileId: string): Promise<{ name: string; bytes: Uint8Array }> {
    const file = await this.call<{ file_unique_id?: string; file_path?: string }>("getFile", { file_id: fileId });
    if (file.file_path === undefined) throw new MessengerError("telegram getFile: no file path");
    const id = (file.file_unique_id ?? "file").replace(/[^A-Za-z0-9_-]/g, "_");
    const ending = /\.[A-Za-z0-9]+$/.exec(file.file_path)?.[0] ?? "";
    const bytes = await download(
      this.http,
      this.clock,
      `${this.api}/file/bot${this.token}/${file.file_path}`,
    );
    return { name: `${id}${ending}`, bytes };
  }

  private async call<Result>(method: string, payload: object, attempts?: number): Promise<Result> {
    const url = `${this.api}/bot${this.token}/${method}`;
    const headers = { "content-type": "application/json" };
    const init = { method: "POST", headers, body: JSON.stringify(payload) } as const;
    const body = await request(this.http, this.clock, url, init, attempts);
    const json = JSON.parse(body) as { ok?: boolean; description?: string; result?: Result };
    if (json.ok !== true || json.result === undefined)
      throw new MessengerError(`telegram ${method}: ${json.description ?? "unknown error"}`);
    return json.result;
  }
}

/**
 * Where a message goes, from `--to` and a thread ref without its platform: `<chat>:<topic>` or `<chat>`.
 * A bare `<topic>` is taken too; group chats are negative and a private chat is named by `--to`, so the
 * two bare forms stay apart. The chat in the ref wins over `--to`. No ref or an empty one is no topic.
 */
export const telegramTarget = (to: string, ref: string | undefined): { chat: string; topic?: number } => {
  if (!ref || ref === to || /^-\d+$/.test(ref)) return { chat: ref || to };
  const parts = /^(?:(-?\d+):)?([1-9]\d*)$/.exec(ref);
  if (!parts) throw new MessengerError(`telegram: --thread takes <topic>, <chat> or <chat>:<topic>, got "${ref}"`);
  return { chat: parts[1] ?? to, topic: Number(parts[2]) };
};

/** Who may speak to the bot, and where: a place is a chat, a topic of it, or that topic number in any chat. None is anywhere. */
export type TgGate = { owners: readonly number[]; places: readonly { chat?: number; topic?: number }[] };

const readOffset = async (offsetFile: string): Promise<number | undefined> => {
  const file = Bun.file(offsetFile);
  if (!(await file.exists())) return undefined;
  const parsed = Number((await file.text()).trim());
  return Number.isFinite(parsed) ? parsed : undefined;
};

/** Write-and-fsync so a crash after processing never replays more than the last batch. */
const writeOffset = (offsetFile: string, offset: number): void => {
  const fd = openSync(offsetFile, "w");
  try {
    writeSync(fd, String(offset));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

/** The forum topic of a message. Plain replies carry a `message_thread_id` too, and that one names no topic. */
const topicOf = (message: TgMessage): number | undefined =>
  message.is_topic_message === true ? message.message_thread_id : undefined;

const refOf = (message: TgMessage): string => {
  const topic = topicOf(message);
  return formatThreadRef({
    platform: "telegram",
    channel: String(message.chat.id),
    ...(topic !== undefined ? { thread: String(topic) } : {}),
  });
};

const gateReason = ({ owners, places }: TgGate, message: TgMessage): string | undefined => {
  if (message.from === undefined || !owners.includes(message.from.id)) return `from ${message.from?.id ?? "unknown"} is not owner`;
  const isGroup = message.chat.id < 0;
  const topicHere = topicOf(message) ?? (isGroup ? GENERAL_TOPIC : undefined);
  const inside = places.some(
    ({ chat, topic }) => (chat === undefined || chat === message.chat.id) && (topic === undefined || topic === topicHere),
  );
  return places.length === 0 || inside ? undefined : `${refOf(message)} is not one of the channels`;
};

const textOf = (message: TgMessage): string => message.text ?? message.caption ?? "<media>";

/** Where a forwarded text came from, by id only: names are chosen by strangers. */
const forwardOf = (message: TgMessage): string => {
  const origin = message.forward_origin;
  if (origin === undefined) return "";
  const id = origin.sender_user?.id ?? origin.sender_chat?.id ?? origin.chat?.id;
  return ` forward=${origin.type}${id === undefined ? "" : `:${id}`}`;
};

/** The file id `transcribe --telegram` takes. */
const voiceOf = (message: TgMessage): string => {
  const id = (message.voice ?? message.audio ?? message.video_note)?.file_id;
  return id === undefined ? "" : ` voice=${id}`;
};

/** The file id `fetch --telegram` takes. */
const fileOf = (message: TgMessage): string => {
  const id = (message.photo?.at(-1) ?? message.video ?? message.animation ?? message.document)?.file_id;
  return id === undefined ? "" : ` file=${id}`;
};

type Reply = { target: string; marks: string; text: string };

const replyOf = (message: TgMessage): Reply | undefined => {
  const original = message.reply_to_message;
  const quote = message.quote?.text;
  const quoted = quote === undefined ? "" : " quote=1";
  if (original !== undefined) {
    // Telegram marks every message of a forum topic as a reply to the topic's opening message.
    if (message.is_topic_message === true && original.message_id === message.message_thread_id) return undefined;
    return {
      target: String(original.message_id),
      marks: ` from=${original.from?.id ?? "unknown"}${quoted}${voiceOf(original)}${fileOf(original)}`,
      text: quote ?? textOf(original),
    };
  }
  if (message.external_reply === undefined) return undefined;
  return { target: "external", marks: ` from=unknown${quoted}`, text: quote ?? "<unavailable>" };
};

/** The lines for one message of the owner: the original it replies to, if any, then the message. */
const inboundLines = (message: TgMessage, edited: boolean): string[] => {
  const mid = `telegram mid=${message.message_id}`;
  const reply = replyOf(message);
  const target = reply === undefined ? "" : ` reply=${reply.target}`;
  const marks = `${edited ? " edited=1" : ""}${forwardOf(message)}${target}${voiceOf(message)}${fileOf(message)}`;
  const line = `INBOUND ${mid} thread=${refOf(message)}${marks} | ${oneLine(textOf(message))}`;
  if (reply === undefined) return [line];
  return [`INBOUND_REPLY ${mid}${target}${reply.marks} | ${oneLine(reply.text)}`, line];
};

/**
 * Long-polls `getUpdates` (timeout 50 s), printing `INBOUND` (after `INBOUND_REPLY` when it is a
 * reply) for gated-in messages and `INBOUND_SKIP <reason>` for the rest. The offset is persisted to
 * `offsetFile` only after a batch is processed, so delivery is at-least-once. Poll errors print
 * `INBOUND_ERROR` and the loop sleeps 5 s and continues (with `once` it returns).
 */
export const inboundLoop = async (
  http: Http,
  clock: Clock,
  token: string,
  gate: TgGate,
  offsetFile: string,
  print: (line: string) => void,
  options: { once?: boolean; api?: string },
): Promise<void> => {
  let offset = await readOffset(offsetFile);
  while (true) {
    let updates: TgUpdate[];
    try {
      const offsetParam = offset === undefined ? "" : `&offset=${offset}`;
      const body = await request(http, clock, `${options.api ?? TELEGRAM_API}/bot${token}/getUpdates?timeout=50${offsetParam}`, {
        method: "GET",
      });
      const json = JSON.parse(body) as { ok?: boolean; description?: string; result?: TgUpdate[] };
      if (json.ok !== true || !Array.isArray(json.result))
        throw new MessengerError(`telegram getUpdates: ${json.description ?? "unknown error"}`);
      updates = json.result;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      print(`INBOUND_ERROR ${reason.replace(/\s+/g, " ")}`);
      if (options.once) return;
      await clock.sleep(5000);
      continue;
    }
    for (const update of updates) {
      const message = update.message ?? update.edited_message;
      if (!message) {
        print(`INBOUND_SKIP update ${update.update_id} has no message`);
        continue;
      }
      const isLiveLocationUpdate = update.message === undefined && message.location !== undefined;
      if (isLiveLocationUpdate) continue;
      const reason = gateReason(gate, message);
      if (reason !== undefined) {
        print(`INBOUND_SKIP ${reason}`);
        continue;
      }
      for (const line of inboundLines(message, update.message === undefined)) print(line);
    }
    const last = updates[updates.length - 1];
    if (last) {
      offset = last.update_id + 1;
      writeOffset(offsetFile, offset);
    }
    if (options.once) return;
  }
};
