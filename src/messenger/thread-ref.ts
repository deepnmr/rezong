import { UsageError } from "../usage.ts";

export type Platform = "slack" | "telegram" | "discord";

/** Where a conversation is. Without `thread` it is the channel or chat itself. */
export type ThreadRef = { platform: Platform; channel: string; thread?: string };

/** Only ids, never names: the parts end up in addresses. */
const SHAPES: Record<Platform, RegExp> = {
  slack: /^([A-Z][A-Z0-9]*)(?:\/(\d+\.\d+))?$/,
  telegram: /^(-?[1-9]\d*)(?:\/([1-9]\d*))?$/,
  discord: /^([1-9]\d*)(?:\/([1-9]\d*))?$/,
};

/** `<chat>` or `<chat>:<topic>`, which Telegram lanes were registered with before the platform was part of the ref. */
const OLD_TELEGRAM = /^(-?[1-9]\d*)(?::([1-9]\d*))?$/;

const partsOf = (text: string): [Platform, RegExpExecArray | null] => {
  const [, platform, rest] = /^(slack|telegram|discord):(.*)$/s.exec(text) ?? [];
  if (platform !== undefined) return [platform as Platform, SHAPES[platform as Platform].exec(rest as string)];
  const old = OLD_TELEGRAM.exec(text);
  // Telegram ids fit into a double; a longer number is a Discord id that lost its platform.
  return ["telegram", old !== null && Number.isSafeInteger(Number(old[1])) ? old : null];
};

/** Whether the text names its platform, and so its channel, itself. */
export const isFullRef = (text: string | undefined): text is string =>
  text !== undefined && /^(slack|telegram|discord):/.test(text);

/** Reads `<platform>:<channel>[/<thread>]`, and the Telegram refs of older lanes. */
export const parseThreadRef = (text: string): ThreadRef => {
  const [platform, parts] = partsOf(text);
  if (parts === null)
    throw new UsageError(`"${text}" is not a thread: use <slack|telegram|discord>:<channel id>[/<thread id>], as inbound prints it`);
  return { platform, channel: parts[1] as string, ...(parts[2] !== undefined ? { thread: parts[2] } : {}) };
};

/** The one written form, the same in `inbound`, in a lane, in the hooks and in `reply`. */
export const formatThreadRef = ({ platform, channel, thread }: ThreadRef): string =>
  `${platform}:${channel}${thread === undefined ? "" : `/${thread}`}`;
