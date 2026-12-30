import type { Clock, Http } from "../types.ts";
import { MessengerError } from "./http.ts";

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
    const messages = `${API}/channels/${options?.thread ?? channelId}/messages`;
    const url = edit === undefined ? messages : `${messages}/${edit}`;
    // Edits need PATCH, which the shared request() wrapper (GET|POST only) cannot send,
    // so Discord calls http directly with the same MessengerError semantics.
    // No 429 retry in v1; revisit if Discord rate limits become a problem.
    const method = (edit === undefined ? "POST" : "PATCH") as "POST";
    const response = await this.http(url, {
      method,
      headers: { Authorization: `Bot ${this.token}`, "content-type": "application/json" },
      // An empty parse list: the text never pings anyone, whatever @names it holds.
      body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }),
    });
    if (response.status < 200 || response.status >= 300)
      throw new MessengerError(`${method} ${url} -> ${response.status}: ${response.text.slice(0, 200)}`);
    const json = JSON.parse(response.text) as { id?: string };
    if (typeof json.id !== "string") throw new MessengerError(`discord: response has no message id`);
    return json.id;
  }
}
