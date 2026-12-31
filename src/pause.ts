import type { FlowDeps } from "./flow.ts";
import { continuationSent, withoutPauseRequest } from "./partial.ts";
import { withStatus, type LaneStatus } from "./registry.ts";

export type PauseResult = { lines: string[]; code: 0 | 2 | 3 };

const PROMPT_TIMEOUT_MS = 15_000;
const READS = 8;
const READ_GAP_MS = 700;
/** Far enough back that an earlier confirmation is still counted before and after. */
const SCREEN_LINES = 200;

const iso = (ms: number): string => new Date(ms).toISOString();

const oneLine = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();

const timesShown = (screen: string, wanted: string): number =>
  screen.split("\n").filter((line) => line.trim() === wanted).length;

/**
 * Delivers a `/goal` command and waits until one of the accepted lines is on the screen once more than before
 * it was sent, so that the answer to an earlier command proves nothing. Undefined when confirmed, else why not.
 */
const goalCommand = async (
  deps: FlowDeps,
  pane: string,
  command: string,
  accepted: readonly string[],
): Promise<string | undefined> => {
  try {
    if (!(await deps.herdr.panes()).some((item) => item.paneId === pane)) return "pane gone";
    const before = await deps.herdr.read(pane, SCREEN_LINES);
    await deps.herdr.prompt(pane, command, PROMPT_TIMEOUT_MS);
    let screen = "";
    for (let attempt = 0; attempt < READS; attempt++) {
      if (attempt > 0) await deps.clock.sleep(READ_GAP_MS);
      screen = await deps.herdr.read(pane, SCREEN_LINES);
      if (accepted.some((line) => timesShown(screen, line) > timesShown(before, line))) return undefined;
    }
    return screen.split("\n").slice(-10).join(" | ");
  } catch (error) {
    return oneLine(error);
  }
};

const pausable = (status: LaneStatus): status is "working" | "not-done" | "partial-claimed" =>
  status === "working" || status === "not-done" || status === "partial-claimed";

/**
 * Delivers `/goal pause` and marks the lane paused only after the pane screen confirms it. The request is
 * written down first and stays until it is confirmed or taken back, so that `watch` cannot wake the lane.
 */
export const pauseLane = async (deps: FlowDeps, key: string, note?: string): Promise<PauseResult> => {
  const lane = await deps.registry.read(key);
  if (!lane) return { lines: [`PAUSE_REFUSED ${key} unknown lane`], code: 2 };
  if (lane.status === "paused") return { lines: [`PAUSED ${key} already`], code: 0 };
  if (!pausable(lane.status)) return { lines: [`PAUSE_REFUSED ${key} ${lane.status}`], code: 2 };

  let found: LaneStatus = lane.status;
  await deps.registry.update(key, (fresh) => {
    found = fresh.status;
    return pausable(found) ? { ...fresh, pauseAsked: iso(deps.clock.now()) } : null;
  });
  if (!pausable(found)) return { lines: [`PAUSE_REFUSED ${key} ${found}`], code: 2 };
  await continuationSent(deps, key);

  const doubt = await goalCommand(deps, lane.pane, "/goal pause", ["Goal paused.", "No active goal."]);
  if (doubt !== undefined) return { lines: [`PAUSE_UNVERIFIED ${key} ${doubt}`], code: 3 };

  const paused = await deps.registry.update(key, (asked) => {
    const { pausedWork: _pausedWork, ...fresh } = withoutPauseRequest(asked);
    found = fresh.status;
    if (!pausable(fresh.status)) return fresh;
    return { ...withStatus(fresh, "paused", note, iso(deps.clock.now())), pausedFrom: fresh.status };
  });
  if (!paused || !pausable(found)) return { lines: [`PAUSE_REFUSED ${key} ${found}`], code: 2 };

  const lines = [`PAUSED ${key}`];
  try {
    if ((await deps.herdr.agentStatus(lane.pane)) === "working") await deps.herdr.sendKeys(lane.pane, "escape");
  } catch (error) {
    lines.push(`ESCAPE_FAIL ${key} ${oneLine(error)}`);
  }
  return { lines, code: 0 };
};

/** Delivers `/goal resume` and restores the pre-pause status once the pane screen confirms it. */
export const resumeLane = async (deps: FlowDeps, key: string, note?: string): Promise<PauseResult> => {
  const lane = await deps.registry.read(key);
  if (!lane) return { lines: [`RESUME_REFUSED ${key} unknown lane`], code: 2 };
  if (lane.status !== "paused") {
    if (lane.pauseAsked !== undefined) await deps.registry.update(key, withoutPauseRequest);
    return { lines: [`RESUMED ${key} already`], code: 0 };
  }

  const doubt = await goalCommand(deps, lane.pane, "/goal resume", ["Goal resumed.", "No active goal."]);
  if (doubt !== undefined) return { lines: [`RESUME_UNVERIFIED ${key} ${doubt}`], code: 3 };

  const now = deps.clock.now();
  await deps.registry.update(key, ({ pausedFrom, pausedWork: _pausedWork, ...rest }) =>
    rest.status === "paused"
      ? { ...withStatus(rest, pausedFrom ?? "working", note, iso(now)), lastActivityAt: now }
      : null,
  );
  return { lines: [`RESUMED ${key}`], code: 0 };
};
