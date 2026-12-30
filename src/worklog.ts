import { open, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

type WorklogEvent = {
  at: string;
  op: "add" | "note" | "close";
  id: string;
  title?: string;
  source?: string;
  text?: string;
  result?: string;
};

export type WorklogEntry = {
  id: string;
  at: string;
  title: string;
  source: string;
  notes: string[];
  closedAt?: string;
  result?: string;
};

// FNV-1a 32-bit, enough spread for 8-hex ids made unique by the counter retry below.
const hashHex8 = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let at = 0; at < text.length; at++) {
    hash ^= text.charCodeAt(at);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

/** Event-sourced worklog at `<stateDir>/worklog.jsonl`; the current view folds the events. */
export class Worklog {
  private readonly stateDir: string;
  private readonly path: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.path = join(stateDir, "worklog.jsonl");
  }

  private async events(): Promise<WorklogEvent[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch {
      return [];
    }
    const events: WorklogEvent[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line) as WorklogEvent);
      } catch {
        // Skip a line mid-write; it will parse on the next read.
      }
    }
    return events;
  }

  private async append(event: WorklogEvent): Promise<void> {
    await mkdir(this.stateDir, { recursive: true });
    const fd = await open(this.path, "a");
    try {
      await fd.write(`${JSON.stringify(event)}\n`);
      await fd.sync();
    } finally {
      await fd.close();
    }
  }

  private fold(events: readonly WorklogEvent[]): WorklogEntry[] {
    const byId = new Map<string, WorklogEntry>();
    for (const event of events) {
      if (event.op === "add") {
        byId.set(event.id, {
          id: event.id,
          at: event.at,
          title: event.title ?? "",
          source: event.source ?? "",
          notes: [],
        });
      } else {
        const entry = byId.get(event.id);
        if (!entry) continue;
        if (event.op === "note") entry.notes.push(event.text ?? "");
        else {
          entry.closedAt = event.at;
          entry.result = event.result ?? "";
        }
      }
    }
    return [...byId.values()];
  }

  async add(title: string, source: string, atMs: number): Promise<WorklogEntry> {
    const events = await this.events();
    const used = new Set(events.filter((event) => event.op === "add").map((event) => event.id));
    let counter = used.size;
    let id = hashHex8(`${atMs}:${title}:${counter}`);
    while (used.has(id)) id = hashHex8(`${atMs}:${title}:${++counter}`);
    const at = new Date(atMs).toISOString();
    await this.append({ at, op: "add", id, title, source });
    return { id, at, title, source, notes: [] };
  }

  async note(id: string, text: string, atMs: number): Promise<void> {
    const entry = this.fold(await this.events()).find((item) => item.id === id);
    if (!entry) throw new Error(`worklog: unknown id ${id}`);
    if (entry.closedAt !== undefined) throw new Error(`worklog: id ${id} is closed`);
    await this.append({ at: new Date(atMs).toISOString(), op: "note", id, text });
  }

  async close(id: string, result: string, atMs: number): Promise<void> {
    const entry = this.fold(await this.events()).find((item) => item.id === id);
    if (!entry) throw new Error(`worklog: unknown id ${id}`);
    if (entry.closedAt !== undefined) {
      if (entry.result === result) return;
      throw new Error(`worklog: id ${id} already closed with a different result`);
    }
    await this.append({ at: new Date(atMs).toISOString(), op: "close", id, result });
  }

  async list(openOnly: boolean): Promise<WorklogEntry[]> {
    const entries = this.fold(await this.events());
    return openOnly ? entries.filter((entry) => entry.closedAt === undefined) : entries;
  }

  async find(substr: string): Promise<WorklogEntry[]> {
    const needle = substr.toLowerCase();
    return (await this.list(false)).filter(
      (entry) =>
        entry.title.toLowerCase().includes(needle) ||
        entry.notes.some((note) => note.toLowerCase().includes(needle)),
    );
  }
}
