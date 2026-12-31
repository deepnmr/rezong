import type { Clock } from "../types.ts";
import { UsageError } from "../usage.ts";
import { later, type Followed, type Ledger } from "./ledger.ts";
import { oneLine } from "./lines.ts";
import { pollLoop, readPlace } from "./poll.ts";
import type { Slack, SlackMessage } from "./slack.ts";
import { formatThreadRef, type ThreadRef } from "./thread-ref.ts";

const DAY_MS = 24 * 60 * 60_000;
/** Threads without a word from either side for so long are no longer asked for: each one is a request of its own. */
const FOLLOW_MS = 14 * DAY_MS;
/** How many of the threads that were quiet for a day are asked per round, in turn. */
const QUIET_PER_ROUND = 5;

/** Slack allows about 50 requests a minute for each of the two reading methods. */
const MIN_GAP_MS = 5000;
const GAP_PER_SOURCE_MS = 1500;

/** The kinds a person writes; every other `subtype` is a notice, such as someone joining. */
const WRITTEN: readonly (string | undefined)[] = [undefined, "file_share", "thread_broadcast", "me_message"];

/** Slack escapes just these three. */
const unescaped = (text: string): string => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

const linesOf = (message: SlackMessage, channel: string, self: string, owners: readonly string[]): string[] => {
  const { ts, user, subtype } = message;
  if (message.bot_id !== undefined || subtype === "bot_message" || user === self) return [];
  if (user === undefined || !owners.includes(user)) return [`INBOUND_SKIP from ${user ?? "unknown"} is not owner`];
  if (!WRITTEN.includes(subtype)) return [`INBOUND_SKIP slack mid=${ts} is a notice (${subtype})`];
  // A message of the channel is named as the thread that an answer to it opens.
  const thread = formatThreadRef({ platform: "slack", channel, thread: message.thread_ts ?? ts });
  return [`INBOUND slack mid=${ts} thread=${thread} | ${oneLine(unescaped(message.text || "<media>"))}`];
};

/** Reads the given channels, and the replies in every thread that `send`, `reply` or `thread-done` wrote into. */
export const slackInbound = async (
  deps: { slack: Slack; ledger: Ledger; clock: Clock; print: (line: string) => void },
  owners: readonly string[],
  places: readonly ThreadRef[],
  once: boolean,
): Promise<void> => {
  const { slack, ledger, clock, print } = deps;
  let self: string | undefined;
  let round = 0;

  /** The threads of this round: every one in use lately, and some of the quiet ones. A single pass takes all. */
  const inTurn = (threads: readonly Followed[]): Followed[] => {
    const isQuiet = ({ at }: Followed): boolean => at < clock.now() - DAY_MS;
    const quiet = threads.filter(isQuiet);
    const turns = once ? 1 : Math.max(1, Math.ceil(quiet.length / QUIET_PER_ROUND));
    const turn = round++ % turns;
    return [...threads.filter((item) => !isQuiet(item)), ...quiet.filter((_, place) => place % turns === turn)];
  };

  const list = async () => {
    self ??= await slack.whoami();
    const me = self;
    if (owners.includes(me))
      throw new UsageError("inbound: REZONG_SLACK_TOKEN is of the owner's own account; what rezong writes would come back as an order. Use a bot token");
    const threads = ledger.threads(clock.now() - FOLLOW_MS);
    const followed = new Map(threads.map((item) => [`${item.channel}/${item.thread}`, item.start]));
    const idOf = ({ ts }: SlackMessage): string => ts;

    const channelSources = places.map((ref) => {
      const { channel } = ref;
      /** A reply that was also sent to the channel, and that its thread gives as well. */
      const inThread = ({ ts, thread_ts }: SlackMessage): boolean => {
        const start = thread_ts === undefined || thread_ts === ts ? undefined : followed.get(`${channel}/${thread_ts}`);
        return start !== undefined && later(ts, start);
      };
      const reader = {
        latest: () => slack.latest(channel),
        since: (after: string) => slack.history(channel, after),
        idOf,
        linesOf: (message: SlackMessage) => (inThread(message) ? [] : linesOf(message, channel, me, owners)),
      };
      return { name: formatThreadRef(ref), read: () => readPlace(deps, ref, reader) };
    });
    const threadSources = inTurn(threads).map(({ channel, thread }) => {
      const ref: ThreadRef = { platform: "slack", channel, thread };
      const reader = {
        latest: async () => thread,
        since: (after: string) => slack.replies(channel, thread, after),
        idOf,
        linesOf: (message: SlackMessage) => linesOf(message, channel, me, owners),
      };
      return { name: formatThreadRef(ref), read: () => readPlace(deps, ref, reader) };
    });
    return [...channelSources, ...threadSources];
  };

  const gapMs = (sources: number): number => Math.max(MIN_GAP_MS, sources * GAP_PER_SOURCE_MS);
  await pollLoop(clock, print, "slack", list, { once, gapMs });
};
