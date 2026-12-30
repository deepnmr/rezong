import { describe, expect, test } from "bun:test";

import { MessengerError } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import type { Http } from "../src/types.ts";
import { fakeClock, fakeFetch } from "./fakes.ts";

const okTs = (ts: string) => ({ body: { ok: true, ts } });

const headerSpy = (): { http: Http; headers(): Record<string, string> | undefined } => {
  let seen: Record<string, string> | undefined;
  const http: Http = async (_url, init) => {
    seen = init.headers;
    return { status: 200, headers: {}, text: JSON.stringify({ ok: true, ts: "1" }) };
  };
  return { http, headers: () => seen };
};

describe("Slack.send", () => {
  test("posts chat.postMessage with channel and text and returns ts", async () => {
    const http = fakeFetch(() => okTs("111.222"));
    const slack = new Slack(http, fakeClock(0), "xoxb-token");
    expect(await slack.send("C1", "hi")).toBe("111.222");
    const call = http.requests[0];
    expect(call?.url).toBe("https://slack.com/api/chat.postMessage");
    expect(call?.method).toBe("POST");
    expect(JSON.parse(call?.body ?? "")).toEqual({ channel: "C1", text: "hi" });
  });

  test("thread option becomes thread_ts", async () => {
    const http = fakeFetch(() => okTs("1.2"));
    const slack = new Slack(http, fakeClock(0), "t");
    await slack.send("C1", "reply", { thread: "99.88" });
    expect(JSON.parse(http.requests[0]?.body ?? "")).toEqual({ channel: "C1", text: "reply", thread_ts: "99.88" });
  });

  test("edit option goes to chat.update with ts", async () => {
    const http = fakeFetch(() => okTs("5.5"));
    const slack = new Slack(http, fakeClock(0), "t");
    await slack.send("C1", "fixed", { edit: "5.5" });
    expect(http.requests[0]?.url).toBe("https://slack.com/api/chat.update");
    expect(JSON.parse(http.requests[0]?.body ?? "")).toEqual({ channel: "C1", ts: "5.5", text: "fixed" });
  });

  test("sends bearer auth, json content-type, and the d cookie when given", async () => {
    const spy = headerSpy();
    const slack = new Slack(spy.http, fakeClock(0), "tok", "cookie-value");
    await slack.send("C1", "hi");
    expect(spy.headers()?.["Authorization"]).toBe("Bearer tok");
    expect(spy.headers()?.["content-type"]).toBe("application/json; charset=utf-8");
    expect(spy.headers()?.["Cookie"]).toBe("d=cookie-value");
  });

  test("no Cookie header without a cookie", async () => {
    const spy = headerSpy();
    const slack = new Slack(spy.http, fakeClock(0), "tok");
    await slack.send("C1", "hi");
    expect(spy.headers()?.["Cookie"]).toBeUndefined();
  });

  test("ok:false surfaces the API error", async () => {
    const http = fakeFetch(() => ({ body: { ok: false, error: "channel_not_found" } }));
    const slack = new Slack(http, fakeClock(0), "t");
    const failure = slack.send("missing", "hi");
    await expect(failure).rejects.toThrow(MessengerError);
    await expect(failure).rejects.toThrow(/channel_not_found/);
  });
});
