import { describe, expect, test } from "bun:test";

import { MessengerError, request } from "../src/messenger/http.ts";
import { fakeClock, fakeFetch } from "./fakes.ts";

describe("messenger request", () => {
  test("returns the body on 2xx", async () => {
    const http = fakeFetch(() => ({ body: "hello" }));
    const clock = fakeClock(0);
    expect(await request(http, clock, "https://x.test/a", { method: "GET" })).toBe("hello");
    expect(http.requests).toEqual([{ url: "https://x.test/a", method: "GET" }]);
  });

  test("429 sleeps retry-after seconds and retries, then succeeds", async () => {
    let calls = 0;
    const http = fakeFetch(() =>
      ++calls < 3 ? { status: 429, headers: { "retry-after": "2" }, body: "slow down" } : { body: "done" },
    );
    const clock = fakeClock(0);
    expect(await request(http, clock, "https://x.test/a", { method: "POST", body: "{}" })).toBe("done");
    expect(calls).toBe(3);
    expect(clock.now()).toBe(4000);
  });

  test("without a wait from the server: 1 s, doubled each time, five attempts in all", async () => {
    for (const status of [429, 500, 503]) {
      const http = fakeFetch(() => ({ status, body: "boom".repeat(100) }));
      const clock = fakeClock(0);
      const failure = request(http, clock, "https://x.test/a", { method: "POST" });
      await expect(failure).rejects.toThrow(MessengerError);
      await expect(failure).rejects.toThrow(`${status} after 5 attempts: boom`);
      expect(http.requests.length).toBe(5);
      expect(clock.now()).toBe(1000 + 2000 + 4000 + 8000);
    }
  });

  test("the wait is read from the body: Telegram parameters.retry_after, Discord retry_after", async () => {
    for (const [body, ms] of [
      [{ ok: false, parameters: { retry_after: 30 } }, 30_000],
      [{ message: "You are being rate limited.", retry_after: 0.25 }, 250],
    ] as const) {
      let calls = 0;
      const http = fakeFetch(() => (++calls < 2 ? { status: 429, body } : { body: "ok" }));
      const clock = fakeClock(0);
      expect(await request(http, clock, "https://x.test/a", { method: "GET" })).toBe("ok");
      expect(clock.now()).toBe(ms);
    }
  });

  test("with a wait in both header and body the longer one counts, capped at 60 s", async () => {
    let calls = 0;
    const http = fakeFetch(() =>
      ++calls === 1
        ? { status: 429, headers: { "retry-after": "3" }, body: { retry_after: 7 } }
        : calls === 2
          ? { status: 429, headers: { "retry-after": "900" }, body: "" }
          : { body: "ok" },
    );
    const clock = fakeClock(0);
    await request(http, clock, "https://x.test/a", { method: "GET" });
    expect(clock.now()).toBe(7000 + 60_000);
  });

  test("other non-2xx throws at once with status and a body excerpt", async () => {
    const http = fakeFetch(() => ({ status: 403, body: "nope".repeat(100) }));
    const clock = fakeClock(0);
    const failure = request(http, clock, "https://x.test/a", { method: "POST" });
    await expect(failure).rejects.toThrow(MessengerError);
    await expect(failure).rejects.toThrow(/403: nope/);
    expect(http.requests.length).toBe(1);
  });

  test("an error never shows the bot token that Telegram addresses carry", async () => {
    const http = fakeFetch(() => ({ status: 404, body: "Not Found" }));
    const failure = request(http, fakeClock(0), "https://api.telegram.org/bot12:SECRET/getMe", { method: "GET" });
    await expect(failure).rejects.toThrow("https://api.telegram.org/bot<token>/getMe -> 404");
  });
});
