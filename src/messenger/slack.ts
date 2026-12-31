import type { Clock, Http } from "../types.ts";
import { MessengerError, request } from "./http.ts";
import { later } from "./ledger.ts";

export const SLACK_API = "https://slack.com/api";

/** A read that hangs would leave `inbound` deaf without a word. */
const READ_TIMEOUT_MS = 30_000;

export type SlackMessage = {
  ts: string;
  user?: string;
  text?: string;
  /** The `ts` of the message that opened the thread; on that message itself too, once it has replies. */
  thread_ts?: string;
  subtype?: string;
  bot_id?: string;
};

type Page = { messages?: SlackMessage[]; response_metadata?: { next_cursor?: string } };

/** Told after each new message: the channel's id, the thread it is in or opens, and its `ts`. */
export type OnPost = (channel: string, thread: string, ts: string) => void;

/** Slack Web API client: `chat.postMessage` / `chat.update` over an injected Http. */
export class Slack {
  constructor(
    private readonly http: Http,
    private readonly clock: Clock,
    private readonly token: string,
    private readonly cookie?: string,
    private readonly api = SLACK_API,
    private readonly onPost: OnPost = () => {},
  ) {}

  /** Posts (or, with `options.edit`, updates) a message and returns its `ts`. */
  async send(channel: string, text: string, options?: { thread?: string; edit?: string }): Promise<string> {
    const edit = options?.edit;
    const method = edit === undefined ? "chat.postMessage" : "chat.update";
    const payload =
      edit === undefined
        ? { channel, text, ...(options?.thread !== undefined ? { thread_ts: options.thread } : {}) }
        : { channel, ts: edit, text };
    const json = await this.call<{ ts?: string; channel?: string }>(method, payload);
    const ts = String(json.ts);
    // `channel` may be a name; the answer has the id.
    if (edit === undefined) this.onPost(json.channel ?? channel, options?.thread ?? ts, ts);
    return ts;
  }

  /** Puts the eyes reaction on a message; one that is there already is fine. */
  async react(channel: string, ts: string): Promise<void> {
    await this.call("reactions.add", { channel, timestamp: ts, name: "eyes" }, "already_reacted");
  }

  /** Puts the check on the message that opened a finished thread. One try only. */
  async check(channel: string, ts: string): Promise<void> {
    await this.call("reactions.add", { channel, timestamp: ts, name: "white_check_mark" }, "already_reacted", 1);
  }

  /** Takes the eyes off again; a message without them is fine. */
  async unreact(channel: string, ts: string): Promise<void> {
    await this.call("reactions.remove", { channel, timestamp: ts, name: "eyes" }, "no_reaction");
  }

  /** Uploads a file, posts it to a channel id (not a name) or thread, and returns the file id. */
  async upload(
    channel: string,
    file: { name: string; bytes: Uint8Array<ArrayBuffer> },
    options?: { thread?: string; text?: string },
  ): Promise<string> {
    // This method takes a form, not JSON.
    const form = new URLSearchParams({ filename: file.name, length: String(file.bytes.length) });
    const slot = await this.call<{ upload_url?: string; file_id?: string }>("files.getUploadURLExternal", form);
    if (slot.upload_url === undefined || slot.file_id === undefined)
      throw new MessengerError("slack files.getUploadURLExternal: no upload address");
    // The address is the permission, so the token stays out of this request.
    await request(this.http, this.clock, slot.upload_url, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: file.bytes,
    });
    await this.call("files.completeUploadExternal", {
      files: [{ id: slot.file_id, title: file.name }],
      channel_id: channel,
      ...(options?.thread !== undefined ? { thread_ts: options.thread } : {}),
      ...(options?.text !== undefined ? { initial_comment: options.text } : {}),
    });
    // The answer does not say which message shows the file, only that it is there by now.
    if (options?.thread !== undefined) this.onPost(channel, options.thread, (this.clock.now() / 1000).toFixed(6));
    return slot.file_id;
  }

  /** The user id the token acts as. */
  async whoami(): Promise<string> {
    const { user_id: id } = await this.call<{ user_id?: string }>("auth.test", new URLSearchParams());
    if (id === undefined) throw new MessengerError("slack auth.test: no user id");
    return id;
  }

  /** The `ts` of the newest message of a channel. */
  async latest(channel: string): Promise<string | undefined> {
    const page = await this.call<Page>("conversations.history", new URLSearchParams({ channel, limit: "1" }));
    return page.messages?.[0]?.ts;
  }

  /** The messages of a channel after that `ts`; replies in threads are not among them. */
  async history(channel: string, after: string): Promise<SlackMessage[]> {
    return await this.pages("conversations.history", { channel, oldest: after });
  }

  /** The replies in a thread after that `ts`. */
  async replies(channel: string, thread: string, after: string): Promise<SlackMessage[]> {
    const found = await this.pages("conversations.replies", { channel, ts: thread, oldest: after });
    // The opening message comes along every time.
    return found.filter(({ ts }) => ts !== thread && later(ts, after));
  }

  private async pages(method: string, query: Record<string, string>): Promise<SlackMessage[]> {
    const all: SlackMessage[] = [];
    for (let cursor = ""; ; ) {
      const form = new URLSearchParams({ ...query, limit: "200", ...(cursor !== "" ? { cursor } : {}) });
      const page = await this.call<Page>(method, form);
      all.push(...(page.messages ?? []));
      cursor = page.response_metadata?.next_cursor ?? "";
      if (cursor === "") return all;
    }
  }

  /** One Web API method; `fine` names an API error that means the wish is already fulfilled. */
  private async call<Answer>(
    method: string,
    payload: object | URLSearchParams,
    fine?: string,
    attempts?: number,
  ): Promise<Answer> {
    const form = payload instanceof URLSearchParams;
    const init: Parameters<Http>[1] = {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "content-type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8",
        ...(this.cookie !== undefined ? { Cookie: `d=${this.cookie}` } : {}),
      },
      body: form ? payload.toString() : JSON.stringify(payload),
      // Only what reads or asks takes a form, so stopping it leaves nothing half done.
      ...(form ? { timeoutMs: READ_TIMEOUT_MS } : {}),
    };
    const body = await request(this.http, this.clock, `${this.api}/${method}`, init, attempts);
    const json = JSON.parse(body) as { ok?: boolean; error?: string } & Answer;
    if (json.ok !== true && (fine === undefined || json.error !== fine))
      throw new MessengerError(`slack ${method}: ${json.error ?? "unknown error"}`);
    return json;
  }
}
