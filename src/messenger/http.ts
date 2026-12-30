import type { Clock, Http } from "../types.ts";

/** A messenger API refused or mangled a call; the message carries what the API said. */
export class MessengerError extends Error {}

const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_SECONDS = 5;

/**
 * One HTTP call with messenger semantics: 429 waits `retry-after` seconds (default 5)
 * via the injected clock and retries up to 3 total attempts; any other non-2xx throws
 * `MessengerError` with the status and a body excerpt; a 2xx returns the body text.
 */
export const request = async (
  http: Http,
  clock: Clock,
  url: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string },
): Promise<string> => {
  for (let attempt = 1; ; attempt++) {
    const response = await http(url, init);
    if (response.status >= 200 && response.status < 300) return response.text;
    if (response.status === 429 && attempt < MAX_ATTEMPTS) {
      const parsed = Number(response.headers["retry-after"]);
      const seconds = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RETRY_SECONDS;
      await clock.sleep(seconds * 1000);
      continue;
    }
    const excerpt = response.text.slice(0, 200);
    if (response.status === 429)
      throw new MessengerError(`${init.method} ${url} -> 429 after ${MAX_ATTEMPTS} attempts: ${excerpt}`);
    throw new MessengerError(`${init.method} ${url} -> ${response.status}: ${excerpt}`);
  }
};
