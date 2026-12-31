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
  });
});
