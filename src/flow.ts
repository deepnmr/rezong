import { fill, type RezongConfig } from "./config.ts";
import { deliver } from "./delivery.ts";
import { enqueue } from "./distill.ts";
import { Herdr } from "./herdr.ts";
import { watchInbox, type LeadSight } from "./inbox.ts";
import { Journal } from "./journal.ts";
import { laneSession, takenSessions } from "./live-session.ts";
import { runTicks } from "./loop.ts";
import type { MonitorDeps } from "./monitors.ts";
import { continueLane } from "./partial.ts";
import { Registry, REOPENED_NOTE, withStatus, type Lane, type Receipt } from "./registry.ts";
import { redact } from "./relay.ts";
import { parseDone, verify, type Check } from "./signals.ts";
import type { Clock, Http, Runner } from "./types.ts";
import { laneWorktrees, removeWorktree, type Worktree } from "./worktrees.ts";

export type FlowDeps = {
  config: RezongConfig;
  herdr: Herdr;
  registry: Registry;
  journal: Journal;
  clock: Clock;
  run: Runner;
  exists?: (path: string) => Promise<boolean>;
  http?: Http;
  /** The host sampler; the real one when absent. */
  host?: MonitorDeps["host"];
};

export type FlowResult = { lines: string[]; code: 0 | 1 | 2 };

const HOOK_TIMEOUT_MS = 60_000;

const minutesMs = (minutes: number): number => minutes * 60_000;

const iso = (ms: number): string => new Date(ms).toISOString();

/** Sets the done claim on a lane; without a key, the open lane owning the caller's pane is used. */
export const claimDone = async (
  deps: FlowDeps,
  key: string | undefined,
  evidence: string,
  callerPane?: string,
): Promise<FlowResult> => {
  const lane = await deps.registry.find(key, callerPane);
  if (typeof lane === "string") return { lines: [`CLAIM_REFUSED ${lane}`], code: 1 };

  const at = iso(deps.clock.now());
  const claimed = await deps.registry.update(lane.key, ({ partial: _partial, ...fresh }) =>
    fresh.status === "closed"
      ? null
      : { ...withStatus(fresh, "done-claimed", undefined, at), claim: { at, evidence }, claimAnnounced: false },
  );
  if (!claimed) return { lines: [`CLAIM_REFUSED ${lane.key} closed`], code: 1 };
  const closes = iso(deps.clock.now() + minutesMs(deps.config.closeAfterMin));
  const line = `CLAIMED ${lane.key} ${at} closes=${closes}`;
  // The lane reads its own claim on its own screen; only a claim made elsewhere has to be sent to it.
  if (callerPane === undefined || callerPane === claimed.pane) return { lines: [line], code: 0 };
  const delivery = await deliver(
    deps.herdr,
    claimed.pane,
    `Your job was claimed done for you. Rest: this lane closes at ${closes} if every done signal holds then.`,
  );
  return { lines: [`${line} delivery=${delivery.outcome}`, ...delivery.lines], code: 0 };
};

/** Objects to a done claim within the close window; clears the claim and sends the lane back to work. */
export const objectDone = async (deps: FlowDeps, key: string, reason: string): Promise<FlowResult> => {
  const lane = await deps.registry.read(key);
  if (!lane) return { lines: [`OBJECT_REFUSED ${key} unknown lane`], code: 1 };
  const now = deps.clock.now();
  let wasClosed = false;
  const objected = await deps.registry.update(key, (fresh) => {
    wasClosed = fresh.status === "closed";
    if (wasClosed) return null;
    const { claim, ...rest } = fresh;
    const claimAt = claim ? Date.parse(claim.at) : Number.NaN;
    // Written so that a missing or unreadable claim time (NaN) counts as too late.
    if (!(now - claimAt <= minutesMs(deps.config.closeAfterMin))) return null;
    return {
      ...withStatus(rest, "working", `objection: ${reason}`, iso(now)),
      objection: { at: iso(now), reason },
      claimAnnounced: false,
    };
  });
  if (wasClosed) return { lines: [`OBJECT_REFUSED ${key} closed`], code: 1 };
  if (!objected) return { lines: [`OBJECT_TOO_LATE ${key}`], code: 2 };
  const delivery = await deliver(
    deps.herdr,
    lane.pane,
    `Done objection: ${reason}. Keep working and claim again with evidence.`,
  );
  return { lines: [`OBJECTED ${key} delivery=${delivery.outcome}`, ...delivery.lines], code: 0 };
};

