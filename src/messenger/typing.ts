import type { Clock } from "../types.ts";

/** Both platforms drop the sign after a few seconds (Telegram after 5), so it is sent again before. */
const EVERY_MS = 4000;

/**
 * Shows "typing" while `work` runs: `signal` is called at once and then every 4 s until the work
 * ends, well or not. A failing signal is ignored; the work's result or error is passed on.
 */
export const whileTyping = async <Result>(
  clock: Clock,
  signal: () => Promise<void>,
  work: () => Promise<Result>,
): Promise<Result> => {
  let running = true;
  const keepSignalling = async (): Promise<void> => {
    while (running) {
      await signal().catch(() => {});
      if (running) await clock.sleep(EVERY_MS);
    }
  };
  void keepSignalling();
  try {
    return await work();
  } finally {
    running = false;
  }
};
