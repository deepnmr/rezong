import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Platform } from "./thread-ref.ts";

/** Everything up to `after` was printed; `start` is where listening began, so what is older is no request. */
export type Position = { start: string; after: string };

export type Followed = Position & { channel: string; thread: string; at: number };

/** Message ids are numbers written out (Slack's with six decimals), so a longer one is later. */
export const later = (left: string, right: string): boolean =>
  left.length === right.length ? left > right : left.length > right.length;

/**
 * How far `inbound` has read each channel and thread, in `<stateDir>/inbound.sqlite`. The receiver and every `send`
 * use it at once: nothing is held in memory, and each change is one statement on what the file holds at that moment.
 */
export class Ledger {
  private readonly db: Database;

  constructor(
    stateDir: string,
    private readonly platform: Platform,
  ) {
    mkdirSync(stateDir, { recursive: true });
    this.db = new Database(join(stateDir, "inbound.sqlite"));
    this.db.exec("PRAGMA busy_timeout = 5000");
    // `thread` is "" for the channel itself; `at` (ms) is when the place was last in use.
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS places (platform TEXT, channel TEXT, thread TEXT, start TEXT, after TEXT, at INTEGER,
       PRIMARY KEY (platform, channel, thread))`,
    );
  }

  position(channel: string, thread = ""): Position | undefined {
    const row = this.db
      .query<Position, [string, string, string]>(
        "SELECT start, after FROM places WHERE platform = ? AND channel = ? AND thread = ?",
      )
      .get(this.platform, channel, thread);
    return row === null ? undefined : { ...row };
  }

  /** Marks a place as read up to a message. The later of two positions stays. */
  advance(channel: string, thread: string, after: string, at: number): void {
    this.db
      .query(
        `INSERT INTO places VALUES (?1, ?2, ?3, ?4, ?4, ?5) ON CONFLICT DO UPDATE SET at = max(at, excluded.at),
         after = CASE WHEN length(excluded.after) > length(after)
                        OR (length(excluded.after) = length(after) AND excluded.after > after)
                      THEN excluded.after ELSE after END`,
      )
      .run(this.platform, channel, thread, after, at);
  }

  /**
   * Remembers a thread that a message `ts` was written into, so that its replies are read. A thread that began after
   * listening did is new as a whole; of an older one, only what follows `ts`. In a known thread the position stays:
   * the owner may have written something before `ts` that was not read yet.
   */
  joined(channel: string, thread: string, ts: string, at: number): void {
    const listening = this.position(channel);
    const after = listening !== undefined && later(thread, listening.start) ? thread : ts;
    this.db
      .query("INSERT INTO places VALUES (?1, ?2, ?3, ?4, ?4, ?5) ON CONFLICT DO UPDATE SET at = max(at, excluded.at)")
      .run(this.platform, channel, thread, after, at);
  }

  /** The threads in use at or after `since` (ms), with when that was. */
  threads(since: number): Followed[] {
    return this.db
      .query<Followed, [string, number]>(
        `SELECT channel, thread, start, after, at FROM places WHERE platform = ? AND thread <> '' AND at >= ?
         ORDER BY channel, thread`,
      )
      .all(this.platform, since)
      .map((row) => ({ ...row }));
  }
}
