import type { Clock } from "../types.ts";
import type { Discord, DiscordMessage } from "./discord.ts";
import type { Ledger } from "./ledger.ts";
import { oneLine } from "./lines.ts";
import { pollLoop, readPlace } from "./poll.ts";
import { formatThreadRef, type ThreadRef } from "./thread-ref.ts";

const GAP_MS = 5000;

const NORMAL = 0;
const REPLY = 19;
/** `message_reference.type` of a forwarded message. */
const FORWARD = 1;

const textOf = (message: DiscordMessage): string => message.content || "<media>";

const linesOf = (message: DiscordMessage, thread: string, owners: readonly string[]): string[] => {
  const { id, author, type = NORMAL, message_reference: reference } = message;
  const mid = `discord mid=${id}`;
  if (author?.bot === true || message.webhook_id !== undefined) return [];
  if (author === undefined || !owners.includes(author.id)) return [`INBOUND_SKIP from ${author?.id ?? "unknown"} is not owner`];
  // Joining, pinning or opening a thread is told in the name of whoever did it, and a thread's name is no request.
  if (type !== NORMAL && type !== REPLY) return [`INBOUND_SKIP ${mid} is a notice of type ${type}`];
  if (reference?.type === FORWARD) {
    const text = message.message_snapshots?.[0]?.message.content || "<media>";
    return [`INBOUND ${mid} thread=${thread} forward=channel:${reference.channel_id ?? "unknown"} | ${oneLine(text)}`];
  }
  if (type !== REPLY) return [`INBOUND ${mid} thread=${thread} | ${oneLine(textOf(message))}`];
  const target = `reply=${reference?.message_id ?? "unknown"}`;
  const original = message.referenced_message ?? undefined;
  return [
    `INBOUND_REPLY ${mid} ${target} from=${original?.author?.id ?? "unknown"} | ${oneLine(original ? textOf(original) : "<unavailable>")}`,
    `INBOUND ${mid} thread=${thread} ${target} | ${oneLine(textOf(message))}`,
  ];
};

/** Reads the given channels and threads over REST; a thread is a channel of its own there. */
export const discordInbound = async (
  deps: { discord: Discord; ledger: Ledger; clock: Clock; print: (line: string) => void },
  owners: readonly string[],
  places: readonly ThreadRef[],
  once: boolean,
): Promise<void> => {
  const { discord, clock, print } = deps;
  const sources = places.map((ref) => {
    const name = formatThreadRef(ref);
    const channel = ref.thread ?? ref.channel;
    const reader = {
      latest: () => discord.latest(channel),
      since: (after: string) => discord.since(channel, after),
      idOf: ({ id }: DiscordMessage) => id,
      linesOf: (message: DiscordMessage) => linesOf(message, name, owners),
    };
    return { name, read: () => readPlace(deps, ref, reader) };
  });
  await pollLoop(clock, print, "discord", async () => sources, { once, gapMs: () => GAP_MS });
};
