import { describe, expect, test } from "bun:test";

import { Discord } from "../src/messenger/discord.ts";
import { Telegram } from "../src/messenger/telegram.ts";
import { whileTyping } from "../src/messenger/typing.ts";
import type { Clock } from "../src/types.ts";
import { fakeClock, fakeFetch } from "./fakes.ts";

/** A clock whose sleeps end only when the test says so. */
const handClock = () => {
  const waits: { ms: number; end: () => void }[] = [];
  const clock: Clock = { now: () => 0, sleep: (ms) => new Promise((end) => waits.push({ ms, end })) };
  return { clock, waits };
};
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};

describe("whileTyping", () => {
  test("signals at once and every 4 s while the work runs, and stops with it", async () => {
    const { clock, waits } = handClock();
    let signals = 0;
    let finish = (_: string): void => {};
    const work = new Promise<string>((resolve) => (finish = resolve));
    const result = whileTyping(clock, async () => void signals++, () => work);
    await settle();
    expect(signals).toBe(1);
    expect(waits.map((wait) => wait.ms)).toEqual([4000]);
    waits[0]?.end();
    await settle();
    expect(signals).toBe(2);
    finish("answer");
    expect(await result).toBe("answer");
    waits[1]?.end();
    await settle();
    expect(signals).toBe(2);
    expect(waits.length).toBe(2);
  });

  test("failing work stops the signal and keeps its error", async () => {
    const { clock, waits } = handClock();
    let signals = 0;
    const result = whileTyping(clock, async () => void signals++, async () => {
      throw new Error("boom");
    });
    await expect(result).rejects.toThrow("boom");
    waits[0]?.end();
    await settle();
    expect(signals).toBe(1);
  });

  test("a failing signal does not disturb the work", async () => {
    const { clock } = handClock();
    const signal = async (): Promise<void> => {
      throw new Error("offline");
    };
    expect(await whileTyping(clock, signal, async () => 7)).toBe(7);
  });
});

describe("typing signal", () => {
  test("telegram sends the chat action, into the topic when given", async () => {
    const http = fakeFetch(() => ({ body: { ok: true, result: true } }));
    await new Telegram(http, fakeClock(0), "T").typing("5", 3);
    expect(http.requests[0]?.url).toEndWith("/sendChatAction");
    expect(JSON.parse(http.requests[0]?.body ?? "")).toEqual({ chat_id: "5", action: "typing", message_thread_id: 3 });
  });

  test("discord posts to the channel's typing address", async () => {
    const http = fakeFetch(() => ({ status: 204, body: "" }));
    await new Discord(http, fakeClock(0), "T").typing("C");
    expect(http.requests).toEqual([{ url: "https://discord.com/api/v10/channels/C/typing", method: "POST" }]);
  });

  test("is not retried: a late signal would show typing after the answer", async () => {
    const http = fakeFetch(() => ({ status: 500, body: "down" }));
    await expect(new Telegram(http, fakeClock(0), "T").typing("5")).rejects.toThrow("500");
    await expect(new Discord(http, fakeClock(0), "T").typing("C")).rejects.toThrow("500");
    expect(http.requests.length).toBe(2);
  });
});
