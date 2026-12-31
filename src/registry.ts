import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

export type LaneStatus = "working" | "paused" | "done-claimed" | "partial-claimed" | "not-done" | "closed";

/** What the last close proved, and what became of the tab: `open` when closing it failed. */
export type Receipt = {
  at: string;
  checks: { signal: string; ok: boolean; detail: string }[];
  tab: "closed" | "gone" | "open";
  tabCloseError?: string;
  /** What `hooks.threadDone` failed with. */
  hookError?: string;
  note?: string;
};

/** `done` of `total` parts of a job are finished. */
export type Progress = { done: number; total: number };

export type PartialClaim = {
  at: string;
  progress: Progress;
  /** What is left; an item that starts with `owner:` waits for the owner. */
  remaining: string[];
  evidence?: string;
  announced?: boolean;
  /** `watch` said that the host has no room to go on. */
  waiting?: boolean;
  /** Why `watch` left it to the lead. */
  held?: string;
};

/** One time `watch` sent a lane on with what was left; without `delivery` it is being sent, or its sender died. */
export type Continuation = {
  claimAt: string;
  at: string;
  progress: Progress;
  remaining: string[];
  text: string;
  delivery?: "delivered" | "unconfirmed" | "failed";
};

export type Lane = {
  key: string;
  title: string;
  thread?: string; // messenger thread ref, <platform>:<channel>[/<thread>]
  brief: string; // brief path
  done: string; // done-signal text
  cwd: string;
  model: string;
  pane: string; // herdr pane id
  tab: string; // herdr tab id
  session?: string; // numaru session id
  openedAt: string; // ISO
  status: LaneStatus;
  pausedFrom?: "working" | "not-done" | "partial-claimed";
  claim?: { at: string; evidence: string };
  partial?: PartialClaim;
  /** The continuations of the present work. */
  continued?: Continuation[];
  /** When the present work began, if later than `openedAt`: set by `reopen` and `tell --done`. */
  workSince?: string;
  /** When a pause was asked for that is not confirmed yet. */
  pauseAsked?: string;
  receipt?: Receipt;
  objection?: { at: string; reason: string };
  lastActivityAt: number; // ms; set by launch, report, resume, an agent seen working
  lastNudgeAt?: number;
  /** Nudges since the last sign of life before `lastNudgeAt`. */
  nudges?: number;
  /** When `freshness` told the lead that nudges bring no answer. */
  silentToldAt?: number;
  /** Since when the agent has stood at a question or permission prompt, and whether the lead was told. */
  blocked?: { since: number; told: boolean };
  /** When `tell` last sent it something. */
  toldAt?: number;
  /** No report up to this time needs posting any more. */
  lastPostedReportAt?: number;
  lastNoReportAt?: number;
  /** Set once `watch` has announced the current claim. */
  claimAnnounced?: boolean;
  /** Freshness ticks in a row that saw this paused lane at work; stays 2 once that was reported. */
  pausedWork?: number;
  history: { at: string; status: LaneStatus; note?: string }[];
};

export const REOPENED_NOTE = "reopened";

/** A lane file that is there but holds no lane, so that nobody takes the lane for one that never was. */
export class UnreadableLane extends Error {
  constructor(
    readonly key: string,
    path: string,
    why: string,
  ) {
    super(`lane ${key} is unreadable: ${path}: ${why.replace(/\s+/g, " ")}`);
  }
}

/** Lane keys: lowercase alnum start, then alnum or dash, 1..64 chars, never "lead". */
export const validKey = (key: string): boolean =>
  /^[a-z0-9][a-z0-9-]{0,63}$/.test(key) && key !== "lead";

/** Returns a copy of the lane with the new status appended to its history. */
export const withStatus = (lane: Lane, status: LaneStatus, note: string | undefined, atIso: string): Lane => ({
  ...lane,
  status,
  history: [...lane.history, { at: atIso, status, ...(note !== undefined ? { note } : {}) }],
});

const LOCK_WAIT_MS = 25;
const LOCK_TRIES = 600;
/** A holder only reads, changes and renames one small file, so an older lock belongs to nobody. */
const LOCK_STALE_MS = 10_000;

export type LockTools = { sleep(ms: number): Promise<void>; alive(pid: number): boolean };

const realTools: LockTools = {
  sleep: (ms) => Bun.sleep(ms),
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  },
};

/** One JSON file per lane under `<stateDir>/lanes/<key>.json`, written atomically. */
export class Registry {
  private static writes = 0;
  private readonly lanesDir: string;

  constructor(
    stateDir: string,
    private readonly tools: LockTools = realTools,
  ) {
    this.lanesDir = join(stateDir, "lanes");
  }

  /** Writes a whole lane, whatever is on disk. To change a lane that exists, use `update`. */
  async write(lane: Lane): Promise<void> {
    await this.locked(lane.key, () => this.put(lane));
  }

