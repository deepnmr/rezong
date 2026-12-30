import type { Clock } from "./types.ts";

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
