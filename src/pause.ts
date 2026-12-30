import type { FlowDeps } from "./flow.ts";
import { withStatus, type Lane } from "./registry.ts";

export type PauseResult = { lines: string[]; code: 0 | 2 | 3 };

const PROMPT_TIMEOUT_MS = 15_000;
const READS = 8;
const READ_GAP_MS = 700;

const iso = (ms: number): string => new Date(ms).toISOString();

const confirmOnScreen = async (
  deps: FlowDeps,
  pane: string,
  accepted: readonly string[],
): Promise<{ confirmed: boolean; lastScreen: string }> => {
  let lastScreen = "";
  for (let attempt = 0; attempt < READS; attempt++) {
    if (attempt > 0) await deps.clock.sleep(READ_GAP_MS);
    lastScreen = await deps.herdr.read(pane, 10);
    const confirmed = lastScreen
      .split("\n")
      .some((line) => accepted.includes(line.trim()));
    if (confirmed) return { confirmed: true, lastScreen };
  }
  return { confirmed: false, lastScreen };
};

const paneGone = async (deps: FlowDeps, pane: string): Promise<boolean> =>
  !(await deps.herdr.panes()).some((item) => item.paneId === pane);

/** Delivers `/goal pause` and marks the lane paused only after the pane screen confirms it. */
export const pauseLane = async (deps: FlowDeps, key: string, note?: string): Promise<PauseResult> => {
  const lane = await deps.registry.read(key);
  if (!lane) return { lines: [`PAUSE_REFUSED ${key} unknown lane`], code: 2 };
  if (lane.status === "paused") return { lines: [`PAUSED ${key} already`], code: 0 };
  if (await paneGone(deps, lane.pane)) return { lines: [`PAUSE_UNVERIFIED ${key} pane gone`], code: 3 };

  await deps.herdr.prompt(lane.pane, "/goal pause", PROMPT_TIMEOUT_MS);
  const { confirmed, lastScreen } = await confirmOnScreen(deps, lane.pane, ["Goal paused.", "No active goal."]);
  if (!confirmed) {
    return { lines: [`PAUSE_UNVERIFIED ${key} ${lastScreen.split("\n").join(" | ")}`], code: 3 };
  }

  const pausedFrom: "working" | "not-done" =
    lane.status === "working" || lane.status === "not-done" ? lane.status : "working";
  const paused: Lane = { ...withStatus(lane, "paused", note, iso(deps.clock.now())), pausedFrom };
  await deps.registry.write(paused);
  await deps.herdr.sendKeys(lane.pane, "escape");
  return { lines: [`PAUSED ${key}`], code: 0 };
};

/** Delivers `/goal resume` and restores the pre-pause status once the pane screen confirms it. */
export const resumeLane = async (deps: FlowDeps, key: string, note?: string): Promise<PauseResult> => {
  const lane = await deps.registry.read(key);
  if (!lane) return { lines: [`RESUME_REFUSED ${key} unknown lane`], code: 2 };
  if (lane.status !== "paused") return { lines: [`RESUMED ${key} already`], code: 0 };
  if (await paneGone(deps, lane.pane)) return { lines: [`RESUME_UNVERIFIED ${key} pane gone`], code: 3 };

  await deps.herdr.prompt(lane.pane, "/goal resume", PROMPT_TIMEOUT_MS);
  const { confirmed, lastScreen } = await confirmOnScreen(deps, lane.pane, ["Goal resumed.", "No active goal."]);
  if (!confirmed) {
    return { lines: [`RESUME_UNVERIFIED ${key} ${lastScreen.split("\n").join(" | ")}`], code: 3 };
  }

  const now = deps.clock.now();
  const { pausedFrom: _pausedFrom, ...rest } = lane;
  const resumed: Lane = {
    ...withStatus(rest as Lane, lane.pausedFrom ?? "working", note, iso(now)),
    lastActivityAt: now,
  };
  await deps.registry.write(resumed);
  return { lines: [`RESUMED ${key}`], code: 0 };
};
