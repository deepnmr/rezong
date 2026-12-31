// Claims for part of a job, and how watch goes on with the rest, per docs/SPEC.md "Partial claims".

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { deliver } from "./delivery.ts";
import type { FlowDeps, FlowResult } from "./flow.ts";
import { readLaneReport, type LaneReport } from "./lane-report.ts";
import { FOOTER_START } from "./launch.ts";
import { realHost, roomReasons } from "./monitors.ts";
import { withStatus, type Continuation, type Lane, type PartialClaim, type Progress } from "./registry.ts";

/**
 * Longer than any delivery or pause takes. The registry lock is given up after 10 s, so it cannot be held
 * while a text is sent; an unfinished continuation or a requested pause on the lane does that job instead.
 */
const UNDER_WAY_MS = 60_000;
const WAIT_STEP_MS = 500;
const HOUR = 3_600_000;

const PAUSE_ASKED = "a pause was asked for and never confirmed: pause it again, or resume it";

const iso = (ms: number): string => new Date(ms).toISOString();

const recent = (at: string, nowMs: number): boolean => nowMs - Date.parse(at) < UNDER_WAY_MS;

const shown = ({ done, total }: Progress): string => `${done}/${total}`;

/** `P/N`: P of N parts are finished, and at least one is not. A string says what is wrong. */
export const parseProgress = (text: string): Progress | string => {
  const match = /^(\d+)\/(\d+)$/.exec(text.trim());
  if (!match) return `takes <finished>/<all>, got "${text}"`;
  const [done, total] = [Number(match[1]), Number(match[2])];
  return done < total ? { done, total } : `${text} leaves nothing open: claim without --partial`;
};

export const claimPartial = async (
  deps: FlowDeps,
  key: string | undefined,
  given: { progress: Progress; remaining: string[]; evidence?: string },
  callerPane?: string,
): Promise<FlowResult> => {
  const lane = await deps.registry.find(key, callerPane);
  if (typeof lane === "string") return { lines: [`CLAIM_REFUSED ${lane}`], code: 1 };
  const at = iso(deps.clock.now());
  const claimed = await deps.registry.update(lane.key, ({ claim: _claim, claimAnnounced: _said, ...fresh }) => {
    if (fresh.status === "closed") return null;
    const partial: PartialClaim = { at, ...given };
    return fresh.status === "paused"
      ? { ...fresh, partial, pausedFrom: "partial-claimed" }
      : withStatus({ ...fresh, partial }, "partial-claimed", undefined, at);
  });
  if (!claimed) return { lines: [`CLAIM_REFUSED ${lane.key} closed`], code: 1 };
  const paused = claimed.status === "paused" ? " paused" : "";
  const line = `PARTIAL_CLAIMED ${lane.key} ${at} progress=${shown(given.progress)} remaining=${given.remaining.length}${paused}`;
  return { lines: [line], code: 0 };
};

/** Whether another process is sending this lane its remaining items at this moment. */
export const beingContinued = (lane: Lane, nowMs: number): boolean => {
  const last = lane.continued?.at(-1);
  return last !== undefined && last.delivery === undefined && recent(last.at, nowMs);
};

export const continuationSent = async (deps: FlowDeps, key: string): Promise<void> => {
  for (;;) {
    const lane = await deps.registry.read(key);
    if (!lane || !beingContinued(lane, deps.clock.now())) return;
    await deps.clock.sleep(WAIT_STEP_MS);
  }
};

/** The lane without a requested pause and without what `watch` held back because of it. */
export const withoutPauseRequest = ({ pauseAsked: _asked, ...lane }: Lane): Lane => {
  if (lane.partial?.held !== PAUSE_ASKED) return lane;
  const { held: _held, ...partial } = lane.partial;
  return { ...lane, partial };
};

/** New work on an old lane: the time and the number of continuations count from here. */
export const withNewWork = (lane: Lane, atIso: string): Lane => {
  const { partial: _partial, continued: _continued, ...kept } = withoutPauseRequest(lane);
  return { ...kept, workSince: atIso };
};

const plain = (text: string): string => text.trim().replace(/\s+/g, " ").toLowerCase();

