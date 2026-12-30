import { fill, type RezongConfig } from "./config.ts";
import { Herdr } from "./herdr.ts";
import { Journal } from "./journal.ts";
import { Registry, withStatus, type Lane } from "./registry.ts";
import { parseDone, realExists, verify } from "./signals.ts";
import type { Clock, Runner } from "./types.ts";

export type FlowDeps = {
  config: RezongConfig;
  herdr: Herdr;
  registry: Registry;
  journal: Journal;
  clock: Clock;
  run: Runner;
  exists?: (path: string) => Promise<boolean>;
};

export type FlowResult = { lines: string[]; code: 0 | 1 | 2 };

/** A lane plus the watch bookkeeping field (kept in the same JSON file; unknown to the base type). */
type WatchedLane = Lane & { claimAnnounced?: boolean };

const PROMPT_TIMEOUT_MS = 15_000;

// A vanished pane must never kill the watch loop: delivery failures become lines, not exceptions.
const promptSafely = async (deps: FlowDeps, pane: string, text: string): Promise<string[]> => {
  try {
    await deps.herdr.prompt(pane, text, PROMPT_TIMEOUT_MS);
    return [];
  } catch (error) {
    return [`PROMPT_FAIL ${pane} ${error instanceof Error ? error.message : String(error)}`];
  }
};

const minutesMs = (minutes: number): number => minutes * 60_000;

const iso = (ms: number): string => new Date(ms).toISOString();

/** Sets the done claim on a lane; without a key, the lane owning the caller's pane is used. */
export const claimDone = async (
  deps: FlowDeps,
  key: string | undefined,
  evidence: string,
  callerPane?: string,
): Promise<FlowResult> => {
  let lane: Lane | null = null;
  if (key !== undefined) {
    lane = await deps.registry.read(key);
    if (!lane) return { lines: [`CLAIM_REFUSED ${key} unknown lane`], code: 1 };
  } else {
    if (!callerPane) return { lines: ["CLAIM_REFUSED no key and no caller pane"], code: 1 };
    lane = (await deps.registry.list()).find((item) => item.pane === callerPane) ?? null;
    if (!lane) return { lines: [`CLAIM_REFUSED no lane for pane ${callerPane}`], code: 1 };
  }
  if (lane.status === "closed") return { lines: [`CLAIM_REFUSED ${lane.key} closed`], code: 1 };

  const at = iso(deps.clock.now());
  const claimed: WatchedLane = {
    ...withStatus(lane, "done-claimed", undefined, at),
    claim: { at, evidence },
    claimAnnounced: false,
  };
  await deps.registry.write(claimed);
  return { lines: [`CLAIMED ${lane.key} ${at}`], code: 0 };
};

/** Objects to a done claim within the close window; clears the claim and sends the lane back to work. */
export const objectDone = async (deps: FlowDeps, key: string, reason: string): Promise<FlowResult> => {
  const lane = await deps.registry.read(key);
  if (!lane) return { lines: [`OBJECT_REFUSED ${key} unknown lane`], code: 1 };
  const now = deps.clock.now();
  const claimAt = lane.claim ? Date.parse(lane.claim.at) : Number.NaN;
  const inWindow =
    Number.isFinite(claimAt) && now - claimAt <= minutesMs(deps.config.closeAfterMin);
  if (!lane.claim || !inWindow) return { lines: [`OBJECT_TOO_LATE ${key}`], code: 2 };

  const { claim: _claim, ...rest } = lane as WatchedLane;
  const objected: WatchedLane = {
    ...withStatus(rest as Lane, "working", `objection: ${reason}`, iso(now)),
    objection: { at: iso(now), reason },
    claimAnnounced: false,
  };
  await deps.registry.write(objected);
  const delivery = await promptSafely(
    deps,
    lane.pane,
    `Done objection: ${reason}. Keep working and claim again with evidence.`,
  );
  return { lines: [`OBJECTED ${key}`, ...delivery], code: 0 };
};

type CloseResult = FlowResult & { results: { signal: string; ok: boolean; detail: string }[] };

