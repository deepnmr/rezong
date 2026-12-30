import { describe, expect, test } from "bun:test";

import { Discord } from "../src/messenger/discord.ts";
import { MessengerError } from "../src/messenger/http.ts";
import type { Http } from "../src/types.ts";
import { fakeClock, fakeFetch } from "./fakes.ts";

describe("Discord.send", () => {
  test("creates a message with POST and returns its id", async () => {
    const http = fakeFetch(() => ({ body: { id: "555" } }));
    const discord = new Discord(http, fakeClock(0), "TOK");
    expect(await discord.send("C9", "hello")).toBe("555");
    const call = http.requests[0];
    expect(call?.url).toBe("https://discord.com/api/v10/channels/C9/messages");
    expect(call?.method).toBe("POST");
    expect(JSON.parse(call?.body ?? "")).toEqual({ content: "hello", allowed_mentions: { parse: [] } });
  });

  test("edits via PATCH on /messages/<id>", async () => {
    const http = fakeFetch(() => ({ body: { id: "555" } }));
    const discord = new Discord(http, fakeClock(0), "TOK");
    expect(await discord.send("C9", "better", { edit: "555" })).toBe("555");
    const call = http.requests[0];
    expect(call?.url).toBe("https://discord.com/api/v10/channels/C9/messages/555");
    expect(call?.method).toBe("PATCH");
    expect(JSON.parse(call?.body ?? "")).toEqual({ content: "better", allowed_mentions: { parse: [] } });
  });

  test("a thread is posted to as its own channel", async () => {
    const http = fakeFetch(() => ({ body: { id: "1" } }));
    await new Discord(http, fakeClock(0), "TOK").send("C9", "hi", { thread: "T3" });
    expect(http.requests[0]?.url).toBe("https://discord.com/api/v10/channels/T3/messages");
  });

  test("sends bot auth and json content-type", async () => {
    let headers: Record<string, string> | undefined;
    const http: Http = async (_url, init) => {
      headers = init.headers;
      return { status: 200, headers: {}, text: JSON.stringify({ id: "1" }) };
    };
    await new Discord(http, fakeClock(0), "TOK").send("C9", "hi");
    expect(headers?.["Authorization"]).toBe("Bot TOK");
    expect(headers?.["content-type"]).toBe("application/json");
  });

  test("a rate limit is waited out", async () => {
    let calls = 0;
    const http = fakeFetch(() => (++calls < 2 ? { status: 429, body: { retry_after: 1.5 } } : { body: { id: "9" } }));
    const clock = fakeClock(0);
    expect(await new Discord(http, clock, "T").send("C9", "hi", { edit: "9" })).toBe("9");
    expect(http.requests.map((request) => request.method)).toEqual(["PATCH", "PATCH"]);
    expect(clock.now()).toBe(1500);
  });

  test("non-2xx throws MessengerError with status and excerpt", async () => {
    const http = fakeFetch(() => ({ status: 403, body: { message: "Missing Access" } }));
    const failure = new Discord(http, fakeClock(0), "T").send("C9", "hi");
    await expect(failure).rejects.toThrow(MessengerError);
    await expect(failure).rejects.toThrow(/403/);
    await expect(failure).rejects.toThrow(/Missing Access/);
  });
});
