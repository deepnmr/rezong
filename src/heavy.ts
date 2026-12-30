import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { RezongConfig } from "./config.ts";
import type { HostSample } from "./monitors.ts";
import type { Clock } from "./types.ts";

export type HeavyDeps = {
  config: RezongConfig;
  clock: Clock;
  host: () => HostSample | Promise<HostSample>;
  /** Whether a slot's process still runs; `pidAlive` when absent. */
  alive?: (pid: number) => boolean;
};

const MINUTE = 60_000;
const RETRY_MS = 15_000;
const LOCK_RETRY_MS = 100;
const LOCK_PATIENCE_MS = 5_000;

/** The state letter in a Linux `/proc/<pid>/stat`: the first field after the program name in parentheses. */
export const procState = (stat: string): string | undefined => /^.*\)\s+(\S)/s.exec(stat)?.[1];

const readState = (pid: number): string | undefined => {
  try {
    if (process.platform === "linux") return procState(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim()[0];
  } catch {
    return undefined;
  }
};

/** Whether a process still runs. A zombie has ended, only its parent has not noticed; one of another user is alive. */
export const pidAlive = (pid: number, stateOf: (pid: number) => string | undefined = readState): boolean => {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  return stateOf(pid) !== "Z";
};

const slotsDir = (stateDir: string): string => join(stateDir, "heavy");

const reapAndCount = (stateDir: string, alive: (pid: number) => boolean = pidAlive): number => {
  const dir = slotsDir(stateDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let active = 0;
  for (const name of names.filter((item) => item.endsWith(".json"))) {
    const parts = name.slice(0, -".json".length).split(".");
    const pid = Number(parts[parts.length - 1]);
    if (Number.isFinite(pid) && alive(pid)) {
      active += 1;
    } else {
      rmSync(join(dir, name), { force: true });
    }
  }
  return active;
};

/**
 * Runs `work` while no other process does, or returns undefined at once when one does. The lock is an
 * SQLite transaction because the system drops it with its process: there is no stale lock to clear.
 */
const locked = <T>(stateDir: string, work: () => T): T | undefined => {
  mkdirSync(stateDir, { recursive: true });
  const lock = new Database(join(stateDir, "heavy.lock"));
  try {
    lock.exec("PRAGMA busy_timeout = 0");
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if (String((error as { code?: unknown }).code).startsWith("SQLITE_BUSY")) return undefined;
      throw error;
    }
    return work();
  } finally {
    lock.close();
  }
};

/** Counts live heavy slots under `<stateDir>/heavy`, reaping slot files of dead pids. */
export const heavyStatus = (deps: HeavyDeps, stateDir: string): { line: string; active: number } => {
  const active = reapAndCount(stateDir, deps.alive);
  return { line: `HEAVY ACTIVE ${active}/${deps.config.heavySlots}`, active };
};

/**
 * Runs one heavy job under the slot/load gate: admit while active < heavySlots and
 * load1 < heavyMaxLoad, otherwise wait 15 s and retry, printing `HEAVY WAIT <reason>`
 * at most once per minute. Counting the slots and taking one is a single step under the
 * lock. Holds a slot file for the duration and returns the exit code.
 */
export const runHeavy = async (
  deps: HeavyDeps & { spawn: (argv: string[]) => Promise<number>; print?: (line: string) => void },
  label: string,
  argv: string[],
): Promise<number> => {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(label)) throw new Error(`invalid heavy label: ${label}`);

  const { config, clock, host, spawn } = deps;
  const print = deps.print ?? ((line: string) => console.log(line));
  const dir = slotsDir(config.stateDir);
  const slotFile = join(dir, `${label}.${process.pid}.json`);
  let lastWaitPrintAt = Number.NEGATIVE_INFINITY;
  let lockedOutSince: number | undefined;

  const takeSlot = (load1: number): string => {
    const active = reapAndCount(config.stateDir, deps.alive);
    if (active >= config.heavySlots) return `slots ${active}/${config.heavySlots}`;
    if (load1 >= config.heavyMaxLoad) return `load1 ${load1}>=${config.heavyMaxLoad}`;
    mkdirSync(dir, { recursive: true });
    const at = new Date(clock.now()).toISOString();
    writeFileSync(slotFile, JSON.stringify({ label, pid: process.pid, argv, at }));
    return "";
  };

  for (;;) {
    const { load1 } = await host();
    const refusal = locked(config.stateDir, () => takeSlot(load1));
    if (refusal === "") break;
    lockedOutSince = refusal === undefined ? (lockedOutSince ?? clock.now()) : undefined;
    const passing = lockedOutSince !== undefined && clock.now() - lockedOutSince < LOCK_PATIENCE_MS;
    if (!passing && clock.now() - lastWaitPrintAt >= MINUTE) {
      print(`HEAVY WAIT ${refusal ?? "lock"}`);
      lastWaitPrintAt = clock.now();
    }
    await clock.sleep(refusal === undefined ? LOCK_RETRY_MS : RETRY_MS);
  }

  try {
    return await spawn(argv);
  } finally {
    rmSync(slotFile, { force: true });
  }
};
