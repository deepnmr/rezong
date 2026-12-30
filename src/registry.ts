import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type LaneStatus = "working" | "paused" | "done-claimed" | "not-done" | "closed";

export type Lane = {
  key: string;
  title: string;
  thread?: string; // messenger thread ref, opaque to rezong
  brief: string; // brief path
  done: string; // done-signal text
  cwd: string;
  model: string;
  pane: string; // herdr pane id
  tab: string; // herdr tab id
  openedAt: string; // ISO
  status: LaneStatus;
  pausedFrom?: "working" | "not-done";
  claim?: { at: string; evidence: string };
  objection?: { at: string; reason: string };
  lastActivityAt: number; // ms; set by launch, report, nudge delivery
  lastNudgeAt?: number;
  lastPostedReportAt?: number;
  history: { at: string; status: LaneStatus; note?: string }[];
};

/** Lane keys: lowercase alnum start, then alnum or dash, 1..64 chars, never "lead". */
export const validKey = (key: string): boolean =>
  /^[a-z0-9][a-z0-9-]{0,63}$/.test(key) && key !== "lead";

/** Returns a copy of the lane with the new status appended to its history. */
export const withStatus = (lane: Lane, status: LaneStatus, note: string | undefined, atIso: string): Lane => ({
  ...lane,
  status,
  history: [...lane.history, { at: atIso, status, ...(note !== undefined ? { note } : {}) }],
});

/** One JSON file per lane under `<stateDir>/lanes/<key>.json`, written atomically. */
export class Registry {
  private static writes = 0;
  private readonly lanesDir: string;

  constructor(stateDir: string) {
    this.lanesDir = join(stateDir, "lanes");
  }

  async write(lane: Lane): Promise<void> {
    await mkdir(this.lanesDir, { recursive: true });
    const target = join(this.lanesDir, `${lane.key}.json`);
    const tmp = `${target}.${process.pid}.${Registry.writes++}.tmp`;
    await writeFile(tmp, JSON.stringify(lane, null, 2));
    await rename(tmp, target);
  }

  async read(key: string): Promise<Lane | null> {
    try {
      const text = await readFile(join(this.lanesDir, `${key}.json`), "utf8");
      return JSON.parse(text) as Lane;
    } catch {
      return null;
    }
  }

  async list(): Promise<Lane[]> {
    let names: string[];
    try {
      names = await readdir(this.lanesDir);
    } catch {
      return [];
    }
    const lanes: Lane[] = [];
    for (const name of names.filter((item) => item.endsWith(".json")).sort()) {
      try {
        const text = await readFile(join(this.lanesDir, name), "utf8");
        lanes.push(JSON.parse(text) as Lane);
      } catch {
        // Tolerate unparsable or vanished files; a lane mid-write shows up next time.
      }
    }
    return lanes.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  }

  async remove(key: string): Promise<void> {
    await rm(join(this.lanesDir, `${key}.json`), { force: true });
  }
}
