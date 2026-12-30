import type { Clock, Http } from "../types.ts";
import { MessengerError, request } from "./http.ts";

const API = "https://discord.com/api/v10";

/** Discord Bot API client: create / edit channel messages over an injected Http. */
export class Discord {
  constructor(
    private readonly http: Http,
    private readonly clock: Clock,
    private readonly token: string,
  ) {}

  /**
   * Sends (or, with `options.edit`, edits) a message and returns its id. A Discord thread is a
   * channel of its own, so `options.thread` takes the place of the channel in the address.
   */
  async send(channelId: string, text: string, options?: { thread?: string; edit?: string }): Promise<string> {
    const edit = options?.edit;
    const messages = `/channels/${options?.thread ?? channelId}/messages`;
    const body = await this.call(
      edit === undefined ? "POST" : "PATCH",
      `${messages}${edit === undefined ? "" : `/${edit}`}`,
      // An empty parse list: the text never pings anyone, whatever @names it holds.
      { content: text, allowed_mentions: { parse: [] } },
    );
    const json = JSON.parse(body) as { id?: string };
    if (typeof json.id !== "string") throw new MessengerError(`discord: response has no message id`);
    return json.id;
  }

  /** Puts the eyes reaction on a message of a channel or thread. */
  async react(channelId: string, messageId: string): Promise<void> {
    await this.call("PUT", `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent("\u{1F440}")}/@me`);
  }

  private call(method: "POST" | "PATCH" | "PUT", path: string, payload?: object): Promise<string> {
    return request(this.http, this.clock, `${API}${path}`, {
      method,
      headers: { Authorization: `Bot ${this.token}`, "content-type": "application/json" },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    });
  }
}
