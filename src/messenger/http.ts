import type { Clock, Http } from "../types.ts";

/** A messenger API refused or mangled a call; the message carries what the API said. */
export class MessengerError extends Error {}

const MAX_ATTEMPTS = 5;
const FIRST_WAIT_SECONDS = 1;
const MAX_WAIT_SECONDS = 60;

/** The wait the server asks for: the `retry-after` header or the body field, whichever is longer. */
const askedSeconds = (headers: Record<string, string>, body: string): number => {
  let inBody: unknown;
  try {
    const json = JSON.parse(body) as { retry_after?: unknown; parameters?: { retry_after?: unknown } } | null;
    inBody = json?.parameters?.retry_after ?? json?.retry_after;
  } catch {
    // Not JSON: only the header can tell.
  }
  const given = [Number(headers["retry-after"]), Number(inBody)].filter((value) => Number.isFinite(value));
  return Math.max(0, ...given);
};

/** Telegram puts the bot token into the address; errors end up in logs, so it is taken out. */
const shown = (url: string): string => url.replace(/\/bot[^/]+\//, "/bot<token>/");

/**
 * One HTTP call with messenger semantics: 429 and 5xx are tried again, up to 5 attempts in all.
 * The wait is what the server asks for, else 1 s doubled per attempt; never over 60 s. Any other
 * non-2xx throws `MessengerError` with the status and a body excerpt; a 2xx returns the response.
 */
const exchange = async (
  http: Http,
  clock: Clock,
  url: string,
  init: Parameters<Http>[1],
  attempts = MAX_ATTEMPTS,
): ReturnType<Http> => {
  for (let attempt = 1; ; attempt++) {
    const response = await http(url, init);
    if (response.status >= 200 && response.status < 300) return response;
    const passing = response.status === 429 || response.status >= 500;
    if (!passing || attempt >= attempts) {
      const tried = passing && attempts > 1 ? ` after ${attempts} attempts` : "";
      throw new MessengerError(
        `${init.method} ${shown(url)} -> ${response.status}${tried}: ${response.text.slice(0, 200)}`,
      );
    }
    const seconds = askedSeconds(response.headers, response.text) || FIRST_WAIT_SECONDS * 2 ** (attempt - 1);
    await clock.sleep(Math.min(seconds, MAX_WAIT_SECONDS) * 1000);
  }
};

/** `exchange` for the API calls: returns the body text. */
export const request = async (...call: Parameters<typeof exchange>): Promise<string> => (await exchange(...call)).text;

/** `exchange` for a file: returns the bytes behind the address. */
export const download = async (http: Http, clock: Clock, url: string): Promise<Uint8Array> => {
  const { bytes } = await exchange(http, clock, url, { method: "GET", binary: true });
  if (bytes === undefined || bytes.length === 0) throw new MessengerError(`GET ${shown(url)}: empty file`);
  return bytes;
};