type CloseResult = FlowResult & {
  /** `skipped`: someone else changed the lane while its signals were being checked. */
  outcome: "closed" | "not-done" | "refused" | "skipped";
  results: Check[];
};

/**
 * Re-verifies every done signal live; closes the lane when all hold, else marks it not-done.
 * `auto` is the close of `watch`: it gives way to an objection or a new claim made during the check, and
 * turns back a lane with unpushed work, which a close by hand only names.
 */
export const closeLane = async (
  deps: FlowDeps,
  key: string,
  note?: string,
  options: { auto?: boolean } = {},
): Promise<CloseResult> => {
  const lane = await deps.registry.read(key);
  if (!lane) return { lines: [`CLOSE_REFUSED ${key} unknown lane`], code: 1, outcome: "refused", results: [] };
  if (lane.status === "closed")
    return { lines: [`CLOSE_REFUSED ${key} closed`], code: 1, outcome: "refused", results: [] };
  const unchanged = (fresh: Lane): boolean => fresh.status === lane.status && fresh.claim?.at === lane.claim?.at;
  const skipped = (lines: string[], results: Check[]): CloseResult => ({
    lines: [...lines, `CLOSE_SKIPPED ${key} changed while its signals were checked`],
    code: 2,
    outcome: "skipped",
    results,
  });
  const turnBack = async (lines: string[], results: Check[], why?: string): Promise<CloseResult> => {
    const back = await deps.registry.update(key, (fresh) =>
      unchanged(fresh) ? withStatus(fresh, "not-done", why, iso(deps.clock.now())) : null,
    );
    return back ? { lines, code: 2, outcome: "not-done", results } : skipped(lines, results);
  };

  const parsed = parseDone(lane.done);
  if ("errors" in parsed) {
    const lines = parsed.errors.map((error) => `SIGNAL FAIL ${lane.done} -> ${error}`);
    const results = parsed.errors.map((error) => ({ signal: lane.done, ok: false, detail: error }));
    return turnBack(lines, results, "done text unparsable");
  }

  const results = await verify(parsed.signals, {
    run: deps.run,
    cwd: lane.cwd,
    ...(deps.exists ? { exists: deps.exists } : {}),
    ...(deps.http ? { http: deps.http } : {}),
  });
  const lines = results.map(
    (result) => `SIGNAL ${result.ok ? "OK" : "FAIL"} ${result.signal} -> ${result.detail}`,
  );
  if (results.some((result) => !result.ok)) return turnBack(lines, results, note);

  const pushedCommits = results.flatMap((result) => result.head ?? []);
  const otherKeys = (await deps.registry.list()).map((item) => item.key).filter((other) => other !== key);
  const trees = await laneWorktrees(deps.run, lane, pushedCommits, { defaultCwd: deps.config.defaultCwd, otherKeys });
  const unpushed = trees.flatMap(({ path, problem }) => (problem !== undefined ? [{ path, problem }] : []));
  lines.push(...unpushed.map(({ path, problem }) => `UNPUSHED ${key} ${path} -> ${problem}`));
  if (options.auto === true && unpushed.length > 0) {
    const checks = unpushed.map(({ path, problem }) => ({
      signal: `unpushed work in ${path}`,
      ok: false,
      detail: problem,
    }));
    return turnBack(lines, [...results, ...checks], "unpushed work");
  }

  // Asked while the pane still lives: a lane is opened again by its session.
  const session = await laneSession(deps, lane, takenSessions(await deps.registry.list(), key));

  // Closed first, tidied after: a second close or an objection arriving now finds the lane closed.
  const closed = await deps.registry.update(key, (fresh) =>
    fresh.status === "closed" || (options.auto === true && !unchanged(fresh))
      ? null
      : {
          ...withStatus(fresh, "closed", note, iso(deps.clock.now())),
          ...(session !== undefined ? { session } : {}),
        },
  );
  if (!closed) return skipped(lines, results);
  try {
    await enqueue(deps.config.stateDir, closed, deps.clock.now());
  } catch (error) {
    lines.push(`DISTILL_QUEUE_FAIL ${key} ${error instanceof Error ? error.message : String(error)}`);
  }

  const { error: hookError, notes } = await runThreadDone(deps, lane, lane.claim?.evidence ?? note ?? "");
  lines.push(...notes.map((said) => `HOOK_NOTE ${key} threadDone ${said}`));
  if (hookError !== undefined) lines.push(`HOOK_FAIL ${key} threadDone ${hookError}`);

  let tab: Receipt["tab"] = "gone";
  let tabCloseError: string | undefined;
  try {
    const panes = await deps.herdr.panes();
    const mine = panes.some((pane) => pane.paneId === lane.pane);
    const others = panes.some((pane) => pane.tabId === lane.tab && pane.paneId !== lane.pane);
    // The tab goes only when nothing but the lane lives in it; a lead or a split of the owner stays.
    if (mine) {
      await (wasAdopted(lane) || others ? deps.herdr.paneClose(lane.pane) : deps.herdr.tabClose(lane.tab));
      tab = "closed";
    }
  } catch (error) {
    tab = "open";
    tabCloseError = String(error instanceof Error ? error.message : error);
  }
  for (const tree of trees) {
    if (!tree.named || tree.problem !== undefined) continue;
    const kept =
      tabCloseError !== undefined
        ? `its pane was not closed: ${tabCloseError}`
        : ((await userOf(deps, lane, tree)) ?? (await removeWorktree(deps.run, tree)));
    lines.push(
      kept === undefined ? `WORKTREE_REMOVED ${key} ${tree.path}` : `WORKTREE_KEPT ${key} ${tree.path} -> ${kept}`,
    );
  }

  const summary = {
    checks: results,
    ...(note !== undefined ? { note } : {}),
    ...(hookError !== undefined ? { hookError } : {}),
    ...(tabCloseError !== undefined ? { tabCloseError } : {}),
  };
  const receipt: Receipt = { at: iso(deps.clock.now()), tab, ...summary };
  await deps.registry.update(key, (fresh) => ({ ...fresh, receipt }));
  lines.push(`CLOSED ${key} ${JSON.stringify(summary)}`);
  return { lines, code: 0, outcome: "closed", results };
};

