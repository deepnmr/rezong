import { describe, expect, test } from "bun:test";

import { sendCommand, transcribeCommand, type MessengerDeps } from "../src/messenger/commands.ts";
import type { ExecResult } from "../src/types.ts";
import { fakeClock, fakeFetch, type FakeRoute } from "./fakes.ts";

const TOKENS: Record<string, string> = { SLACK_TOKEN: "xoxb", TELEGRAM_TOKEN: "TG", DISCORD_TOKEN: "DC" };

const setup = (route: (url: string) => FakeRoute, exec: ExecResult = { code: 0, out: "", err: "" }) => {
  const http = fakeFetch((url) => route(url));
  const lines: string[] = [];
  const ran: string[][] = [];
  const deps: MessengerDeps = {
    http,
    clock: fakeClock(0),
    run: async (argv) => {
      ran.push([...argv]);
      return exec;
    },
    env: (name) => TOKENS[name],
    print: (line) => lines.push(line),
    usage: "usage: rezong test",
  };
  return { deps, http, lines, ran };
};
const bodyOf = (http: { requests: { body?: string }[] }, at = 0): unknown => JSON.parse(http.requests[at]?.body ?? "");

describe("send", () => {
  test("slack and telegram pass thread and edit on", async () => {
    const slack = setup(() => ({ body: { ok: true, ts: "1.2" } }));
    expect(await sendCommand(slack.deps, ["slack", "--to", "C1", "--text", "hi", "--thread", "9.9"])).toBe(0);
    expect(slack.lines).toEqual(["SENT 1.2"]);
    expect(bodyOf(slack.http)).toEqual({ channel: "C1", text: "hi", thread_ts: "9.9" });

    const telegram = setup(() => ({ body: { ok: true, result: { message_id: 4 } } }));
    await sendCommand(telegram.deps, ["telegram", "--to", "7", "--text", "hi", "--edit", "4"]);
    expect(telegram.lines).toEqual(["SENT 4"]);
    expect(telegram.http.requests[0]?.url).toEndWith("/editMessageText");
  });

  test("discord posts into the thread given with --thread, and edits there", async () => {
    const { deps, http, lines } = setup(() => ({ body: { id: "55" } }));
    await sendCommand(deps, ["discord", "--to", "C", "--thread", "T", "--text", "hi"]);
    await sendCommand(deps, ["discord", "--to", "C", "--thread", "T", "--text", "hi", "--edit", "55"]);
    await sendCommand(deps, ["discord", "--to", "C", "--text", "hi"]);
    expect(http.requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/api/v10/channels/T/messages",
      "/api/v10/channels/T/messages/55",
      "/api/v10/channels/C/messages",
    ]);
    expect(lines).toEqual(["SENT 55", "SENT 55", "SENT 55"]);
  });

  test("values may start with a dash: group ids and list items", async () => {
    const { deps, http } = setup(() => ({ body: { ok: true, result: { message_id: 1 } } }));
    await sendCommand(deps, ["telegram", "--to", "-100123", "--text", "- first\n- second"]);
    expect(bodyOf(http)).toEqual({ chat_id: "-100123", text: "- first\n- second" });
  });

  test("a flag without its value does not swallow the next flag", async () => {
    const { deps, http } = setup(() => ({ body: {} }));
    await expect(sendCommand(deps, ["slack", "--to", "--text", "hi"])).rejects.toThrow("--to");
    expect(http.requests).toEqual([]);
  });

  test("a missing flag, an unknown platform and a missing token are refused before any request", async () => {
    const { deps, http } = setup(() => ({ body: {} }));
    await expect(sendCommand(deps, ["slack", "--to", "C1"])).rejects.toThrow("--text is required");
    await expect(sendCommand(deps, ["irc", "--to", "C1", "--text", "x"])).rejects.toThrow('unknown platform "irc"');
    const bare = { ...deps, env: () => undefined };
    await expect(sendCommand(bare, ["discord", "--to", "C1", "--text", "x"])).rejects.toThrow("DISCORD_TOKEN is not set");
    expect(http.requests).toEqual([]);
  });
});

describe("transcribe", () => {
  test("runs the hook on the file and prints its text", async () => {
    const { deps, lines, ran } = setup(() => ({ body: {} }), { code: 0, out: "hello there\n", err: "" });
    expect(await transcribeCommand(deps, ["/a b.ogg"], ["stt", "{file}"])).toBe(0);
    expect(ran).toEqual([["stt", "/a b.ogg"]]);
    expect(lines).toEqual(["hello there"]);
  });

  test("a failing hook is an error with its stderr", async () => {
    const { deps } = setup(() => ({ body: {} }), { code: 2, out: "", err: "no model\n" });
    await expect(transcribeCommand(deps, ["/a.ogg"], ["stt", "{file}"])).rejects.toThrow("transcribe failed: no model");
  });
});
