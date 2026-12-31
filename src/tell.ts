import type { FlowDeps } from "./flow.ts";
import { beingContinued, withNewWork, withoutPauseRequest } from "./partial.ts";
import { withStatus, type Lane, type LaneStatus } from "./registry.ts";
import { parseDone } from "./signals.ts";

const PROMPT_TIMEOUT_MS = 15_000;

const REFUSALS: Partial<Record<LaneStatus, string>> = {
  closed: "is closed: use reopen",
  paused: "is paused: resume it first",
  "done-claimed": "has claimed done: use object-done, or wait for the close and reopen it",
};

const refusalOf = (lane: Lane, nowMs: number): string | undefined =>
  REFUSALS[lane.status] ?? (beingContinued(lane, nowMs) ? "is being continued right now: try again in a minute" : undefined);

/** Gives an open lane an answer or a follow-up job; follow-up jobs bring their own done signals. */
export const tellLane = async (
  deps: FlowDeps,
  key: string,
  text: string,
  done?: string,
): Promise<{ lines: string[]; code: 0 | 1 | 3 }> => {
  const lane = await deps.registry.read(key);
  if (!lane) return { lines: [`unknown lane "${key}"`], code: 1 };
  const refusal = refusalOf(lane, deps.clock.now());
  if (refusal !== undefined) return { lines: [`lane "${key}" ${refusal}`], code: 1 };

  if (done !== undefined) {
    const parsed = parseDone(done);
    if ("errors" in parsed) return { lines: parsed.errors, code: 1 };
  }
  // Before the text: were the old signals still in force, a quick claim could close the lane on them, and
  // while the lane stands as partly finished, watch could send it on at the same moment.
  const at = new Date(deps.clock.now()).toISOString();
  let refused: string | undefined = "is gone";
  await deps.registry.update(key, (fresh) => {
    refused = refusalOf(fresh, deps.clock.now());
    if (refused !== undefined) return null;
    if (done !== undefined) return { ...withStatus(withNewWork(fresh, at), "working", "new done signals", at), done };
    return fresh.status === "partial-claimed"
      ? withStatus(withoutPauseRequest(fresh), "working", "told by the lead", at)
      : null;
  });
  if (refused !== undefined) return { lines: [`lane "${key}" ${refused}`], code: 1 };

  const message = done === undefined ? text : `${text} Your done signals are now: ${done}`;
  let state: string;
  try {
    state = await deps.herdr.prompt(lane.pane, message, PROMPT_TIMEOUT_MS);
  } catch (error) {
    return { lines: [`TELL_UNVERIFIED ${key} ${error instanceof Error ? error.message : String(error)}`], code: 3 };
  }
  const now = deps.clock.now();
  await deps.registry.update(key, (fresh) => ({ ...fresh, toldAt: now }));
  if (state === "unconfirmed") return { lines: [`TELL_UNVERIFIED ${key} no answer from the pane`], code: 3 };

  await deps.registry.update(key, (fresh) => ({ ...fresh, lastActivityAt: Math.max(fresh.lastActivityAt, now) }));
  return { lines: [`TOLD ${key} ${state}`], code: 0 };
};
