import type { Clock, Http } from "../types.ts";
import { MessengerError, request } from "./http.ts";

export const SLACK_API = "https://slack.com/api";

/** Slack Web API client: `chat.postMessage` / `chat.update` over an injected Http. */
export class Slack {
  constructor(
    private readonly http: Http,
    private readonly clock: Clock,
    private readonly token: string,
    private readonly cookie?: string,
    private readonly api = SLACK_API,
  ) {}

  /** Posts (or, with `options.edit`, updates) a message and returns its `ts`. */
  async send(channel: string, text: string, options?: { thread?: string; edit?: string }): Promise<string> {
    const edit = options?.edit;
    const method = edit === undefined ? "chat.postMessage" : "chat.update";
    const payload =
      edit === undefined
        ? { channel, text, ...(options?.thread !== undefined ? { thread_ts: options.thread } : {}) }
        : { channel, ts: edit, text };
    const json = await this.call<{ ts?: string }>(method, payload);
    return String(json.ts);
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
    return slot.file_id;
  }

  /** One Web API method; `fine` names an API error that means the wish is already fulfilled. */
  private async call<Answer>(
    method: string,
    payload: object | URLSearchParams,
    fine?: string,
    attempts?: number,
  ): Promise<Answer> {
    const form = payload instanceof URLSearchParams;
    const init = {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "content-type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8",
        ...(this.cookie !== undefined ? { Cookie: `d=${this.cookie}` } : {}),
      },
      body: form ? payload.toString() : JSON.stringify(payload),
    } as const;
    const body = await request(this.http, this.clock, `${this.api}/${method}`, init, attempts);
    const json = JSON.parse(body) as { ok?: boolean; error?: string } & Answer;
    if (json.ok !== true && (fine === undefined || json.error !== fine))
      throw new MessengerError(`slack ${method}: ${json.error ?? "unknown error"}`);
    return json;
  }
}
