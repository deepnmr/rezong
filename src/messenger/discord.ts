import type { Clock, Http } from "../types.ts";
import { MessengerError, request } from "./http.ts";

export const DISCORD_API = "https://discord.com/api/v10";

const PUBLIC_THREAD = 11;

const idOf = (body: string, what: string): string => {
  const { id } = JSON.parse(body) as { id?: string };
  if (typeof id !== "string") throw new MessengerError(`discord: response has no ${what} id`);
  return id;
};

const eyesPath = (channelId: string, messageId: string): string =>
  `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent("\u{1F440}")}/@me`;

/** Discord Bot API client: create / edit channel messages over an injected Http. */
export class Discord {
  constructor(
    private readonly http: Http,
    private readonly clock: Clock,
    private readonly token: string,
    private readonly api = DISCORD_API,
  ) {}

  /**
   * Sends (or, with `options.edit`, edits) a message and returns its id. A Discord thread is a
   * channel of its own, so `options.thread` takes the place of the channel in the address. `options.quote`
   * is the id of a message there that the new one answers.
   */
  async send(channelId: string, text: string, options?: { thread?: string; edit?: string; quote?: string }): Promise<string> {
    const { edit, quote } = options ?? {};
    const messages = `/channels/${options?.thread ?? channelId}/messages`;
    const body = await this.call(
      edit === undefined ? "POST" : "PATCH",
      `${messages}${edit === undefined ? "" : `/${edit}`}`,
      // An empty parse list: the text never pings anyone, whatever @names it holds.
      {
        content: text,
        allowed_mentions: { parse: [] },
        ...(quote !== undefined ? { message_reference: { message_id: quote, fail_if_not_exists: false } } : {}),
      },
    );
    return idOf(body, "message");
  }

  /** Opens a public thread in a text channel and returns its id. */
  async createThread(channelId: string, name: string): Promise<string> {
    return idOf(await this.call("POST", `/channels/${channelId}/threads`, { name, type: PUBLIC_THREAD }), "thread");
  }

  async renameThread(threadId: string, name: string): Promise<void> {
    await this.call("PATCH", `/channels/${threadId}`, { name });
  }

  /** Closing archives the thread; Discord opens it again by itself when someone writes in it. */
  async setThreadOpen(threadId: string, open: boolean, attempts?: number): Promise<void> {
    await this.call("PATCH", `/channels/${threadId}`, { archived: !open }, attempts);
  }

  /** Puts the eyes reaction on a message of a channel or thread. */
  async react(channelId: string, messageId: string): Promise<void> {
    await this.call("PUT", eyesPath(channelId, messageId));
  }

  /** Takes the eyes off again. */
  async unreact(channelId: string, messageId: string): Promise<void> {
    await this.call("DELETE", eyesPath(channelId, messageId));
  }

  /** Shows "typing" for about 10 s; use `whileTyping` to keep it up. One try only. */
  async typing(channelId: string): Promise<void> {
    await this.call("POST", `/channels/${channelId}/typing`, undefined, 1);
  }

  private call(
    method: "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    payload?: object,
    attempts?: number,
  ): Promise<string> {
    const init = {
      method,
      headers: { Authorization: `Bot ${this.token}`, "content-type": "application/json" },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    };
    return request(this.http, this.clock, `${this.api}${path}`, init, attempts);
  }
}
