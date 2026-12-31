import { join } from "node:path";

import { takeLock } from "./lock.ts";
import type { Clock } from "./types.ts";

/** Keeps a second loop of the same name from running on this state folder; the place is free again when the process ends. */
export const onlyLoop = (stateDir: string, name: string): void => {
  if (takeLock(join(stateDir, "loops", `${name}.lock`)) === undefined)
    throw new Error(`LOOP_REFUSED ${name} is already running on ${stateDir}`);
};

/**
 * Runs a tick forever and prints its lines. A tick that throws costs one `TICK_FAIL <name> <error>` line, not
 * the loop; the same error in a row is printed once, so a long outage does not flood whoever watches.
 */
export const runTicks = async (
  clock: Clock,
  gapMs: number,
  name: string,
  tick: () => Promise<readonly string[]>,
  print: (line: string) => void,
): Promise<never> => {
  let lastError: string | undefined;
  for (;;) {
    try {
      for (const line of await tick()) print(line);
      lastError = undefined;
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ");
      if (message !== lastError) print(`TICK_FAIL ${name} ${message}`);
      lastError = message;
    }
    await clock.sleep(gapMs);
  }
};
