import type { Clock } from "../types.ts";
import { UsageError } from "../usage.ts";
import type { Ledger } from "./ledger.ts";
import { later } from "./ledger.ts";
import { formatThreadRef, type ThreadRef } from "./thread-ref.ts";

/** One channel or thread to look into; `name` stands in its error lines. */
export type Source = { name: string; read(): Promise<void> };

export type PollOptions = { once: boolean; gapMs(sources: number): number };

/**
 * Reads every source again and again. `list` is asked anew each time, because other commands add threads meanwhile.
 * A failing source costs one `INBOUND_ERROR <name> <reason>` line, once for the same reason in a row, not the others.
 */
export const pollLoop = async (
  clock: Clock,
  print: (line: string) => void,
  platform: string,
  list: () => Promise<Source[]>,
  { once, gapMs }: PollOptions,
): Promise<void> => {
  const lastErrors = new Map<string, string>();
  const attempt = async <Result>(name: string, work: () => Promise<Result>): Promise<Result | undefined> => {
    try {
      const result = await work();
      lastErrors.delete(name);
      return result;
    } catch (error) {
      if (error instanceof UsageError) throw error;
      const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ");
      if (lastErrors.get(name) !== reason) print(`INBOUND_ERROR ${name} ${reason}`);
      lastErrors.set(name, reason);
      return undefined;
    }
  };
  for (;;) {
    const sources = (await attempt(platform, list)) ?? [];
    for (const { name, read } of sources) await attempt(name, read);
    if (once) return;
    await clock.sleep(gapMs(sources.length));
  }
};

export type Reader<Message> = {
  /** The id of the newest message, if there is any. */
  latest(): Promise<string | undefined>;
  /** Every message after that id, in any order. */
  since(after: string): Promise<Message[]>;
  idOf(message: Message): string;
  linesOf(message: Message): string[];
};

/**
 * Prints what is new in one place. The first time it only takes the position, so old messages are no requests. The
 * position is saved after the lines are out: a crash in between repeats a message, it never loses one.
 */
export const readPlace = async <Message>(
  { print, ledger, clock }: { print: (line: string) => void; ledger: Ledger; clock: Clock },
  ref: ThreadRef,
  { latest, since, idOf, linesOf }: Reader<Message>,
): Promise<void> => {
  const { channel, thread = "" } = ref;
  const known = ledger.position(channel, thread);
  if (known === undefined) {
    const start = (await latest()) ?? "0";
    ledger.advance(channel, thread, start, clock.now());
    print(`INBOUND_START ${formatThreadRef(ref)} after=${start}`);
    return;
  }
  const messages = (await since(known.after)).sort((left, right) => (later(idOf(left), idOf(right)) ? 1 : -1));
  for (const message of messages) for (const line of linesOf(message)) print(line);
  const last = messages.at(-1);
  if (last !== undefined) ledger.advance(channel, thread, idOf(last), clock.now());
};
