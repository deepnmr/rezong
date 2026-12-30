import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MessengerError } from "../src/messenger/http.ts";
import { inboundLoop, Telegram, telegramTarget, type TgGate } from "../src/messenger/telegram.ts";
import { fakeClock, fakeFetch, type FakeRoute } from "./fakes.ts";

const sent = (messageId: number): FakeRoute => ({ body: { ok: true, result: { message_id: messageId } } });

describe("Telegram.send", () => {
  test("sendMessage carries chat_id and text and returns message_id", async () => {
    const http = fakeFetch(() => sent(42));
    const tg = new Telegram(http, fakeClock(0), "TOK");
    expect(await tg.send("123", "hello")).toBe(42);
    const call = http.requests[0];
    expect(call?.url).toBe("https://api.telegram.org/botTOK/sendMessage");
    expect(call?.method).toBe("POST");
    expect(JSON.parse(call?.body ?? "")).toEqual({ chat_id: "123", text: "hello" });
  });

  test("topic option becomes message_thread_id", async () => {
    const http = fakeFetch(() => sent(1));
    await new Telegram(http, fakeClock(0), "T").send("123", "hi", { topic: 7 });
    expect(JSON.parse(http.requests[0]?.body ?? "")).toEqual({ chat_id: "123", text: "hi", message_thread_id: 7 });
  });

  test("edit option goes to editMessageText with message_id", async () => {
    const http = fakeFetch(() => sent(9));
    expect(await new Telegram(http, fakeClock(0), "T").send("123", "new", { edit: 9 })).toBe(9);
    expect(http.requests[0]?.url).toBe("https://api.telegram.org/botT/editMessageText");
    expect(JSON.parse(http.requests[0]?.body ?? "")).toEqual({ chat_id: "123", message_id: 9, text: "new" });
  });

  test("ok:false surfaces the description", async () => {
    const http = fakeFetch(() => ({ body: { ok: false, description: "chat not found" } }));
    const failure = new Telegram(http, fakeClock(0), "T").send("x", "hi");
    await expect(failure).rejects.toThrow(MessengerError);
    await expect(failure).rejects.toThrow(/chat not found/);
  });
});

describe("telegramTarget", () => {
  test("takes the thread refs inbound prints and a bare topic", () => {
    expect(telegramTarget("-1001", "-1001:7")).toEqual({ chat: "-1001", topic: 7 });
    expect(telegramTarget("-1001", "7")).toEqual({ chat: "-1001", topic: 7 });
    expect(telegramTarget("-1001", "-1001")).toEqual({ chat: "-1001" });
    expect(telegramTarget("77", "77")).toEqual({ chat: "77" });
  });

  test("the chat named by the ref wins over --to, so an answer goes where the job came from", () => {
    expect(telegramTarget("77", "-1001:7")).toEqual({ chat: "-1001", topic: 7 });
    expect(telegramTarget("77", "-1001")).toEqual({ chat: "-1001" });
  });

  test("a missing or empty ref means no topic", () => {
    expect(telegramTarget("77", undefined)).toEqual({ chat: "77" });
    expect(telegramTarget("77", "")).toEqual({ chat: "77" });
  });

  test("anything else is refused", () => {
    for (const ref of ["abc", "0", "7:0", "-1001:", ":7", "1:2:3", "1.5"])
      expect(() => telegramTarget("77", ref)).toThrow(/--thread/);
  });
});

type Msg = {
  message_id: number;
  from?: { id: number };
  chat: { id: number };
  message_thread_id?: number;
  text?: string;
  caption?: string;
};
type Update = { update_id: number; message?: Msg; edited_message?: Msg };

const updatesRoute = (updates: Update[]): FakeRoute => ({ body: { ok: true, result: updates } });

const gate: TgGate = { ownerId: 77 };

const runOnce = async (
  updates: Update[],
  gateArg: TgGate,
  offsetFile: string,
): Promise<{ lines: string[]; requests: { url: string }[] }> => {
  const http = fakeFetch(() => updatesRoute(updates));
  const lines: string[] = [];
  await inboundLoop(http, fakeClock(0), "T", gateArg, offsetFile, (line) => lines.push(line), { once: true });
  return { lines, requests: http.requests };
};

