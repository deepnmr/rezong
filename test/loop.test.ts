import { expect, test } from "bun:test";

import { onlyLoop, runTicks } from "../src/loop.ts";
import type { Clock } from "../src/types.ts";
import { withState } from "./fakes.ts";

/** A clock that ends the endless loop after some sleeps. */
const clockFor = (ticks: number): Clock & { slept: number[] } => {
  const slept: number[] = [];
  return {
    slept,
    now: () => 0,
    sleep: async (ms) => {
      slept.push(ms);
      if (slept.length === ticks) throw new Error("end of test");
    },
  };
};

test("one loop of a name runs per state folder; other names and folders are free", () => {
  const { config, done } = withState();
  try {
    onlyLoop(config.stateDir, "watch");
    expect(() => onlyLoop(config.stateDir, "watch")).toThrow(`LOOP_REFUSED watch is already running on ${config.stateDir}`);
    onlyLoop(config.stateDir, "inbound-slack");
    onlyLoop(`${config.stateDir}-2`, "watch");
  } finally {
    done();
  }
});

test("a failing tick is one warning line, and the loop goes on", async () => {
  const clock = clockFor(6);
  const printed: string[] = [];
  const answers = ["one", new Error("herdr\nis gone"), new Error("herdr\nis gone"), new Error("disk"), "two", new Error("disk")];
  const tick = async (): Promise<string[]> => {
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return [String(answer)];
  };
  await expect(runTicks(clock, 30_000, "watch", tick, (line) => printed.push(line))).rejects.toThrow("end of test");
  expect(printed).toEqual([
    "one",
    "TICK_FAIL watch herdr is gone",
    "TICK_FAIL watch disk",
    "two",
    "TICK_FAIL watch disk",
  ]);
  expect(clock.slept).toEqual(Array(6).fill(30_000));
});
