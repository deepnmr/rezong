import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  fetchCommand,
  reactCommand,
  replyCommand,
  sendCommand,
  threadCommand,
  threadDoneCommand,
  transcribeCommand,
  type MessengerDeps,
} from "../src/messenger/commands.ts";
import type { ExecResult } from "../src/types.ts";
import { fakeClock, fakeFetch, type FakeRoute } from "./fakes.ts";

const dir = mkdtempSync(join(tmpdir(), "rezong-msg-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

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
    stateDir: dir,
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

  test("slack --file uploads the file into the thread, with the text as its comment", async () => {
    const path = join(dir, "plot 1.png");
    writeFileSync(path, "PNG-bytes");
    const { deps, http, lines } = setup((url) =>
      url.endsWith("/files.getUploadURLExternal")
        ? { body: { ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F1" } }
        : url.startsWith("https://files.slack.com/")
          ? { body: "OK - 9" }
          : { body: { ok: true, files: [{ id: "F1" }] } },
    );
    await sendCommand(deps, ["slack", "--to", "C1", "--thread", "9.9", "--file", path, "--text", "the plot"]);
    expect(http.requests.map(({ url, method }) => [method, url])).toEqual([
      ["POST", "https://slack.com/api/files.getUploadURLExternal"],
      ["POST", "https://files.slack.com/upload/v1/abc"],
      ["POST", "https://slack.com/api/files.completeUploadExternal"],
    ]);
    expect(http.requests[0]?.body).toBe("filename=plot+1.png&length=9");
    expect(http.requests[1]?.body).toBe("PNG-bytes");
    expect(bodyOf(http, 2)).toEqual({
      files: [{ id: "F1", title: "plot 1.png" }],
      channel_id: "C1",
      thread_ts: "9.9",
      initial_comment: "the plot",
    });
    expect(lines).toEqual(["SENT F1"]);

    await sendCommand(deps, ["slack", "--to", "C1", "--file", path]);
    expect(bodyOf(http, 5)).toEqual({ files: [{ id: "F1", title: "plot 1.png" }], channel_id: "C1" });
  });

  test("--file is refused before any request: other platforms, with --edit, missing or empty file", async () => {
    const path = join(dir, "empty.txt");
    writeFileSync(path, "");
    const { deps, http } = setup(() => ({ body: {} }));
    const to = ["--to", "1", "--file", path];
    await expect(sendCommand(deps, ["telegram", ...to])).rejects.toThrow("--file works on slack only");
    await expect(sendCommand(deps, ["slack", ...to, "--edit", "1.2"])).rejects.toThrow("--edit");
    await expect(sendCommand(deps, ["slack", ...to])).rejects.toThrow("is empty");
    await expect(sendCommand(deps, ["slack", "--to", "1", "--file", join(dir, "none")])).rejects.toThrow("ENOENT");
    expect(http.requests).toEqual([]);
  });

  test("a text with a leftover $( of a shell is refused unless --literal says it is meant", async () => {
    const { deps, http } = setup(() => ({ body: { ok: true, ts: "1.2" } }));
    const args = ["slack", "--to", "C1", "--text", "built at $(date)"];
    await expect(sendCommand(deps, args)).rejects.toThrow("$(");
    expect(http.requests).toEqual([]);
    await sendCommand(deps, [...args, "--literal"]);
    expect(bodyOf(http)).toEqual({ channel: "C1", text: "built at $(date)" });
    await sendCommand(deps, ["slack", "--to", "C1", "--text", "it costs $5 (about), `code`"]);
    expect(http.requests.length).toBe(2);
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

describe("a full thread ref", () => {
  const tg = () => setup(() => ({ body: { ok: true, result: { message_id: 4 } } }));

  test("replaces --to in send, react and thread", async () => {
    const telegram = tg();
    await sendCommand(telegram.deps, ["telegram", "--thread", "telegram:-100/7", "--text", "hi"]);
    await reactCommand(telegram.deps, ["telegram", "--thread", "telegram:-100/7", "--message", "5"]);
    await threadCommand(telegram.deps, ["telegram", "close", "--thread", "telegram:-100/7"]);
    expect([0, 1, 2].map((at) => bodyOf(telegram.http, at))).toEqual([
      { chat_id: "-100", text: "hi", message_thread_id: 7 },
      { chat_id: "-100", message_id: 5, reaction: [{ type: "emoji", emoji: "\u{1F440}" }] },
      { chat_id: "-100", message_thread_id: 7 },
    ]);

    const slack = setup(() => ({ body: { ok: true, ts: "1.2" } }));
    await sendCommand(slack.deps, ["slack", "--thread", "slack:C2/9.9", "--text", "hi"]);
    expect(bodyOf(slack.http)).toEqual({ channel: "C2", text: "hi", thread_ts: "9.9" });

    const discord = setup(() => ({ body: { id: "55" } }));
    await reactCommand(discord.deps, ["discord", "--thread", "discord:1/2", "--message", "8"]);
    expect(discord.http.requests[0]?.url).toContain("/channels/2/messages/8/");
  });

  test("the hook of an older config, with --to and the platform fixed, takes it too: the ref names the chat", async () => {
    const { deps, http } = tg();
    await sendCommand(deps, ["telegram", "--to", "-999", "--text=hi", "--thread=telegram:-100/7", "--literal"]);
    expect(bodyOf(http)).toEqual({ chat_id: "-100", text: "hi", message_thread_id: 7 });
  });

  test("of another platform, or without a thread where one is needed, is refused before any request", async () => {
    const { deps, http } = tg();
    const send = ["telegram", "--to", "7", "--text", "x"];
    await expect(sendCommand(deps, [...send, "--thread", "slack:C1/1.2"])).rejects.toThrow("slack:C1/1.2 is not on telegram");
    await expect(threadCommand(deps, ["discord", "close", "--thread", "discord:1"])).rejects.toThrow("names no thread");
    await expect(sendCommand(deps, ["telegram", "--text", "x", "--thread", "-100:7"])).rejects.toThrow("--to is required");
    expect(http.requests).toEqual([]);
  });
});

describe("reply", () => {
  const reply = async (body: unknown, ...args: string[]) => {
    const made = setup(() => ({ body }));
    expect(await replyCommand(made.deps, args)).toBe(0);
    return made;
  };

  test("needs only the ref, on every platform and for refs of older lanes", async () => {
    const slack = await reply({ ok: true, ts: "1.3" }, "--thread", "slack:C1/1.2", "--text", "hi");
    expect(slack.lines).toEqual(["SENT 1.3"]);
    expect(bodyOf(slack.http)).toEqual({ channel: "C1", text: "hi", thread_ts: "1.2" });
    const discord = await reply({ id: "9" }, "--thread", "discord:1/2", "--text", "hi");
    expect(discord.http.requests[0]?.url).toBe("https://discord.com/api/v10/channels/2/messages");
    const old = await reply({ ok: true, result: { message_id: 4 } }, "--thread", "-100:7", "--text", "- hi");
    expect(bodyOf(old.http)).toEqual({ chat_id: "-100", text: "- hi", message_thread_id: 7 });
  });

  test("--quote answers one message, and a deleted original does not stop the answer", async () => {
    const sent = { ok: true, result: { message_id: 4 } };
    const telegram = await reply(sent, "--thread", "telegram:77", "--text", "yes", "--quote", "5");
    expect(bodyOf(telegram.http)).toEqual({
      chat_id: "77",
      text: "yes",
      reply_parameters: { message_id: 5, allow_sending_without_reply: true },
    });
    const discord = await reply({ id: "9" }, "--thread", "discord:1", "--text", "yes", "--quote", "8");
    expect(bodyOf(discord.http)).toEqual({
      content: "yes",
      allowed_mentions: { parse: [] },
      message_reference: { message_id: "8", fail_if_not_exists: false },
    });
  });

  test("what cannot work is refused before any request", async () => {
    const { deps, http } = setup(() => ({ body: {} }));
    const refused = async (what: string, ...args: string[]) => await expect(replyCommand(deps, args)).rejects.toThrow(what);
    await refused("--thread is required", "--text", "x");
    await refused("--text is required", "--thread", "slack:C1");
    await refused("not a thread", "--thread", "general", "--text", "x");
    await refused("Slack has no quotes", "--thread", "slack:C1/1.2", "--text", "x", "--quote", "1.2");
    await refused("--quote must be numeric", "--thread", "telegram:7", "--text", "x", "--quote", "y");
    await refused("$(", "--thread", "slack:C1", "--text", "$(date)");
    expect(http.requests).toEqual([]);
  });
});

describe("thread-done", () => {
  const calls = (http: { requests: { url: string; method: string; body?: string }[] }) =>
    http.requests.map(({ url, method, body }) => [method, new URL(url).pathname, JSON.parse(body ?? "null")]);

  test("slack: the last text, then a check on the message that opened the thread", async () => {
    const { deps, http, lines } = setup((url) =>
      url.endsWith("reactions.add") ? { body: { ok: false, error: "already_reacted" } } : { body: { ok: true, ts: "1.9" } },
    );
    expect(await threadDoneCommand(deps, ["--thread", "slack:C1/1.2", "--text", "merged"])).toBe(0);
    expect(calls(http)).toEqual([
      ["POST", "/api/chat.postMessage", { channel: "C1", text: "merged", thread_ts: "1.2" }],
      ["POST", "/api/reactions.add", { channel: "C1", timestamp: "1.2", name: "white_check_mark" }],
    ]);
    expect(lines).toEqual(["SENT 1.9", "THREAD_DONE slack:C1/1.2 mark=check"]);
  });

  test("telegram closes the topic and discord archives the thread, both after the text", async () => {
    const telegram = setup(() => ({ body: { ok: true, result: { message_id: 4 } } }));
    await threadDoneCommand(telegram.deps, ["--thread", "-100:7", "--text", "done"]);
    expect(calls(telegram.http).map(([, path]) => path)).toEqual(["/botTG/sendMessage", "/botTG/closeForumTopic"]);
    expect(telegram.lines[1]).toBe("THREAD_DONE telegram:-100/7 mark=closed");

    const discord = setup(() => ({ body: { id: "9" } }));
    await threadDoneCommand(discord.deps, ["--thread", "discord:1/2", "--text", "done"]);
    expect(calls(discord.http).slice(1)).toEqual([["PATCH", "/api/v10/channels/2", { archived: true }]]);
    expect(discord.lines[1]).toBe("THREAD_DONE discord:1/2 mark=archived");
  });

  test("a chat without a thread gets the text and no mark", async () => {
    const { deps, http, lines } = setup(() => ({ body: { ok: true, result: { message_id: 4 } } }));
    await threadDoneCommand(deps, ["--thread", "telegram:77", "--text", "done"]);
    expect(http.requests.length).toBe(1);
    expect(lines).toEqual(["SENT 4", "THREAD_DONE telegram:77 mark=none"]);
  });

  test("a failing mark is only told, after one try: the text is out, and a retry would send it twice", async () => {
    const { deps, http, lines } = setup((url) =>
      url.endsWith("closeForumTopic")
        ? { status: 429, body: { ok: false, parameters: { retry_after: 60 } } }
        : { body: { ok: true, result: { message_id: 4 } } },
    );
    expect(await threadDoneCommand(deps, ["--thread", "telegram:-100/7", "--text", "done"])).toBe(0);
    expect(http.requests.length).toBe(2);
    expect(deps.clock.now()).toBe(0);
    expect(lines.length).toBe(2);
    expect(lines[1]).toStartWith("MARK_FAIL telegram:-100/7 ");
    expect(lines[1]).not.toContain("botTG");
  });

  test("a failing text is an error, and nothing is marked", async () => {
    const { deps, http, lines } = setup(() => ({ body: { ok: false, error: "channel_not_found" } }));
    await expect(threadDoneCommand(deps, ["--thread", "slack:C1/1.2", "--text", "x"])).rejects.toThrow("channel_not_found");
    expect(http.requests.length).toBe(1);
    expect(lines).toEqual([]);
  });
});

describe("react", () => {
  test("puts the eyes on a message on each platform", async () => {
    const telegram = setup(() => ({ body: { ok: true, result: true } }));
    expect(await reactCommand(telegram.deps, ["telegram", "--to", "-100", "--message", "5"])).toBe(0);
    expect(telegram.lines).toEqual(["REACTED 5"]);
    expect(telegram.http.requests[0]?.url).toEndWith("/setMessageReaction");
    expect(bodyOf(telegram.http)).toEqual({
      chat_id: "-100",
      message_id: 5,
      reaction: [{ type: "emoji", emoji: "\u{1F440}" }],
    });

    const slack = setup(() => ({ body: { ok: true } }));
    await reactCommand(slack.deps, ["slack", "--to", "C1", "--message", "1.2"]);
    expect(slack.http.requests[0]?.url).toBe("https://slack.com/api/reactions.add");
    expect(bodyOf(slack.http)).toEqual({ channel: "C1", timestamp: "1.2", name: "eyes" });

    const discord = setup(() => ({ status: 204, body: "" }));
    await reactCommand(discord.deps, ["discord", "--to", "C", "--thread", "T", "--message", "8"]);
    expect(discord.http.requests).toEqual([
      { url: "https://discord.com/api/v10/channels/T/messages/8/reactions/%F0%9F%91%80/@me", method: "PUT" },
    ]);
    expect(discord.lines).toEqual(["REACTED 8"]);
  });

  test("a Slack message that has the reaction already is fine, any other refusal is not", async () => {
    const again = setup(() => ({ body: { ok: false, error: "already_reacted" } }));
    expect(await reactCommand(again.deps, ["slack", "--to", "C1", "--message", "1.2"])).toBe(0);
    const gone = setup(() => ({ body: { ok: false, error: "message_not_found" } }));
    await expect(reactCommand(gone.deps, ["slack", "--to", "C1", "--message", "1.2"])).rejects.toThrow(
      "message_not_found",
    );
    expect(gone.lines).toEqual([]);
  });

  test("--remove takes the eyes off again; one that is gone already is fine on Slack", async () => {
    const telegram = setup(() => ({ body: { ok: true, result: true } }));
    expect(await reactCommand(telegram.deps, ["telegram", "--to", "-100", "--message", "5", "--remove"])).toBe(0);
    expect(bodyOf(telegram.http)).toEqual({ chat_id: "-100", message_id: 5, reaction: [] });
    expect(telegram.lines).toEqual(["UNREACTED 5"]);

    const slack = setup(() => ({ body: { ok: false, error: "no_reaction" } }));
    await reactCommand(slack.deps, ["slack", "--to", "C1", "--message", "1.2", "--remove"]);
    expect(slack.http.requests[0]?.url).toBe("https://slack.com/api/reactions.remove");
    expect(bodyOf(slack.http)).toEqual({ channel: "C1", timestamp: "1.2", name: "eyes" });

    const discord = setup(() => ({ status: 204, body: "" }));
    await reactCommand(discord.deps, ["discord", "--to", "C", "--message", "8", "--remove"]);
    expect(discord.http.requests).toEqual([
      { url: "https://discord.com/api/v10/channels/C/messages/8/reactions/%F0%9F%91%80/@me", method: "DELETE" },
    ]);
  });

  test("needs a message", async () => {
    const { deps, http } = setup(() => ({ body: {} }));
    await expect(reactCommand(deps, ["slack", "--to", "C1"])).rejects.toThrow("--message is required");
    expect(http.requests).toEqual([]);
  });
});

describe("thread", () => {
  const seen = (http: { requests: { url: string; method: string; body?: string }[] }) =>
    http.requests.map(({ url, method, body }) => [method, url.split("/").slice(4).join("/"), JSON.parse(body ?? "null")]);

  test("telegram: create prints the ref that --thread takes; rename, close, reopen", async () => {
    const { deps, http, lines } = setup((url) =>
      url.endsWith("/createForumTopic")
        ? { body: { ok: true, result: { message_thread_id: 31, name: "Job" } } }
        : { body: { ok: true, result: true } },
    );
    const at = ["--to", "-100", "--thread", "31"];
    expect(await threadCommand(deps, ["telegram", "create", "--to", "-100", "--name", "Job"])).toBe(0);
    await threadCommand(deps, ["telegram", "rename", ...at, "--name", "Job 2"]);
    await threadCommand(deps, ["telegram", "close", ...at]);
    await threadCommand(deps, ["telegram", "reopen", ...at]);
    const topic = { chat_id: "-100", message_thread_id: 31 };
    expect(seen(http)).toEqual([
      ["POST", "createForumTopic", { chat_id: "-100", name: "Job" }],
      ["POST", "editForumTopic", { ...topic, name: "Job 2" }],
      ["POST", "closeForumTopic", topic],
      ["POST", "reopenForumTopic", topic],
    ]);
    expect(lines).toEqual(["THREAD create telegram:-100/31", "THREAD rename 31", "THREAD close 31", "THREAD reopen 31"]);
  });

  test("telegram: a ref as inbound prints it names the topic, a ref without a topic is refused", async () => {
    const { deps, http, lines } = setup(() => ({ body: { ok: true, result: true } }));
    await threadCommand(deps, ["telegram", "close", "--to", "-100", "--thread", "-100:31"]);
    expect(seen(http)).toEqual([["POST", "closeForumTopic", { chat_id: "-100", message_thread_id: 31 }]]);
    expect(lines).toEqual(["THREAD close -100:31"]);
    await expect(threadCommand(deps, ["telegram", "close", "--to", "-100", "--thread", "-100"])).rejects.toThrow("names no thread");
  });

  test("discord: a public thread in the channel; close and reopen set archived", async () => {
    const { deps, http, lines } = setup(() => ({ body: { id: "T9" } }));
    const at = ["--to", "C", "--thread", "T9"];
    await threadCommand(deps, ["discord", "create", "--to", "C", "--name", "Job"]);
    await threadCommand(deps, ["discord", "rename", ...at, "--name", "Job 2"]);
    await threadCommand(deps, ["discord", "close", ...at]);
    await threadCommand(deps, ["discord", "reopen", ...at]);
    expect(seen(http)).toEqual([
      ["POST", "v10/channels/C/threads", { name: "Job", type: 11 }],
      ["PATCH", "v10/channels/T9", { name: "Job 2" }],
      ["PATCH", "v10/channels/T9", { archived: true }],
      ["PATCH", "v10/channels/T9", { archived: false }],
    ]);
    expect(lines[0]).toBe("THREAD create discord:C/T9");
  });

  test("what is missing or unknown is refused before any request", async () => {
    const { deps, http } = setup(() => ({ body: {} }));
    await expect(threadCommand(deps, ["telegram", "create", "--to", "1"])).rejects.toThrow("--name is required");
    await expect(threadCommand(deps, ["telegram", "close", "--to", "1"])).rejects.toThrow("--thread is required");
    await expect(threadCommand(deps, ["discord", "delete", "--to", "1"])).rejects.toThrow('unknown action "delete"');
    await expect(threadCommand(deps, ["slack", "create", "--to", "1", "--name", "x"])).rejects.toThrow("slack");
    expect(http.requests).toEqual([]);
  });
});

test("a blank text is refused before any request", async () => {
  const { deps, http } = setup(() => ({ body: {} }));
  for (const blank of [" ", "\n\t", "\u00a0"]) {
    await expect(sendCommand(deps, ["telegram", "--to", "1", "--text", blank])).rejects.toThrow("send: --text is blank");
    await expect(replyCommand(deps, ["--thread", "telegram:1", "--text", blank])).rejects.toThrow("reply: --text is blank");
    await expect(threadDoneCommand(deps, ["--thread", "telegram:1", "--text", blank])).rejects.toThrow("--text is blank");
  }
  expect(http.requests).toEqual([]);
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

  test("a hook that ends well without any text is an error", async () => {
    for (const out of ["", " \n\n"]) {
      const { deps, lines } = setup(() => ({ body: {} }), { code: 0, out, err: "" });
      await expect(transcribeCommand(deps, ["/a.ogg"], ["stt", "{file}"])).rejects.toThrow("no text");
      expect(lines).toEqual([]);
    }
  });

  test("--telegram fetches the voice file by its id and hands the saved file to the hook", async () => {
    const { deps, http, lines, ran } = setup(
      (url) =>
        url.endsWith("/getFile")
          ? { body: { ok: true, result: { file_unique_id: "AgAD_x", file_path: "voice/file_12.oga" } } }
          : { body: "OggS-bytes" },
      { code: 0, out: "call me back\n", err: "" },
    );
    expect(await transcribeCommand(deps, ["--telegram", "FILE1"], ["stt", "{file}"])).toBe(0);
    expect(bodyOf(http)).toEqual({ file_id: "FILE1" });
    expect(http.requests[1]?.url).toBe("https://api.telegram.org/file/botTG/voice/file_12.oga");
    const saved = join(dir, "voice", "AgAD_x.oga");
    expect(ran).toEqual([["stt", saved]]);
    expect(readFileSync(saved, "utf8")).toBe("OggS-bytes");
    expect(lines).toEqual(["call me back"]);
  });

  test("--telegram surfaces what Telegram says and runs no hook", async () => {
    const { deps, ran } = setup(() => ({ status: 400, body: { ok: false, description: "file is too big" } }));
    await expect(transcribeCommand(deps, ["--telegram", "F"], ["stt", "{file}"])).rejects.toThrow("file is too big");
    expect(ran).toEqual([]);
  });
});

describe("fetch", () => {
  test("saves the file for the owner only and prints where", async () => {
    const { deps, http, lines } = setup((url) =>
      url.endsWith("/getFile")
        ? { body: { ok: true, result: { file_unique_id: "AQ/x", file_path: "photos/file_3.jpg" } } }
        : { body: "JPEG-bytes" },
    );
    expect(await fetchCommand(deps, ["--telegram", "BIG"])).toBe(0);
    expect(bodyOf(http)).toEqual({ file_id: "BIG" });
    const saved = join(dir, "files", "AQ_x.jpg");
    expect(lines).toEqual([`FETCHED ${saved}`]);
    expect(readFileSync(saved, "utf8")).toBe("JPEG-bytes");
    expect(statSync(saved).mode & 0o777).toBe(0o600);
  });

  test("needs an id and passes on what Telegram says", async () => {
    const { deps, lines } = setup(() => ({ status: 400, body: { ok: false, description: "file is too big" } }));
    await expect(fetchCommand(deps, [])).rejects.toThrow("fetch: --telegram is required");
    await expect(fetchCommand(deps, ["--telegram", "F"])).rejects.toThrow("file is too big");
    expect(lines).toEqual([]);
  });
});

describe("API addresses", () => {
  const redirected = (route: (url: string) => FakeRoute, urls: Record<string, string>) => {
    const made = setup(route);
    return { ...made, deps: { ...made.deps, env: (name: string) => urls[name] ?? TOKENS[name] } };
  };

  test("REZONG_<PLATFORM>_API_URL replaces the address, with or without a slash at the end", async () => {
    const slack = redirected(() => ({ body: { ok: true, ts: "1.2" } }), { SLACK_API_URL: "http://localhost:9/api/" });
    await sendCommand(slack.deps, ["slack", "--to", "C1", "--text", "hi"]);
    expect(slack.http.requests[0]?.url).toBe("http://localhost:9/api/chat.postMessage");

    const discord = redirected(() => ({ body: { id: "5" } }), { DISCORD_API_URL: "http://localhost:9/d" });
    await sendCommand(discord.deps, ["discord", "--to", "C", "--text", "hi"]);
    expect(discord.http.requests[0]?.url).toBe("http://localhost:9/d/channels/C/messages");
  });

  test("Telegram calls and file downloads both follow it", async () => {
    const { deps, http } = redirected(
      (url) => (url.endsWith("/getFile") ? { body: { ok: true, result: { file_path: "voice/a.oga" } } } : { body: "x" }),
      { TELEGRAM_API_URL: "http://localhost:9" },
    );
    await expect(transcribeCommand(deps, ["--telegram", "F"], ["stt", "{file}"])).rejects.toThrow("no text");
    expect(http.requests.map(({ url }) => url)).toEqual([
      "http://localhost:9/botTG/getFile",
      "http://localhost:9/file/botTG/voice/a.oga",
    ]);
  });

  test("an address that is not http(s) is refused; an empty one counts as not set", async () => {
    const bad = redirected(() => ({ body: {} }), { SLACK_API_URL: "localhost:9" });
    await expect(sendCommand(bad.deps, ["slack", "--to", "C1", "--text", "x"])).rejects.toThrow("REZONG_SLACK_API_URL");
    expect(bad.http.requests).toEqual([]);
    const empty = redirected(() => ({ body: { ok: true, ts: "1" } }), { SLACK_API_URL: "" });
    await sendCommand(empty.deps, ["slack", "--to", "C1", "--text", "x"]);
    expect(empty.http.requests[0]?.url).toBe("https://slack.com/api/chat.postMessage");
  });
});
