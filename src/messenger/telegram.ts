import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";

import type { Clock, Http } from "../types.ts";
import { MessengerError, request } from "./http.ts";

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
};

type TgUpdate = { update_id: number; message?: TgMessage; edited_message?: TgMessage };

/** Telegram Bot API client: `sendMessage` / `editMessageText` over an injected Http. */
export class Telegram {
  constructor(
    private readonly http: Http,
    private readonly clock: Clock,
    private readonly token: string,
  ) {}

  /** Sends (or, with `options.edit`, edits) a message and returns its `message_id`. */
  async send(chatId: string, text: string, options?: { topic?: number; edit?: number }): Promise<number> {
    const edit = options?.edit;
    const method = edit === undefined ? "sendMessage" : "editMessageText";
    const payload =
      edit === undefined
        ? { chat_id: chatId, text, ...(options?.topic !== undefined ? { message_thread_id: options.topic } : {}) }
        : { chat_id: chatId, message_id: edit, text };
    const body = await request(this.http, this.clock, `https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const json = JSON.parse(body) as { ok?: boolean; description?: string; result?: { message_id?: number } };
    if (json.ok !== true || typeof json.result?.message_id !== "number")
      throw new MessengerError(`telegram ${method}: ${json.description ?? "unknown error"}`);
    return json.result.message_id;
  }
}

/**
 * Where a message goes, from `--to` and a thread ref as `inbound` prints it: `<chat>:<topic>` or `<chat>`.
 * A bare `<topic>` is taken too; group chats are negative and a private chat is named by `--to`, so the
 * two bare forms stay apart. The chat in the ref wins over `--to`. No ref or an empty one is no topic.
 */
export const telegramTarget = (to: string, ref: string | undefined): { chat: string; topic?: number } => {
  if (!ref || ref === to || /^-\d+$/.test(ref)) return { chat: ref || to };
  const parts = /^(?:(-?\d+):)?([1-9]\d*)$/.exec(ref);
  if (!parts) throw new MessengerError(`telegram: --thread takes <topic>, <chat> or <chat>:<topic>, got "${ref}"`);
  return { chat: parts[1] ?? to, topic: Number(parts[2]) };
};

/** Who may speak to the bot: the owner, optionally pinned to one group chat and topic. */
export type TgGate = { ownerId: number; groupChatId?: number; topicId?: number };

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

const gateReason = (gate: TgGate, message: TgMessage): string | undefined => {
  if (message.from?.id !== gate.ownerId) return `from ${message.from?.id ?? "unknown"} is not owner`;
  if (gate.groupChatId !== undefined && message.chat.id !== gate.groupChatId)
    return `chat ${message.chat.id} is not group ${gate.groupChatId}`;
  if (gate.topicId !== undefined && message.message_thread_id !== gate.topicId)
    return `topic ${message.message_thread_id ?? "none"} is not ${gate.topicId}`;
  return undefined;
};

/** A text as a JSON string without any character that some reader takes for a line end. */
const oneLine = (text: string): string =>
  JSON.stringify(text).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const textOf = (message: TgMessage): string => message.text ?? message.caption ?? "<media>";

/** Where a forwarded text came from, by id only: names are chosen by strangers. */
const forwardOf = (message: TgMessage): string => {
  const origin = message.forward_origin;
  if (origin === undefined) return "";
  const id = origin.sender_user?.id ?? origin.sender_chat?.id ?? origin.chat?.id;
  return ` forward=${origin.type}${id === undefined ? "" : `:${id}`}`;
};

type Reply = { target: string; from: string; text: string; quoted: boolean };

const replyOf = (message: TgMessage): Reply | undefined => {
  const original = message.reply_to_message;
  const quote = message.quote?.text;
  if (original !== undefined) {
    // Telegram marks every message of a forum topic as a reply to the topic's opening message.
    if (message.is_topic_message === true && original.message_id === message.message_thread_id) return undefined;
    return {
      target: String(original.message_id),
      from: String(original.from?.id ?? "unknown"),
      text: quote ?? textOf(original),
      quoted: quote !== undefined,
    };
  }
  if (message.external_reply === undefined) return undefined;
  return { target: "external", from: "unknown", text: quote ?? "<unavailable>", quoted: quote !== undefined };
};

/** The lines for one message of the owner: the original it replies to, if any, then the message. */
const inboundLines = (message: TgMessage, edited: boolean): string[] => {
  const mid = `telegram mid=${message.message_id}`;
  const topic = message.message_thread_id === undefined ? "" : `:${message.message_thread_id}`;
  const reply = replyOf(message);
  const marks = `${edited ? " edited=1" : ""}${forwardOf(message)}${reply ? ` reply=${reply.target}` : ""}`;
  const line = `INBOUND ${mid} thread=${message.chat.id}${topic}${marks} | ${oneLine(textOf(message))}`;
  if (reply === undefined) return [line];
  const quoted = reply.quoted ? " quote=1" : "";
  return [`INBOUND_REPLY ${mid} reply=${reply.target} from=${reply.from}${quoted} | ${oneLine(reply.text)}`, line];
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
  options: { once?: boolean },
): Promise<void> => {
  let offset = await readOffset(offsetFile);
  while (true) {
    let updates: TgUpdate[];
    try {
      const offsetParam = offset === undefined ? "" : `&offset=${offset}`;
      const body = await request(http, clock, `https://api.telegram.org/bot${token}/getUpdates?timeout=50${offsetParam}`, {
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
