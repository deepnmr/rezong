import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { RezongConfig } from "../src/config.ts";
import { heavyStatus, runHeavy, type HeavyDeps } from "../src/heavy.ts";
import type { HostSample } from "../src/monitors.ts";
import { fakeClock, withState } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const STALE_PID = 999_999_999;

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => {
  state.done();
});

const heavyDir = (config: RezongConfig) => join(config.stateDir, "heavy");

const writeSlot = (config: RezongConfig, label: string, pid: number) => {
  mkdirSync(heavyDir(config), { recursive: true });
  writeFileSync(join(heavyDir(config), `${label}.${pid}.json`), JSON.stringify({ label, pid }));
};

const makeDeps = (host: HostSample = { load1: 1, memFreePct: 80, diskFreeGb: 500 }) => {
  const sample = { ...host };
  const clock = fakeClock(T0);
  const deps: HeavyDeps = { config: state.config, clock, host: () => sample };
  return { deps, clock, sample };
};

describe("heavyStatus", () => {
  test("counts live slots and reaps a stale one", () => {
    const { deps } = makeDeps();
    writeSlot(state.config, "alive", process.pid);
    writeSlot(state.config, "stale", STALE_PID);

    const status = heavyStatus(deps, state.config.stateDir);
    expect(status.active).toBe(1);
    expect(status.line).toBe(`HEAVY ACTIVE 1/${state.config.heavySlots}`);
    expect(readdirSync(heavyDir(state.config))).toEqual([`alive.${process.pid}.json`]);
  });

  test("reports zero when the slot directory does not exist", () => {
    const { deps } = makeDeps();
    expect(heavyStatus(deps, state.config.stateDir)).toEqual({ line: "HEAVY ACTIVE 0/2", active: 0 });
  });
});

describe("runHeavy", () => {
  test("admits immediately, holds a slot during the run, releases it and propagates the exit code", async () => {
    const { deps } = makeDeps();
    const lines: string[] = [];
    let slotDuringRun = false;
    const spawn = async (argv: string[]) => {
      expect(argv).toEqual(["make", "all"]);
      slotDuringRun = existsSync(join(heavyDir(state.config), `build.${process.pid}.json`));
      return 7;
    };

    const code = await runHeavy({ ...deps, spawn, print: (line) => lines.push(line) }, "build", ["make", "all"]);
    expect(code).toBe(7);
    expect(slotDuringRun).toBe(true);
    expect(lines).toEqual([]);
    expect(readdirSync(heavyDir(state.config))).toEqual([]);
  });

  test("releases the slot when the command throws", async () => {
    const { deps } = makeDeps();
    const spawn = async () => {
      throw new Error("boom");
    };
    await expect(runHeavy({ ...deps, spawn, print: () => {} }, "build", ["x"])).rejects.toThrow("boom");
    expect(readdirSync(heavyDir(state.config))).toEqual([]);
  });

  test("waits on high load, printing HEAVY WAIT at most once per minute", async () => {
    const { deps, clock, sample } = makeDeps({ load1: 100, memFreePct: 80, diskFreeGb: 500 });
    const lines: string[] = [];
    let sleeps = 0;
    const gatedClock = {
      now: () => clock.now(),
      sleep: async (ms: number) => {
        sleeps += 1;
        if (sleeps === 3) sample.load1 = 10;
        await clock.sleep(ms);
      },
    };

    const code = await runHeavy(
      { ...deps, clock: gatedClock, spawn: async () => 0, print: (line) => lines.push(line) },
      "build",
      ["x"],
    );
    expect(code).toBe(0);
    expect(sleeps).toBe(3);
    // 3 retries span 45 s: the once-a-minute rule allows exactly one print.
    expect(lines).toEqual(["HEAVY WAIT load1 100>=80"]);
    expect(clock.now()).toBe(T0 + 3 * 15_000);
  });

  test("waits while all slots are taken and admits after one frees up", async () => {
    const { deps, clock } = makeDeps();
    writeSlot(state.config, "one", process.pid);
    writeSlot(state.config, "two", process.pid);
    const lines: string[] = [];
    const freeingClock = {
      now: () => clock.now(),
      sleep: async (ms: number) => {
        rmSync(join(heavyDir(state.config), `two.${process.pid}.json`), { force: true });
        await clock.sleep(ms);
      },
    };

    const code = await runHeavy(
      { ...deps, clock: freeingClock, spawn: async () => 0, print: (line) => lines.push(line) },
      "build",
      ["x"],
    );
    expect(code).toBe(0);
    expect(lines).toEqual(["HEAVY WAIT slots 2/2"]);
    expect(readdirSync(heavyDir(state.config))).toEqual([`one.${process.pid}.json`]);
  });

  test("a stale slot file is reaped at the gate, not counted against the limit", async () => {
    const { deps } = makeDeps();
    writeSlot(state.config, "one", process.pid);
    writeSlot(state.config, "stale", STALE_PID);
    const lines: string[] = [];

    const code = await runHeavy({ ...deps, spawn: async () => 0, print: (line) => lines.push(line) }, "build", ["x"]);
    expect(code).toBe(0);
    expect(lines).toEqual([]);
    expect(readdirSync(heavyDir(state.config)).sort()).toEqual([`one.${process.pid}.json`]);
  });
});
