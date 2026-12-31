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

export const appendSynced = async (path: string, line: string): Promise<void> => {
  const fd = await open(path, "a");
  try {
    await fd.write(`${line}\n`);
    await fd.sync();
  } finally {
    await fd.close();
  }
};

export const readJsonl = async <T>(path: string): Promise<T[]> => {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const items: T[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      items.push(JSON.parse(line) as T);
    } catch {
      // Skip a line mid-write; it will parse on the next read.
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
    const existing = (await this.checkpoints(key)).find((item) => item.step === input.step);
    if (existing) {
      if (existing.result === input.result && sameStrings(existing.evidence, input.evidence)) return "already";
      throw new CheckpointConflict(
        `checkpoint "${input.step}" for lane ${key} already recorded with different content`,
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
