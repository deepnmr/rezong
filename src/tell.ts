import type { FlowDeps } from "./flow.ts";
import { withStatus, type LaneStatus } from "./registry.ts";
import { parseDone } from "./signals.ts";

const PROMPT_TIMEOUT_MS = 15_000;

const REFUSALS: Partial<Record<LaneStatus, string>> = {
  closed: "is closed: use reopen",
  paused: "is paused: resume it first",
  "done-claimed": "has claimed done: use object-done, or wait for the close and reopen it",
};

/** Gives an open lane an answer or a follow-up job; follow-up jobs bring their own done signals. */
export const tellLane = async (
  deps: FlowDeps,
  key: string,
  text: string,
  done?: string,
): Promise<{ lines: string[]; code: 0 | 1 | 3 }> => {
  const lane = await deps.registry.read(key);
  if (!lane) return { lines: [`unknown lane "${key}"`], code: 1 };
  const refusal = REFUSALS[lane.status];
  if (refusal !== undefined) return { lines: [`lane "${key}" ${refusal}`], code: 1 };

  if (done !== undefined) {
    const parsed = parseDone(done);
    if ("errors" in parsed) return { lines: parsed.errors, code: 1 };
    // Before the text: were the old signals still in force, a quick claim could close the lane on them.
    const at = new Date(deps.clock.now()).toISOString();
    let found = lane.status;
    const changed = await deps.registry.update(key, (fresh) => {
      found = fresh.status;
      return REFUSALS[found] === undefined ? { ...withStatus(fresh, "working", "new done signals", at), done } : null;
    });
    if (!changed) return { lines: [`lane "${key}" ${REFUSALS[found] ?? "is gone"}`], code: 1 };
  }

  const message = done === undefined ? text : `${text} Your done signals are now: ${done}`;
  let state: string;
  try {
    state = await deps.herdr.prompt(lane.pane, message, PROMPT_TIMEOUT_MS);
  } catch (error) {
    return { lines: [`TELL_UNVERIFIED ${key} ${error instanceof Error ? error.message : String(error)}`], code: 3 };
  }
  if (state === "unconfirmed") return { lines: [`TELL_UNVERIFIED ${key} no answer from the pane`], code: 3 };

  const now = deps.clock.now();
  await deps.registry.update(key, (fresh) => ({ ...fresh, lastActivityAt: Math.max(fresh.lastActivityAt, now) }));
  return { lines: [`TOLD ${key} ${state}`], code: 0 };
};
