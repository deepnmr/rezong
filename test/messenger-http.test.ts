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

  test("429 without retry-after sleeps the default 5 s", async () => {
    let calls = 0;
    const http = fakeFetch(() => (++calls < 2 ? { status: 429, body: "" } : { body: "ok" }));
    const clock = fakeClock(0);
    await request(http, clock, "https://x.test/a", { method: "GET" });
    expect(clock.now()).toBe(5000);
  });

  test("gives up after 3 attempts of 429", async () => {
    const http = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" }, body: "nope" }));
    const clock = fakeClock(0);
    await expect(request(http, clock, "https://x.test/a", { method: "GET" })).rejects.toThrow(MessengerError);
    expect(http.requests.length).toBe(3);
    expect(clock.now()).toBe(2000);
  });

  test("other non-2xx throws with status and a body excerpt", async () => {
    const http = fakeFetch(() => ({ status: 500, body: "boom".repeat(100) }));
    const clock = fakeClock(0);
    const failure = request(http, clock, "https://x.test/a", { method: "POST" });
    await expect(failure).rejects.toThrow(MessengerError);
    await expect(failure).rejects.toThrow(/500/);
    await expect(failure).rejects.toThrow(/boom/);
    expect(http.requests.length).toBe(1);
  });
});