describe("inboundLoop", () => {
  const dir = mkdtempSync(join(tmpdir(), "rezong-tg-"));
  const file = (name: string) => join(dir, name);
  test("missing offset file -> no offset param; owner message prints INBOUND", async () => {
    const update: Update = { update_id: 10, message: { message_id: 5, from: { id: 77 }, chat: { id: -100 }, text: "do it" } };
    const { lines, requests } = await runOnce([update], gate, file("a"));
    expect(requests[0]?.url).toBe("https://api.telegram.org/botT/getUpdates?timeout=50");
    expect(lines).toEqual(["INBOUND telegram mid=5 thread=-100 | do it"]);
  });

  test("the thread it prints leads a send back to the same topic", async () => {
    const message = { message_id: 5, from: { id: 77 }, chat: { id: -1001 }, message_thread_id: 7, text: "hi" };
    const { lines } = await runOnce([{ update_id: 1, message }], gate, file("round"));
    const ref = /thread=(\S+)/.exec(lines[0] ?? "")?.[1];
    expect(telegramTarget("77", ref)).toEqual({ chat: "-1001", topic: 7 });
  });

  test("offset file feeds the offset param and the batch advances it", async () => {
    const offsetFile = file("b");
    writeFileSync(offsetFile, "10");
    const update: Update = { update_id: 12, message: { message_id: 6, from: { id: 77 }, chat: { id: 1 }, text: "x" } };
    const { requests } = await runOnce([update], gate, offsetFile);
    expect(requests[0]?.url).toContain("&offset=10");
    expect(await Bun.file(offsetFile).text()).toBe("13");
  });

  test("non-owner, wrong chat and wrong topic are skipped with reasons", async () => {
    const strict: TgGate = { ownerId: 77, groupChatId: -5, topicId: 3 };
    const updates: Update[] = [
      { update_id: 1, message: { message_id: 1, from: { id: 88 }, chat: { id: -5 }, message_thread_id: 3, text: "a" } },
      { update_id: 2, message: { message_id: 2, from: { id: 77 }, chat: { id: -6 }, message_thread_id: 3, text: "b" } },
      { update_id: 3, message: { message_id: 3, from: { id: 77 }, chat: { id: -5 }, message_thread_id: 4, text: "c" } },
      { update_id: 4, message: { message_id: 4, from: { id: 77 }, chat: { id: -5 }, message_thread_id: 3, text: "d" } },
    ];
    const { lines } = await runOnce(updates, strict, file("c"));
    expect(lines[0]).toStartWith("INBOUND_SKIP");
    expect(lines[1]).toStartWith("INBOUND_SKIP");
    expect(lines[2]).toStartWith("INBOUND_SKIP");
    expect(lines[3]).toBe("INBOUND telegram mid=4 thread=-5:3 | d");
  });

  test("edited messages carry edited=1", async () => {
    const update: Update = {
      update_id: 20,
      edited_message: { message_id: 8, from: { id: 77 }, chat: { id: 9 }, text: "fixed" },
    };
    const { lines } = await runOnce([update], gate, file("d"));
    expect(lines).toEqual(["INBOUND telegram mid=8 thread=9 edited=1 | fixed"]);
  });

  test("text falls back to caption, then to <media>", async () => {
    const updates: Update[] = [
      { update_id: 30, message: { message_id: 1, from: { id: 77 }, chat: { id: 9 }, caption: "a photo" } },
      { update_id: 31, message: { message_id: 2, from: { id: 77 }, chat: { id: 9 } } },
    ];
    const { lines } = await runOnce(updates, gate, file("e"));
    expect(lines).toEqual([
      "INBOUND telegram mid=1 thread=9 | a photo",
      "INBOUND telegram mid=2 thread=9 | <media>",
    ]);
  });

  test("offset is written only after the batch, as last update_id + 1", async () => {
    const offsetFile = file("f");
    const updates: Update[] = [
      { update_id: 40, message: { message_id: 1, from: { id: 1 }, chat: { id: 9 }, text: "skip" } },
      { update_id: 41, message: { message_id: 2, from: { id: 77 }, chat: { id: 9 }, text: "ok" } },
    ];
    await runOnce(updates, gate, offsetFile);
    expect(await Bun.file(offsetFile).text()).toBe("42");
  });

  test("empty batch leaves the offset file untouched", async () => {
    const offsetFile = file("g");
    await runOnce([], gate, offsetFile);
    expect(await Bun.file(offsetFile).exists()).toBe(false);
  });

  test("a poll error prints INBOUND_ERROR and returns with once", async () => {
    const http = fakeFetch(() => ({ status: 500, body: "telegram down" }));
    const lines: string[] = [];
    const clock = fakeClock(0);
    await inboundLoop(http, clock, "T", gate, file("h"), (line) => lines.push(line), { once: true });
    expect(lines.length).toBe(1);
    expect(lines[0]).toStartWith("INBOUND_ERROR ");
    expect(lines[0]).toContain("500");
    expect(await Bun.file(file("h")).exists()).toBe(false);
  });

  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true });
  });
});