/**
 * An adopted lane was given a pane in a tab that may hold others, even the lead; a launched one owns its tab,
 * and so does an adopted one that was opened again, since `reopen` makes a tab for it.
 */
const wasAdopted = (lane: Lane): boolean =>
  lane.history[0]?.note === "adopted" && !lane.history.some((item) => item.note === REOPENED_NOTE);

/** Who besides the lane is still working in the tree. */
const userOf = async (deps: FlowDeps, lane: Lane, tree: Worktree): Promise<string | undefined> => {
  const inside = (cwd: string | undefined): boolean => cwd === tree.path || cwd?.startsWith(`${tree.path}/`) === true;
  const other = (await deps.registry.list()).find(
    (item) => item.key !== lane.key && item.status !== "closed" && inside(item.cwd),
  );
  if (other) return `the lane ${other.key} is working in it`;
  try {
    const agent = (await deps.herdr.agents()).find((pane) => pane.paneId !== lane.pane && inside(pane.cwd));
    return agent && `the agent in ${agent.paneId} is working in it`;
  } catch (error) {
    return `herdr cannot be asked: ${error instanceof Error ? error.message : String(error)}`;
  }
};

/**
 * Runs `hooks.threadDone`; the error if it failed, else the `MARK_FAIL` lines of `rezong thread-done`, which nobody
 * would see otherwise. A hook that wants a thread needs a lane that has one.
 */