const sameItems = (left: readonly string[], right: readonly string[]): boolean => {
  const [a, b] = [left, right].map((items) => [...new Set(items.map(plain))].sort());
  return JSON.stringify(a) === JSON.stringify(b);
};

/** The remaining items the lane can do itself: not marked `owner:` and not among the report's owner decisions. */
const ownItems = (remaining: readonly string[], report: LaneReport | undefined): string[] => {
  const decisions = new Set(report?.ownerDecisions.map(plain));
  return remaining.filter((item) => !/^owner\s*:/i.test(item.trim()) && !decisions.has(plain(item)));
};

const NO_RETRY = [
  /\b(?:do not|don't|never|must not)\s+(?:automatically\s+)?(?:retry|re-?run|repeat|try again|continue automatically)\b/i,
  /\b(?:no|without)\s+(?:automatic\s+)?(?:retry|retries|re-?runs?|continuation)\b/i,
  /재시도\s*(?:는|를|은|을)?\s*(?:금지|하지|없이|불가)/,
  /다시\s*(?:시도|실행)\s*(?:하지|금지)/,
  /자동(?:으로)?\s*(?:이어|재시도|반복)\S*\s*(?:하지|가지|금지)/,
];

/** Why the words the lane was given forbid another go; the footer rezong added is not the owner's word. */
const briefForbids = async (lane: Lane, stateDir: string): Promise<string | undefined> => {
  let brief: string;
  try {
    brief = await readFile(lane.brief, "utf8");
  } catch {
    return "its brief cannot be read";
  }
  const reopened = await readFile(join(stateDir, "lanes", `${lane.key}.reopen.md`), "utf8").catch(() => "");
  const words = [brief, reopened].map((text) => text.split(FOOTER_START)[0]).join("\n");
  return NO_RETRY.some((pattern) => pattern.test(words)) ? "its brief forbids another try" : undefined;
};

const sinceOf = (lane: Lane): number => Date.parse(lane.workSince ?? lane.openedAt);

const overTime = (deps: FlowDeps, lane: Lane, nowMs: number): boolean =>
  !(nowMs - sinceOf(lane) <= deps.config.continueMaxHours * HOUR);

const judge = async (
  deps: FlowDeps,
  lane: Lane,
  partial: PartialClaim,
  nowMs: number,
): Promise<{ held: string } | { items: string[] }> => {
  const { config } = deps;
  const { progress, remaining } = partial;
  const sent = lane.continued ?? [];
  const last = sent.at(-1);
  if (last?.claimAt === partial.at) return { held: "a continuation was cut off, it is not known whether its text arrived" };
  if (lane.pauseAsked !== undefined) return { held: PAUSE_ASKED };
  if (sent.length >= config.continueMax) return { held: `it was continued ${sent.length} times already` };
  if (overTime(deps, lane, nowMs)) return { held: `it has been at this job for more than ${config.continueMaxHours} hours` };
  if (progress.done === 0) return { held: "it made no progress" };
  if (last && progress.done <= last.progress.done)
    return { held: `it got no further than ${shown(last.progress)} since the last continuation` };
  if (last && sameItems(last.remaining, remaining)) return { held: "the same items are left as last time" };

  const found = await readLaneReport(lane, config.stateDir);
  const report = "report" in found ? found.report : undefined;
  const items = ownItems(remaining, report);
  if (items.length === 0) return { held: "what is left is for the owner to settle" };
  const forbidden = await briefForbids(lane, config.stateDir);
  if (forbidden !== undefined) return { held: forbidden };

  const effects = (await deps.journal.checkpoints(lane.key))
    .filter((step) => Date.parse(step.at) >= sinceOf(lane))
    .flatMap((step) => step.remoteEffects);
  if (effects.length > 0) return { held: `it changed things elsewhere: ${effects.join("; ")}` };
  if ("problem" in found) return { held: found.problem };
  if (found.writtenAt < Math.max(sinceOf(lane), last ? Date.parse(last.at) : 0))
    return { held: `its report ${found.path} is older than this round of work` };
  if (found.report.status !== "partial") return { held: `its report says ${found.report.status}, not partial` };
  if (found.report.externalEffects) return { held: "its report says that it changed something outside its own files" };
  return { items };
};

const continuationText = ({ progress }: PartialClaim, items: readonly string[]): string =>
  `You claimed ${shown(progress)} of your job. Go on now with only what is left: ` +
  `${items.map((item, at) => `(${at + 1}) ${item.trim()}`).join(" ")}. ` +
  "Look at your checkpoints first and do nothing twice that is finished. " +
  "Then write your report anew and claim again, with --partial if something is still left.";

/** One look at a lane that claimed part of its job: announce it, then send it on or leave it to the lead. */
export const continueLane = async (deps: FlowDeps, lane: Lane, nowMs: number, lines: string[]): Promise<void> => {
  const { registry, config } = deps;
  const { key, partial } = lane;
  if (lane.status !== "partial-claimed" || !partial) return;

  const isSame = (fresh: Lane): boolean => fresh.status === "partial-claimed" && fresh.partial?.at === partial.at;
  const mark = (change: Partial<PartialClaim>): Promise<Lane | null> =>
    registry.update(key, (fresh) => (isSame(fresh) ? { ...fresh, partial: { ...partial, ...fresh.partial, ...change } } : null));
  const hold = async (reason: string): Promise<void> => {
    const held = reason.replace(/\s+/g, " ");
    if (await mark({ held })) lines.push(`LANE_PARTIAL_HELD ${key} ${held}`);
  };

  if (partial.announced !== true && (await mark({ announced: true }))) {
    const evidence = partial.evidence !== undefined ? ` evidence=${JSON.stringify(partial.evidence)}` : "";
    lines.push(
      `LANE_PARTIAL_CLAIMED ${key} pane=${lane.pane} progress=${shown(partial.progress)} remaining=${JSON.stringify(partial.remaining)}${evidence}`,
    );
  }
  if (partial.held !== undefined || beingContinued(lane, nowMs)) return;
  if (lane.pauseAsked !== undefined && recent(lane.pauseAsked, nowMs)) return;
  // The claim is made from inside a turn; text typed before its end could not be seen to arrive.
  if (!overTime(deps, lane, nowMs) && (await deps.herdr.agentStatus(lane.pane)) === "working") return;

  const verdict = await judge(deps, lane, partial, nowMs);
  if ("held" in verdict) return hold(verdict.held);

  const host = deps.host ?? realHost(deps.run, config.stateDir);
  const full = await roomReasons({ config, herdr: deps.herdr, host }, 0);
  if (full.length > 0) {
    if (partial.waiting !== true && (await mark({ waiting: true })))
      lines.push(`LANE_CONTINUE_WAITS ${key} ${full.join(", ")}`);
    return;
  }

  const begun: Continuation = {
    claimAt: partial.at,
    at: iso(deps.clock.now()),
    progress: partial.progress,
    remaining: partial.remaining,
    text: continuationText(partial, verdict.items),
  };
  const started = await registry.update(key, (fresh) =>
    isSame(fresh) && fresh.pauseAsked === undefined && fresh.continued?.at(-1)?.claimAt !== partial.at
      ? { ...fresh, continued: [...(fresh.continued ?? []), begun] }
      : null,
  );
  if (!started) return;

  const delivery = await deliver(deps.herdr, lane.pane, begun.text);
  const number = `${started.continued?.length}/${config.continueMax}`;
  await registry.update(key, (fresh) => {
    const continued = fresh.continued?.map((item) =>
      item.claimAt === begun.claimAt ? { ...item, delivery: delivery.outcome } : item,
    );
    const next: Lane = { ...fresh, ...(continued ? { continued } : {}) };
    return isSame(fresh) && delivery.outcome !== "failed"
      ? withStatus(next, "working", `continued ${number}`, iso(deps.clock.now()))
      : next;
  });
  lines.push(...delivery.lines);
  lines.push(`LANE_CONTINUED ${key} ${number} progress=${shown(partial.progress)} delivery=${delivery.outcome}`);
  if (delivery.outcome === "failed") await hold("the text about what is left could not be delivered");
};
