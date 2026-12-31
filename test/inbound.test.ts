import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultConfig, type RezongConfig } from "../src/config.ts";
import type { MessengerDeps } from "../src/messenger/commands.ts";
import { inboundCommand } from "../src/messenger/inbound.ts";
import { fakeClock, fakeFetch, type FakeRoute } from "./fakes.ts";

const root = mkdtempSync(join(tmpdir(), "rezong-in-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let folders = 0;

type Sources = RezongConfig["inbound"];

/** One `inbound` process after another on the same state folder; each `run` is one pass. */
const setup = (
  route: (url: string, init: { method: string; body?: string }) => FakeRoute,
  sources: Partial<Sources> = {},
  env: Record<string, string> = {},
) => {
  const http = fakeFetch(route);
  const lines: string[] = [];
  const deps: MessengerDeps = {
    http,
    clock: fakeClock(1_700_000_000_000),
    run: async () => ({ code: 1, out: "", err: "" }),
    env: (name) => ({ TELEGRAM_TOKEN: "TG", SLACK_TOKEN: "xoxb", DISCORD_TOKEN: "DC", ...env })[name],
    print: (line) => lines.push(line),
    usage: "usage: rezong inbound",
    stateDir: join(root, String(folders++)),
  };
  const config = { ...defaultConfig("/h").inbound, ...sources };
  const run = async (platform: string): Promise<string[]> => {
    lines.length = 0;
    expect(await inboundCommand(deps, [platform], config)).toBe(0);
    return [...lines];
  };
  return { deps, http, lines, config, run };
};

describe("inbound telegram", () => {
  const messages = [
    { message_id: 1, from: { id: 77 }, chat: { id: -1 }, text: "a" },
    { message_id: 2, from: { id: 78 }, chat: { id: -2 }, message_thread_id: 5, is_topic_message: true, text: "b" },
    { message_id: 3, from: { id: 77 }, chat: { id: -2 }, message_thread_id: 6, is_topic_message: true, text: "c" },
    { message_id: 4, from: { id: 79 }, chat: { id: -1 }, text: "d" },
    { message_id: 5, from: { id: 77 }, chat: { id: -3 }, text: "e" },
  ];
  const updates = () => ({ body: { ok: true, result: messages.map((message, update_id) => ({ update_id, message })) } });

  test("takes several owners, chats and topics from the config", async () => {
    const { run } = setup(updates, { telegram: { owners: ["77", "78"], channels: ["-1", "-2/5"] } });
    expect(await run("telegram")).toEqual([
      'INBOUND telegram mid=1 thread=telegram:-1 | "a"',
      'INBOUND telegram mid=2 thread=telegram:-2/5 | "b"',
      "INBOUND_SKIP telegram:-2/6 is not one of the channels",
      "INBOUND_SKIP from 79 is not owner",
      "INBOUND_SKIP telegram:-3 is not one of the channels",
    ]);
  });

  test("the variables of older installs still work, and win over the file", async () => {
    const env = { TELEGRAM_OWNER_ID: "78", TELEGRAM_GROUP_ID: "-2", TELEGRAM_TOPIC_ID: "5" };
    const { run } = setup(updates, { telegram: { owners: ["77"], channels: ["-1"] } }, env);
    expect((await run("telegram")).filter((line) => line.startsWith("INBOUND "))).toEqual([
      'INBOUND telegram mid=2 thread=telegram:-2/5 | "b"',
    ]);
  });
});

describe("inbound refuses to start", () => {
  const refused = async (what: string, platform: string, sources: Partial<Sources>, env: Record<string, string> = {}) => {
    const { deps, http, config } = setup(() => ({ body: {} }), sources, env);
    await expect(inboundCommand(deps, [platform], config)).rejects.toThrow(what);
    expect(http.requests).toEqual([]);
  };

  test("without an owner, or with one that is no id", async () => {
    await refused("inbound.telegram.owners", "telegram", {});
    await refused('"@li" is not a telegram user id', "telegram", { telegram: { owners: ["@li"], channels: [] } });
    await refused('"me" is not a telegram user id', "telegram", {}, { TELEGRAM_OWNER_ID: "me" });
  });

  test("with a channel of another shape or platform, without a token, or for an unknown platform", async () => {
    await refused("not a thread", "telegram", { telegram: { owners: ["7"], channels: ["general"] } });
    await refused("slack:C1", "telegram", { telegram: { owners: ["7"], channels: ["slack:C1"] } });
    await refused("REZONG_TELEGRAM_TOKEN", "telegram", { telegram: { owners: ["7"], channels: [] } }, { TELEGRAM_TOKEN: "" });
    await refused('"irc"', "irc", {});
    await refused("inbound.discord.channels", "discord", { discord: { owners: ["7"], channels: [] } });
  });
});

describe("inbound discord", () => {
  type Msg = { id: string; author?: { id: string; bot?: boolean }; [field: string]: unknown };
  const from = (id: string, author: string, content: string, more: object = {}): Msg => ({ id, author: { id: author }, content, type: 0, ...more });

  /** Discord's own rules: newest first, `after` is exclusive and counts up, `limit` at most 100. */
  const server = (channels: Record<string, Msg[]>) => (url: string): FakeRoute => {
    const { pathname, searchParams } = new URL(url);
    const messages = channels[pathname.split("/")[4] ?? ""];
    if (messages === undefined) return { status: 403, body: { message: "Missing Access" } };
    const after = searchParams.get("after");
    const limit = Number(searchParams.get("limit"));
    const sorted = [...messages].sort((left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : 1));
    const page = after === null ? sorted.slice(-limit) : sorted.filter(({ id }) => BigInt(id) > BigInt(after)).slice(0, limit);
    return { body: page.reverse() };
  };
  const owner = { discord: { owners: ["7", "8"], channels: ["50"] } };

  test("the first run only takes the position; then new messages of the owners come, oldest first", async () => {
    const messages = [from("998", "7", "old"), from("999", "7", "older order")];
    const { run, http } = setup(server({ "50": messages }), owner);
    expect(await run("discord")).toEqual(["INBOUND_START discord:50 after=999"]);
    expect(http.requests[0]).toEqual({ url: "https://discord.com/api/v10/channels/50/messages?limit=1", method: "GET" });
    messages.push(from("1000", "7", "one\ntwo"), from("1001", "9", "stranger"), from("1002", "8", "three"));
    expect(await run("discord")).toEqual([
      'INBOUND discord mid=1000 thread=discord:50 | "one\\ntwo"',
      "INBOUND_SKIP from 9 is not owner",
      'INBOUND discord mid=1002 thread=discord:50 | "three"',
    ]);
    expect(await run("discord")).toEqual([]);
  });

  test("an empty channel starts at the beginning, so its first message is not lost", async () => {
    const messages: Msg[] = [];
    const { run } = setup(server({ "50": messages }), owner);
    expect(await run("discord")).toEqual(["INBOUND_START discord:50 after=0"]);
    messages.push(from("10", "7", "hi"));
    expect(await run("discord")).toEqual(['INBOUND discord mid=10 thread=discord:50 | "hi"']);
  });

  test("bots, webhooks and notices of Discord itself are left out, even in the owner's name", async () => {
    const messages: Msg[] = [];
    const { run } = setup(server({ "50": messages }), owner);
    await run("discord");
    messages.push(
      from("1", "7", "own", { author: { id: "7", bot: true } }),
      from("2", "7", "hook", { webhook_id: "3" }),
      from("3", "7", "a thread's name", { type: 18 }),
    );
    expect(await run("discord")).toEqual(["INBOUND_SKIP discord mid=3 is a notice of type 18"]);
  });

  test("a reply brings its original, a forward says so, a file without text is <media>", async () => {
    const messages: Msg[] = [];
    const { run } = setup(server({ "50": messages }), owner);
    await run("discord");
    messages.push(
      from("5", "7", "yes", { type: 19, message_reference: { message_id: "4" }, referenced_message: from("4", "9", "deploy?") }),
      from("6", "7", "and?", { type: 19, message_reference: { message_id: "3" }, referenced_message: null }),
      from("7", "7", "", { message_reference: { type: 1, channel_id: "60" }, message_snapshots: [{ message: { content: "do x" } }] }),
      from("8", "7", ""),
    );
    expect(await run("discord")).toEqual([
      'INBOUND_REPLY discord mid=5 reply=4 from=9 | "deploy?"',
      'INBOUND discord mid=5 thread=discord:50 reply=4 | "yes"',
      'INBOUND_REPLY discord mid=6 reply=3 from=unknown | "<unavailable>"',
      'INBOUND discord mid=6 thread=discord:50 reply=3 | "and?"',
      'INBOUND discord mid=7 thread=discord:50 forward=channel:60 | "do x"',
      'INBOUND discord mid=8 thread=discord:50 | "<media>"',
    ]);
  });

  test("the position is saved after the lines are out: a crash in between repeats, never loses", async () => {
    const messages: Msg[] = [];
    const { run, deps, config } = setup(server({ "50": messages }), owner);
    await run("discord");
    messages.push(from("1", "7", "important"));
    const dying = { ...deps, print: (line: string) => { if (line.startsWith("INBOUND discord")) throw new Error("killed"); } };
    await inboundCommand(dying, ["discord"], config);
    expect(await run("discord")).toEqual(['INBOUND discord mid=1 thread=discord:50 | "important"']);
  });

  test("more than a page is read to the end, in order", async () => {
    const messages: Msg[] = [];
    const { run } = setup(server({ "50": messages }), owner);
    await run("discord");
    for (let id = 1; id <= 250; id++) messages.push(from(String(id), "7", String(id)));
    const lines = await run("discord");
    expect(lines.map((line) => / \| "(\d+)"$/.exec(line)?.[1])).toEqual(messages.map(({ id }) => id));
  });

  test("a channel that fails does not stop the others; a thread of the config is read as its own channel", async () => {
    const messages: Msg[] = [];
    const sources = { discord: { owners: ["7"], channels: ["404", "50/51"] } };
    const { run } = setup(server({ "51": messages }), sources);
    await run("discord");
    messages.push(from("1", "7", "in the thread"));
    const lines = await run("discord");
    expect(lines[0]).toStartWith("INBOUND_ERROR discord:404 ");
    expect(lines[1]).toBe('INBOUND discord mid=1 thread=discord:50/51 | "in the thread"');
  });

  test("with --loop the same error in a row is one line, and it goes on after it", async () => {
    let pass = 0;
    const { deps, lines, config } = setup(() => (pass < 3 ? { status: 403, body: "no" } : { body: [] }), owner);
    const clock = {
      now: () => 0,
      sleep: async () => {
        if (++pass === 5) throw new Error("end of test");
      },
    };
    await expect(inboundCommand({ ...deps, clock }, ["discord", "--loop"], config)).rejects.toThrow("end of test");
    expect(lines.map((line) => line.split(" ")[0])).toEqual(["INBOUND_ERROR", "INBOUND_START"]);
  });
});