/** Re-verifies every done signal live; closes the lane when all hold, else marks it not-done. */
export const closeLane = async (deps: FlowDeps, key: string, note?: string): Promise<CloseResult> => {
  const lane = await deps.registry.read(key);
  if (!lane) return { lines: [`CLOSE_REFUSED ${key} unknown lane`], code: 1, results: [] };
  const exists = deps.exists ?? realExists;
  const now = deps.clock.now();

  const parsed = parseDone(lane.done);
  if ("errors" in parsed) {
    const lines = parsed.errors.map((error) => `SIGNAL FAIL ${lane.done} -> ${error}`);
    await deps.registry.write(withStatus(lane, "not-done", "done text unparsable", iso(now)));
    return { lines, code: 2, results: parsed.errors.map((error) => ({ signal: lane.done, ok: false, detail: error })) };
  }

  const results = await verify(parsed.signals, deps.run, exists);
  const lines = results.map(
    (result) => `SIGNAL ${result.ok ? "OK" : "FAIL"} ${result.signal} -> ${result.detail}`,
  );
  if (results.some((result) => !result.ok)) {
    await deps.registry.write(withStatus(lane, "not-done", note, iso(now)));
    return { lines, code: 2, results };
  }

  if (deps.config.hooks.threadDone) {
    const text = lane.claim?.evidence ?? note ?? "";
    const argv = fill(deps.config.hooks.threadDone, {
      thread: lane.thread ?? "",
      key: lane.key,
      text,
    });
    await deps.run(argv);
  }

  let tabCloseError: string | undefined;
  try {
    const panes = await deps.herdr.panes();
    if (panes.some((pane) => pane.tabId === lane.tab)) await deps.herdr.tabClose(lane.tab);
  } catch (error) {
    tabCloseError = String(error instanceof Error ? error.message : error);
  }

  await deps.registry.write(withStatus(lane, "closed", note, iso(now)));
  const summary = {
    checks: results,
    ...(note !== undefined ? { note } : {}),
    ...(tabCloseError !== undefined ? { tabCloseError } : {}),
  };
  lines.push(`CLOSED ${key} ${JSON.stringify(summary)}`);
  return { lines, code: 0, results };
};

/** One watch pass: announce fresh claims, auto-close ripe ones, flag failing ones. */
export const watchTick = async (deps: FlowDeps, nowMs: number): Promise<string[]> => {
  const lines: string[] = [];
  for (const lane of (await deps.registry.list()) as WatchedLane[]) {
    if (lane.status !== "done-claimed" || !lane.claim) continue;

    if (lane.claimAnnounced !== true) {
      lines.push(`LANE_DONE_CLAIMED ${lane.key}`);
      const announced: WatchedLane = { ...lane, claimAnnounced: true };
      await deps.registry.write(announced);
    }

    const claimAt = Date.parse(lane.claim.at);
    if (!Number.isFinite(claimAt) || nowMs - claimAt <= minutesMs(deps.config.closeAfterMin)) continue;

    const closed = await closeLane(deps, lane.key);
    lines.push(...closed.lines);
    if (closed.code === 0) {
      lines.push(`LANE_CLOSED ${lane.key}`);
      continue;
    }
    const failing = closed.results.filter((result) => !result.ok);
    const first = failing[0];
    const details = failing.map((result) => `${result.signal} -> ${result.detail}`).join("; ");
    lines.push(
      ...(await promptSafely(
        deps,
        lane.pane,
        `Done check failed: ${details}. Keep working and claim again with evidence.`,
      )),
    );
    lines.push(`LANE_NOT_DONE ${lane.key} ${first ? first.signal : lane.done}`);
  }
  return lines;
};

/** Runs watch ticks forever, 30 s apart, printing each tick's lines. */
export const watchLoop = async (deps: FlowDeps): Promise<never> => {
  for (;;) {
    const lines = await watchTick(deps, deps.clock.now());
    for (const line of lines) console.log(line);
    await deps.clock.sleep(30_000);
  }
};