  /**
   * Reads the lane again under its lock and writes what `change` makes of it, so nothing another
   * process wrote in between is lost. Null when there is no such lane or `change` declines with null.
   */
  async update(key: string, change: (fresh: Lane) => Lane | null): Promise<Lane | null> {
    return this.locked(key, async () => {
      const fresh = await this.read(key);
      const next = fresh && change(fresh);
      if (next) await this.put(next);
      return next;
    });
  }

  private async locked<T>(key: string, work: () => Promise<T>): Promise<T> {
    await mkdir(this.lanesDir, { recursive: true });
    const lock = join(this.lanesDir, `${key}.lock`);
    const holder = `${hostname()} ${process.pid} ${Registry.writes++}`;
    for (let attempt = 0; ; attempt++) {
      try {
        await writeFile(lock, holder, { flag: "wx" });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (attempt >= LOCK_TRIES) throw new Error(`lane ${key} stays locked by ${lock}`);
      if (!(await this.dropAbandoned(lock))) await this.tools.sleep(LOCK_WAIT_MS);
    }
    try {
      return await work();
    } finally {
      if ((await readFile(lock, "utf8").catch(() => "")) === holder) await rm(lock, { force: true });
    }
  }

  /** Removes the lock when its holder is gone; true when it is worth trying again at once. */
  private async dropAbandoned(lock: string): Promise<boolean> {
    let seen: string;
    let ageMs: number;
    try {
      seen = await readFile(lock, "utf8");
      ageMs = Date.now() - (await stat(lock)).mtimeMs;
    } catch {
      return true; // released meanwhile
    }
    const [host, pid] = seen.split(" ");
    const dead = host === hostname() && pid !== undefined && !this.tools.alive(Number(pid));
    if (!dead && ageMs < LOCK_STALE_MS) return false;
    // Another waiter may have replaced the lock since it was read: move it aside, look, put a live one back.
    const aside = `${lock}.${process.pid}.${Registry.writes++}`;
    try {
      await rename(lock, aside);
    } catch {
      return true;
    }
    const taken = await readFile(aside, "utf8").catch(() => seen);
    if (taken !== seen) await writeFile(lock, taken, { flag: "wx" }).catch(() => undefined);
    await rm(aside, { force: true });
    return taken === seen;
  }

  private async put(lane: Lane): Promise<void> {
    const target = join(this.lanesDir, `${lane.key}.json`);
    const tmp = `${target}.${process.pid}.${Registry.writes++}.tmp`;
    await writeFile(tmp, JSON.stringify(lane, null, 2));
    await rename(tmp, target);
  }

  /** Null when there is no such lane; `UnreadableLane` when there is a file for it that cannot be read. */
  read(key: string): Promise<Lane | null> {
    return this.load(key);
  }

  private async load(key: string): Promise<Lane | null> {
    const path = join(this.lanesDir, `${key}.json`);
    try {
      const lane = JSON.parse(await readFile(path, "utf8")) as Lane | null;
      if (typeof lane?.key !== "string") throw new Error("it holds no lane");
      return lane;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new UnreadableLane(key, path, error instanceof Error ? error.message : String(error));
    }
  }

  async list(): Promise<Lane[]> {
    return (await this.scan()).lanes;
  }

  async scan(): Promise<{ lanes: Lane[]; unreadable: UnreadableLane[] }> {
    let names: string[];
    try {
      names = await readdir(this.lanesDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { lanes: [], unreadable: [] };
      throw error;
    }
    const lanes: Lane[] = [];
    const unreadable: UnreadableLane[] = [];
    for (const name of names.filter((item) => item.endsWith(".json")).sort()) {
      try {
        // Lanes are renamed into place, so a file is never seen half written; a vanished one is null.
        const lane = await this.load(name.slice(0, -".json".length));
        if (lane) lanes.push(lane);
      } catch (error) {
        if (!(error instanceof UnreadableLane)) throw error;
        unreadable.push(error);
      }
    }
    lanes.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
    return { lanes, unreadable };
  }

  /**
   * The lane a command is about: the one named, else the open lane of the caller's pane. herdr gives pane ids
   * out again, so a closed lane may carry the same one. A string says why there is none.
   */
  async find(key: string | undefined, callerPane: string | undefined): Promise<Lane | string> {
    if (key !== undefined) return (await this.read(key)) ?? `${key} unknown lane`;
    if (!callerPane) return "no key and no caller pane";
    const open = (await this.list()).filter((lane) => lane.status !== "closed");
    return open.find((lane) => lane.pane === callerPane) ?? `no open lane for pane ${callerPane}`;
  }

  async remove(key: string): Promise<void> {
    await rm(join(this.lanesDir, `${key}.json`), { force: true });
  }
}