const runThreadDone = async (deps: FlowDeps, lane: Lane, text: string): Promise<{ error?: string; notes: string[] }> => {
  const hook = deps.config.hooks.threadDone;
  if (!hook || (!lane.thread && hook.some((argument) => argument.includes("{thread}")))) return { notes: [] };
  const ids = [lane.pane, lane.tab, deps.config.leadPane];
  const argv = fill(hook, { thread: lane.thread ?? "", key: lane.key, text: redact(text, { ids }) });
  const { code, out, err } = await deps.run(argv, { timeoutMs: HOOK_TIMEOUT_MS });
  if (code === 0) return { notes: out.split("\n").filter((line) => line.startsWith("MARK_FAIL ")) };
  const said = (err.trim() || out.trim()).replace(/\s+/g, " ").slice(-300);
  return { error: said === "" ? `exit ${code}` : `exit ${code}: ${said}`, notes: [] };
};

/** One watch pass: announce fresh claims, auto-close ripe ones, flag failing ones, send partly finished lanes on. */
export const watchTick = async (deps: FlowDeps, nowMs: number): Promise<string[]> => {
  const lines: string[] = [];
  for (const lane of await deps.registry.list()) {
    try {
      await watchLane(deps, lane, nowMs, lines);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lines.push(`LANE_CHECK_FAIL ${lane.key} ${message.replace(/\s+/g, " ")}`);
    }
  }
  return lines;
};

const watchLane = async (deps: FlowDeps, lane: Lane, nowMs: number, lines: string[]): Promise<void> => {
  if (lane.status === "partial-claimed") return continueLane(deps, lane, nowMs, lines);
  if (lane.status !== "done-claimed" || !lane.claim) return;

  const claimAt = Date.parse(lane.claim.at);
  const closesAt = claimAt + minutesMs(deps.config.closeAfterMin);
  if (lane.claimAnnounced !== true) {
    await deps.registry.update(lane.key, (fresh) =>
      fresh.claim?.at === lane.claim?.at ? { ...fresh, claimAnnounced: true } : null,
    );
    const closes = Number.isFinite(closesAt) ? iso(closesAt) : "never";
    lines.push(
      `LANE_DONE_CLAIMED ${lane.key} pane=${lane.pane} closes=${closes} evidence=${JSON.stringify(lane.claim.evidence)}`,
    );
  }

  if (!(nowMs > closesAt)) return;

  const closed = await closeLane(deps, lane.key, undefined, { auto: true });
  lines.push(...closed.lines);
  if (closed.outcome === "refused" || closed.outcome === "skipped") return;
  if (closed.outcome === "closed") {
    lines.push(`LANE_CLOSED ${lane.key}`);
    return;
  }
  const failing = closed.results.filter((result) => !result.ok);
  const first = failing[0];
  const details = failing.map((result) => `${result.signal} -> ${result.detail}`).join("; ");
  const delivery = await deliver(
    deps.herdr,
    lane.pane,
    `Done check failed: ${details}. Keep working and claim again with evidence.`,
  );
  lines.push(...delivery.lines);
  lines.push(`LANE_NOT_DONE ${lane.key} ${first ? first.signal : lane.done} delivery=${delivery.outcome}`);
};

/** New lane reports, then the claims. Reports that cannot be read fail the tick, but only after the claims were seen to. */
export const watchPass = async (
  deps: FlowDeps,
  print: (line: string) => void,
  sight: LeadSight = { missed: 0 },
): Promise<string[]> => {
  try {
    const { unreadable } = await deps.registry.scan();
    for (const { key, message } of unreadable)
      if (!sight.namedUnreadable?.includes(key)) print(`LANE_UNREADABLE ${key} ${message}`);
    sight.namedUnreadable = unreadable.map(({ key }) => key);
    await watchInbox(deps, print, sight);
  } finally {
    for (const line of await watchTick(deps, deps.clock.now())) print(line);
  }
  return [];
};

/** Runs watch passes forever, 30 s apart. */
export const watchLoop = (deps: FlowDeps): Promise<never> => {
  const print = (line: string): void => console.log(line);
  const sight: LeadSight = { missed: 0 };
  return runTicks(deps.clock, 30_000, "watch", () => watchPass(deps, print, sight), print);
};
