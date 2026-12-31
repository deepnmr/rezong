import { open, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { Registry } from "./registry.ts";

export type ReportKind = "milestone" | "partial" | "blocker" | "question" | "halted" | "done";

export type Report = { at: string; kind: ReportKind; text: string };

export type Checkpoint = {
  at: string;
  step: string;
  result: string;
  evidence: string[];
  remoteEffects: string[];
};

export class CheckpointConflict extends Error {}

/** Appends one line, on a line of its own even when the last writer died in the middle of one. */
export const appendSynced = async (path: string, line: string): Promise<void> => {
  const fd = await open(path, "a+");
  try {
    const { size } = await fd.stat();
    const last = size > 0 ? (await fd.read(Buffer.alloc(1), 0, 1, size - 1)).buffer.toString() : "\n";
    await fd.write(`${last === "\n" ? "" : "\n"}${line}\n`);
    await fd.sync();
  } finally {
    await fd.close();
  }
};

let tellTorn: (line: string) => void = () => {};
let told = new Set<string>();

/** Who hears of lines that cannot be read, as `TORN_LINE <file>:<line>`, each once per process. The CLI sets it. */
export const onTornLine = (tell: (line: string) => void): void => {
  tellTorn = tell;
  told = new Set();
};

/** The entries of a file with one JSON value per line. A line that is none is told of and left out. */
export const readJsonl = async <T>(path: string): Promise<T[]> => {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const items: T[] = [];
  for (const [at, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      items.push(JSON.parse(line) as T);
    } catch {
      const place = `${path}:${at + 1}`;
      if (!told.has(place)) tellTorn(`TORN_LINE ${place}`);
      told.add(place);
    }
  }
  return items;
};

const sameStrings = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((item, at) => item === right[at]);

/** Per-lane reports and checkpoints under `<stateDir>/lanes/`, appended with fsync. */
export class Journal {
  private readonly stateDir: string;
  private readonly lanesDir: string;
  private readonly registry: Registry;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.lanesDir = join(stateDir, "lanes");
    this.registry = new Registry(stateDir);
  }

  private reportsPath(key: string): string {
    return join(this.lanesDir, `${key}.reports.jsonl`);
  }

  private checkpointsPath(key: string): string {
    return join(this.lanesDir, `${key}.checkpoints.jsonl`);
  }

  async report(key: string, kind: ReportKind, text: string, atMs: number): Promise<string> {
    await mkdir(this.lanesDir, { recursive: true });
    const entry: Report = { at: new Date(atMs).toISOString(), kind, text };
    await appendSynced(this.reportsPath(key), JSON.stringify(entry));
    await this.registry.update(key, (lane) => ({ ...lane, lastActivityAt: Math.max(lane.lastActivityAt, atMs) }));
    return `[REPORT] ${key} | ${kind} | ${text}`;
  }

  async reports(key: string): Promise<Report[]> {
    return readJsonl<Report>(this.reportsPath(key));
  }

  async lastReport(key: string): Promise<Report | undefined> {
    const all = await this.reports(key);
    return all[all.length - 1];
  }

  async checkpoint(
    key: string,
    input: { step: string; result: string; evidence: string[]; remoteEffects: string[] },
    atMs: number,
  ): Promise<"recorded" | "already"> {
    await mkdir(this.lanesDir, { recursive: true });
    const recorded = await this.checkpoints(key);
    const existing = recorded.find((item) => item.step === input.step);
    if (existing) {
      const parts = [
        ...(existing.result === input.result ? [] : ["result"]),
        ...(sameStrings(existing.evidence, input.evidence) ? [] : ["evidence"]),
        ...(sameStrings(existing.remoteEffects ?? [], input.remoteEffects) ? [] : ["remote effects"]),
      ];
      if (parts.length === 0) return "already";
      throw new CheckpointConflict(
        `checkpoint "${input.step}" for lane ${key} already recorded with different content (${parts.join(", ")}): ` +
          "nothing was written; record what is new under a step of its own",
      );
    }
    for (const effect of input.remoteEffects) {
      const other = recorded.find((item) => item.remoteEffects?.includes(effect));
      if (other)
        throw new CheckpointConflict(
          `remote effect ${JSON.stringify(effect)} is already recorded with step "${other.step}" of lane ${key}: ` +
            "nothing was written; if it was done a second time, say which one it is (commit, address, id)",
        );
    }
    const entry: Checkpoint = { at: new Date(atMs).toISOString(), ...input };
    await appendSynced(this.checkpointsPath(key), JSON.stringify(entry));
    return "recorded";
  }

  async checkpoints(key: string): Promise<Checkpoint[]> {
    return readJsonl<Checkpoint>(this.checkpointsPath(key));
  }
}
