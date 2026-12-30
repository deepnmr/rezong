import type { Clock, Http } from "../types.ts";
import { MessengerError, request } from "./http.ts";

const API = "https://slack.com/api";

/** Slack Web API client: `chat.postMessage` / `chat.update` over an injected Http. */
export class Slack {
  constructor(
    private readonly http: Http,
    private readonly clock: Clock,
    private readonly token: string,
    private readonly cookie?: string,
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

  /** One Web API method; `fine` names an API error that means the wish is already fulfilled. */
  private async call<Answer>(method: string, payload: object, fine?: string): Promise<Answer> {
    const body = await request(this.http, this.clock, `${API}/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "content-type": "application/json; charset=utf-8",
        ...(this.cookie !== undefined ? { Cookie: `d=${this.cookie}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    const json = JSON.parse(body) as { ok?: boolean; error?: string } & Answer;
    if (json.ok !== true && (fine === undefined || json.error !== fine))
      throw new MessengerError(`slack ${method}: ${json.error ?? "unknown error"}`);
    return json;
  }
}
