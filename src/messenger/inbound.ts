// The `inbound` command: who is listened to and where comes from the config, the reading from each platform's module.

import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { parseCommand } from "../args.ts";
import type { InboundSource, RezongConfig } from "../config.ts";
import { onlyLoop } from "../loop.ts";
import { UsageError } from "../usage.ts";
import { apiOf, discordOf, numeric, required, slackOf, tokenOf, type MessengerDeps } from "./commands.ts";
import { discordInbound } from "./inbound-discord.ts";
import { slackInbound } from "./inbound-slack.ts";
import { Ledger } from "./ledger.ts";
import { inboundLoop, TELEGRAM_API, type TgGate } from "./telegram.ts";
import { parseThreadRef, type Platform, type ThreadRef } from "./thread-ref.ts";

const USER_ID: Record<Platform, RegExp> = { telegram: /^[1-9]\d*$/, slack: /^[UW][A-Z0-9]+$/, discord: /^[1-9]\d*$/ };

const ownersOf = (platform: Platform, owners: readonly string[]): readonly string[] => {
  if (owners.length === 0) throw new UsageError(`inbound: no owner: set inbound.${platform}.owners in the config`);
  for (const id of owners)
    if (!USER_ID[platform].test(id)) throw new UsageError(`inbound: "${id}" is not a ${platform} user id`);
  return owners;
};

/** A channel of the config: an id, or a whole ref of this platform. */
const placeOf = (platform: Platform, entry: string): ThreadRef => {
  const ref = parseThreadRef(entry.includes(":") ? entry : `${platform}:${entry}`);
  if (ref.platform !== platform) throw new UsageError(`inbound: ${entry} is not on ${platform}`);
  return ref;
};

const placesOf = (platform: Platform, channels: readonly string[]): ThreadRef[] => {
  if (channels.length === 0) throw new UsageError(`inbound: no channel: set inbound.${platform}.channels in the config`);
  return channels.map((entry) => placeOf(platform, entry));
};

/** `REZONG_TELEGRAM_OWNER_ID`, `_GROUP_ID` and `_TOPIC_ID` name one of each and win over the config. */
const telegramGate = (deps: MessengerDeps, source: InboundSource): TgGate => {
  const owner = deps.env("TELEGRAM_OWNER_ID") || undefined;
  const owners = ownersOf("telegram", owner !== undefined ? [owner] : source.owners).map(Number);
  const group = deps.env("TELEGRAM_GROUP_ID") || undefined;
  const topic = deps.env("TELEGRAM_TOPIC_ID") || undefined;
  if (group !== undefined || topic !== undefined) {
    const place = {
      ...(group !== undefined ? { chat: numeric("inbound: TELEGRAM_GROUP_ID", group) } : {}),
      ...(topic !== undefined ? { topic: numeric("inbound: TELEGRAM_TOPIC_ID", topic) } : {}),
    };
    return { owners, places: [place] };
  }
  const places = source.channels.map((entry) => {
    const { channel, thread } = placeOf("telegram", entry);
    return { chat: Number(channel), ...(thread !== undefined ? { topic: Number(thread) } : {}) };
  });
  return { owners, places };
};

/** `inbound <platform> [--loop]`: prints what the owners write, one `INBOUND` line per message. */
export const inboundCommand = async (
  deps: MessengerDeps,
  args: readonly string[],
  sources: RezongConfig["inbound"],
): Promise<number> => {
  const platform = required(deps, args[0], "inbound: <platform>");
  const { values } = parseCommand({
    args: args.slice(1),
    options: { loop: { type: "boolean" } },
    allowPositionals: true,
  });
  const once = values.loop !== true;
  const begin = (): void => {
    if (!once) onlyLoop(deps.stateDir, `inbound-${platform}`);
  };
  if (platform === "telegram") {
    const token = tokenOf(deps, "inbound", "TELEGRAM_TOKEN");
    const gate = telegramGate(deps, sources.telegram);
    const api = apiOf(deps, "TELEGRAM", TELEGRAM_API);
    await mkdir(deps.stateDir, { recursive: true });
    begin();
    await inboundLoop(deps.http, deps.clock, token, gate, join(deps.stateDir, "telegram-offset"), deps.print, { once, api });
    return 0;
  }
  if (platform === "discord") {
    const owners = ownersOf(platform, sources.discord.owners);
    const places = placesOf(platform, sources.discord.channels);
    const discord = discordOf(deps, "inbound");
    const ledger = new Ledger(deps.stateDir, platform);
    begin();
    await discordInbound({ discord, ledger, clock: deps.clock, print: deps.print }, owners, places, once);
    return 0;
  }
  if (platform === "slack") {
    const owners = ownersOf(platform, sources.slack.owners);
    const places = placesOf(platform, sources.slack.channels);
    if (places.some(({ thread }) => thread !== undefined))
      throw new UsageError("inbound: inbound.slack.channels takes channels only; threads rezong writes into are followed by themselves");
    const slack = slackOf(deps, "inbound");
    const ledger = new Ledger(deps.stateDir, platform);
    begin();
    await slackInbound({ slack, ledger, clock: deps.clock, print: deps.print }, owners, places, once);
    return 0;
  }
  throw new UsageError(`inbound: unknown platform "${platform}"\n${deps.usage}`);
};
