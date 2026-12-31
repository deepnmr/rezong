import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultConfig, type RezongConfig } from "../src/config.ts";
import { replyCommand, sendCommand, type MessengerDeps } from "../src/messenger/commands.ts";
import { inboundCommand } from "../src/messenger/inbound.ts";
import { Ledger } from "../src/messenger/ledger.ts";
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

describe("inbound slack", () => {
  type Msg = { ts: string; user?: string; text?: string; thread_ts?: string; [field: string]: unknown };
  const at = (second: number): string => `17000000${String(second).padStart(2, "0")}.000100`;
  const say = (second: number, user: string, text: string, more: object = {}): Msg => ({ ts: at(second), user, text, ...more });
  const owner = { slack: { owners: ["U7"], channels: ["C1"] } };

  /** Slack's own rules: history newest first without thread replies, replies with the opening message first, both in pages. */
  const slackWorld = (self = "UBOT") => {
    const messages: Record<string, Msg[]> = { C1: [] };
    let clock = 0;
    const paged = (found: Msg[], cursor: string | null): FakeRoute => {
      const from = Number(cursor ?? 0);
      const next = from + 2 < found.length ? String(from + 2) : "";
      return { body: { ok: true, messages: found.slice(from, from + 2), response_metadata: { next_cursor: next } } };
    };
    const route = (url: string, init: { body?: string }): FakeRoute => {
      const method = url.split("/").at(-1);
      if (method === "auth.test") return { body: { ok: true, user_id: self } };
      if (method === "chat.postMessage") {
        const { channel, text, thread_ts } = JSON.parse(init.body ?? "") as { channel: string; text: string; thread_ts?: string };
        const id = channel === "#general" ? "C1" : channel;
        const made = say(++clock, self, text, { bot_id: "B1", ...(thread_ts !== undefined ? { thread_ts } : {}) });
        (messages[id] ??= []).push(made);
        return { body: { ok: true, channel: id, ts: made.ts } };
      }
      const form = new URLSearchParams(init.body);
      const all = messages[form.get("channel") ?? ""];
      if (all === undefined) return { body: { ok: false, error: "not_in_channel" } };
      const isNew = ({ ts }: Msg) => ts > (form.get("oldest") ?? "");
      const isRoot = ({ ts, thread_ts, subtype }: Msg) => thread_ts === undefined || thread_ts === ts || subtype === "thread_broadcast";
      if (method === "conversations.history") {
        const found = all.filter((message) => isRoot(message) && isNew(message)).reverse();
        return form.get("limit") === "1" ? { body: { ok: true, messages: found.slice(0, 1) } } : paged(found, form.get("cursor"));
      }
      const root = form.get("ts");
      const opening = all.filter(({ ts }) => ts === root);
      return paged([...opening, ...all.filter((message) => message.thread_ts === root && message.ts !== root && isNew(message))], form.get("cursor"));
    };
    return { route, messages: messages["C1"] as Msg[], tick: (second: number) => (clock = second), all: messages };
  };
  const post = (deps: MessengerDeps, ...args: string[]) => sendCommand(deps, ["slack", "--text", "ok", ...args]);

  test("new messages of the owner in the channel, oldest first; each names the thread an answer opens", async () => {
    const world = slackWorld();
    world.messages.push(say(1, "U7", "old"));
    const { run } = setup(world.route, owner);
    expect(await run("slack")).toEqual([`INBOUND_START slack:C1 after=${at(1)}`]);
    world.messages.push(say(2, "U7", "a &lt;b&gt; &amp;amp;"), say(3, "U9", "stranger"), say(4, "U7", "", { files: [{}], subtype: "file_share" }));
    expect(await run("slack")).toEqual([
      `INBOUND slack mid=${at(2)} thread=slack:C1/${at(2)} | "a <b> &amp;"`,
      "INBOUND_SKIP from U9 is not owner",
      `INBOUND slack mid=${at(4)} thread=slack:C1/${at(4)} | "<media>"`,
    ]);
    expect(await run("slack")).toEqual([]);
  });

  test("replies are read in the threads rezong wrote into, by whichever command, and in no others", async () => {
    const world = slackWorld();
    world.messages.push(say(1, "U7", "old one"), say(2, "U7", "other old one"));
    const { run, deps } = setup(world.route, owner);
    await run("slack");
    world.tick(10);
    await post(deps, "--to", "C1", "--thread", at(1));
    await replyCommand(deps, ["--thread", "slack:C2/1600000000.000100", "--text", "in a channel that is not watched"]);
    await post(deps, "--to", "#general"); // opens a thread of its own, at 13, under the channel's real id
    world.messages.push(
      say(20, "U7", "go on", { thread_ts: at(1) }),
      say(21, "U7", "not ours", { thread_ts: at(2) }),
      say(22, "U7", "under yours", { thread_ts: at(13) }),
    );
    world.all["C2"]?.push(say(23, "U7", "there too", { thread_ts: "1600000000.000100" }));
    expect((await run("slack")).sort()).toEqual([
      `INBOUND slack mid=${at(20)} thread=slack:C1/${at(1)} | "go on"`,
      `INBOUND slack mid=${at(22)} thread=slack:C1/${at(13)} | "under yours"`,
      `INBOUND slack mid=${at(23)} thread=slack:C2/1600000000.000100 | "there too"`,
    ]);
    expect(await run("slack")).toEqual([]);
  });

  test("a receiver that keeps running learns of a thread written into meanwhile, and does not forget it", async () => {
    const world = slackWorld();
    world.messages.push(say(1, "U7", "old"));
    const { deps, lines, config, run } = setup(world.route, owner);
    let pass = 0;
    const clock = {
      now: () => 1_700_000_000_000,
      sleep: async () => {
        pass++;
        if (pass === 1) {
          world.tick(10);
          await post(deps, "--to", "C1", "--thread", at(1)); // another process, on its own ledger
          world.messages.push(say(20, "U7", "new in channel"), say(21, "U7", "reply", { thread_ts: at(1) }));
        }
        if (pass === 3) throw new Error("end of test");
      },
    };
    await expect(inboundCommand({ ...deps, clock }, ["slack", "--loop"], config)).rejects.toThrow("end of test");
    expect(lines.filter((line) => line.startsWith("INBOUND slack")).length).toBe(2);
    world.messages.push(say(30, "U7", "later reply", { thread_ts: at(1) }));
    expect(await run("slack")).toEqual([`INBOUND slack mid=${at(30)} thread=slack:C1/${at(1)} | "later reply"`]);
  });

  test("a reply the owner wrote before the first answer in a new thread is not lost", async () => {
    const world = slackWorld();
    const { run, deps } = setup(world.route, owner);
    await run("slack");
    world.messages.push(say(1, "U7", "do it"));
    await run("slack");
    world.messages.push(say(2, "U7", "and hurry", { thread_ts: at(1) }));
    world.tick(5);
    await post(deps, "--to", "C1", "--thread", at(1));
    expect(await run("slack")).toEqual([`INBOUND slack mid=${at(2)} thread=slack:C1/${at(1)} | "and hurry"`]);
  });

  test("a reply also sent to the channel is told once, as part of its thread", async () => {
    const world = slackWorld();
    world.messages.push(say(1, "U7", "old"), say(2, "U7", "older thread"));
    const { run, deps } = setup(world.route, owner);
    await run("slack");
    world.tick(5);
    await post(deps, "--to", "C1", "--thread", at(1));
    world.messages.push(
      say(20, "U7", "both", { thread_ts: at(1), subtype: "thread_broadcast" }),
      say(21, "U7", "unfollowed", { thread_ts: at(2), subtype: "thread_broadcast" }),
    );
    expect((await run("slack")).sort()).toEqual([
      `INBOUND slack mid=${at(20)} thread=slack:C1/${at(1)} | "both"`,
      `INBOUND slack mid=${at(21)} thread=slack:C1/${at(2)} | "unfollowed"`,
    ]);
    expect(await run("slack")).toEqual([]);
  });

  test("bots and its own account are left out; notices and messages without a sender are told as skipped", async () => {
    const world = slackWorld("U5");
    const { run } = setup(world.route, { slack: { owners: ["U7"], channels: ["C1"] } });
    await run("slack");
    world.messages.push(
      say(1, "U7", "by an app", { bot_id: "B2" }),
      say(2, "U5", "mine"),
      say(3, "U7", "joined", { subtype: "channel_join" }),
      { ts: at(4), text: "who?" },
    );
    expect(await run("slack")).toEqual([
      `INBOUND_SKIP slack mid=${at(3)} is a notice (channel_join)`,
      "INBOUND_SKIP from unknown is not owner",
    ]);
  });

  test("a token of the owner's own account is refused: what rezong writes would come back as an order", async () => {
    const { deps, config, lines } = setup(slackWorld("U7").route, owner);
    await expect(inboundCommand(deps, ["slack"], config)).rejects.toThrow("the owner's own account");
    expect(lines).toEqual([]);
  });

  test("the position is saved after the lines are out", async () => {
    const world = slackWorld();
    const { run, deps, config } = setup(world.route, owner);
    await run("slack");
    world.messages.push(say(1, "U7", "important"));
    const dying = { ...deps, print: (line: string) => { if (line.startsWith("INBOUND slack")) throw new Error("killed"); } };
    await inboundCommand(dying, ["slack"], config);
    expect(await run("slack")).toEqual([`INBOUND slack mid=${at(1)} thread=slack:C1/${at(1)} | "important"`]);
  });

  test("a channel the bot is not in is an error line, and the threads are still read", async () => {
    const world = slackWorld();
    world.messages.push(say(1, "U7", "old"));
    const { run, deps } = setup(world.route, { slack: { owners: ["U7"], channels: ["C404"] } });
    world.tick(5);
    await post(deps, "--to", "C1", "--thread", at(1));
    world.messages.push(say(20, "U7", "reply", { thread_ts: at(1) }));
    expect((await run("slack")).sort()).toEqual([
      `INBOUND slack mid=${at(20)} thread=slack:C1/${at(1)} | "reply"`,
      "INBOUND_ERROR slack:C404 slack conversations.history: not_in_channel",
    ]);
  });

  test("a sent message stays sent when the thread cannot be noted", async () => {
    const { deps, lines } = setup(slackWorld().route, owner);
    writeFileSync(join(root, "a-file"), "");
    await post({ ...deps, stateDir: join(root, "a-file") }, "--to", "C1");
    expect(lines[0]).toStartWith("LEDGER_FAIL ");
    expect(lines[1]).toBe(`SENT ${at(1)}`);
  });

  test("with --loop, threads quiet for a day are asked in turn, so many of them do not slow down the rest", async () => {
    const { deps, http, config } = setup(slackWorld().route, owner);
    const ledger = new Ledger(deps.stateDir, "slack");
    const now = deps.clock.now();
    for (let second = 10; second < 22; second++) ledger.joined("C1", at(second), at(second), now - 25 * 60 * 60_000);
    ledger.joined("C1", at(30), at(30), now - 60_000);
    ledger.joined("C1", at(31), at(31), now - 15 * 24 * 60 * 60_000);
    const asked: string[][] = [];
    const gaps: number[] = [];
    const clock = {
      now: () => now,
      sleep: async (ms: number) => {
        gaps.push(ms);
        const reads = http.requests.splice(0).filter(({ url }) => url.endsWith("conversations.replies"));
        asked.push(reads.map(({ body }) => new URLSearchParams(body).get("ts") ?? ""));
        if (asked.length === 3) throw new Error("end of test");
      },
    };
    await expect(inboundCommand({ ...deps, clock }, ["slack", "--loop"], config)).rejects.toThrow("end of test");
    expect(asked.every((round) => round.length <= 6 && round.includes(at(30)))).toBe(true);
    expect([...new Set(asked.flat())].sort()).toEqual([...Array.from({ length: 12 }, (_, i) => at(10 + i)), at(30)]);
    expect(Math.max(...gaps)).toBeLessThan(12_000);
  });

  test("an uploaded file makes its thread followed as well; an edit does not", async () => {
    const world = slackWorld();
    world.messages.push(say(1, "U7", "old"));
    const upload = (url: string, init: { body?: string }): FakeRoute => {
      if (url.endsWith("files.getUploadURLExternal")) return { body: { ok: true, upload_url: "https://f/x", file_id: "F" } };
      if (url === "https://f/x" || url.endsWith("files.completeUploadExternal")) return { body: { ok: true } };
      if (url.endsWith("chat.update")) return { body: { ok: true, channel: "C1", ts: at(1) } };
      return world.route(url, init);
    };
    const { run, deps } = setup(upload, owner);
    await run("slack");
    const file = join(root, "plot.png");
    writeFileSync(file, "PNG");
    await sendCommand(deps, ["slack", "--to", "C1", "--text", "x", "--edit", at(1)]);
    world.messages.push(say(10, "U7", "before", { thread_ts: at(1) }));
    expect(await run("slack")).toEqual([]);
    deps.clock.sleep(15_000);
    await sendCommand(deps, ["slack", "--to", "C1", "--thread", at(1), "--file", file]);
    world.messages.push(say(20, "U7", "nice plot", { thread_ts: at(1) }));
    expect(await run("slack")).toEqual([`INBOUND slack mid=${at(20)} thread=slack:C1/${at(1)} | "nice plot"`]);
  });
});
