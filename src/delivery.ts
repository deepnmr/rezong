import type { Herdr } from "./herdr.ts";

const PROMPT_TIMEOUT_MS = 15_000;

/** `unconfirmed`: the text was sent, but nothing showed that the agent took it (see `Herdr.prompt`). */
export type Delivery = { outcome: "delivered" | "unconfirmed" | "failed"; lines: string[] };

/** Sends text to a pane's agent. A pane that is gone or refuses is an outcome, never an exception. */
export const deliver = async (herdr: Herdr, pane: string, text: string): Promise<Delivery> => {
  try {
    const state = await herdr.prompt(pane, text, PROMPT_TIMEOUT_MS);
    return { outcome: state === "unconfirmed" ? "unconfirmed" : "delivered", lines: [] };
  } catch (error) {
    return {
      outcome: "failed",
      lines: [`PROMPT_FAIL ${pane} ${error instanceof Error ? error.message : String(error)}`],
    };
  }
};
