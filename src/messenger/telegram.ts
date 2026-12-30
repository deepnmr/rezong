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

/**
 * Long-polls `getUpdates` (timeout 50 s), printing `INBOUND` for gated-in messages and
 * `INBOUND_SKIP <reason>` for the rest. The offset is persisted to `offsetFile` only after a
 * batch is processed, so delivery is at-least-once. Poll errors print `INBOUND_ERROR` and the
 * loop sleeps 5 s and continues (with `once` it returns).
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
      print(`INBOUND_ERROR ${error instanceof Error ? error.message : String(error)}`);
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
      const edited = update.message === undefined;
      const thread =
        message.message_thread_id === undefined
          ? String(message.chat.id)
          : `${message.chat.id}:${message.message_thread_id}`;
      const text = message.text ?? message.caption ?? "<media>";
      print(`INBOUND telegram mid=${message.message_id} thread=${thread}${edited ? " edited=1" : ""} | ${text}`);
    }
    const last = updates[updates.length - 1];
    if (last) {
      offset = last.update_id + 1;
      writeOffset(offsetFile, offset);
    }
    if (options.once) return;
  }
};
