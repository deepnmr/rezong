import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { RezongConfig } from "./config.ts";
import type { HostSample } from "./monitors.ts";
import type { Clock } from "./types.ts";

export type HeavyDeps = {
  config: RezongConfig;
  clock: Clock;
  host: () => HostSample | Promise<HostSample>;
};

const MINUTE = 60_000;
const RETRY_MS = 15_000;

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const slotsDir = (stateDir: string): string => join(stateDir, "heavy");

const reapAndCount = (stateDir: string): number => {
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
    if (Number.isFinite(pid) && pidAlive(pid)) {
      active += 1;
    } else {
      rmSync(join(dir, name), { force: true });
    }
  }
  return active;
};

/** Counts live heavy slots under `<stateDir>/heavy`, reaping slot files of dead pids. */
export const heavyStatus = (deps: HeavyDeps, stateDir: string): { line: string; active: number } => {
  const active = reapAndCount(stateDir);
  return { line: `HEAVY ACTIVE ${active}/${deps.config.heavySlots}`, active };
};

/**
 * Runs one heavy job under the slot/load gate: admit while active < heavySlots and
 * load1 < heavyMaxLoad, otherwise wait 15 s and retry, printing `HEAVY WAIT <reason>`
 * at most once per minute. Holds a slot file for the duration and returns the exit code.
 */
export const runHeavy = async (
  deps: HeavyDeps & { spawn: (argv: string[]) => Promise<number>; print?: (line: string) => void },
  label: string,
  argv: string[],
): Promise<number> => {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(label)) throw new Error(`invalid heavy label: ${label}`);

  const { config, clock, host, spawn } = deps;
  const print = deps.print ?? ((line: string) => console.log(line));
  let lastWaitPrintAt = Number.NEGATIVE_INFINITY;

  for (;;) {
    const active = reapAndCount(config.stateDir);
    const sample = await host();
    const reason =
      active >= config.heavySlots
        ? `slots ${active}/${config.heavySlots}`
        : sample.load1 >= config.heavyMaxLoad
          ? `load1 ${sample.load1}>=${config.heavyMaxLoad}`
          : undefined;
    if (reason === undefined) break;
    if (clock.now() - lastWaitPrintAt >= MINUTE) {
      print(`HEAVY WAIT ${reason}`);
      lastWaitPrintAt = clock.now();
    }
    await clock.sleep(RETRY_MS);
  }

  const dir = slotsDir(config.stateDir);
  mkdirSync(dir, { recursive: true });
  const slotFile = join(dir, `${label}.${process.pid}.json`);
  writeFileSync(
    slotFile,
    JSON.stringify({ label, pid: process.pid, argv, at: new Date(clock.now()).toISOString() }),
  );
  try {
    return await spawn(argv);
  } finally {
    rmSync(slotFile, { force: true });
  }
};
