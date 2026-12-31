import { readFile } from "node:fs/promises";
import { freemem, loadavg, totalmem } from "node:os";

import { fill, type RezongConfig } from "./config.ts";
import { deliver } from "./delivery.ts";
import type { Herdr, Pane } from "./herdr.ts";
import type { Journal, ReportKind } from "./journal.ts";
import { type Lane, Registry, REOPENED_NOTE } from "./registry.ts";
import { redact } from "./relay.ts";
import { describeDropped, filterLines } from "./secret-scan.ts";
import type { Clock, Runner } from "./types.ts";

/** One sample of the host: 1-minute load, free memory percent, free disk gigabytes. */
export type HostSample = { load1: number; memFreePct: number; diskFreeGb: number };

export type MonitorDeps = {
  config: RezongConfig;
  herdr: Herdr;
  registry: Registry;
  journal: Journal;
  clock: Clock;
  run: Runner;
  /** Host sampler; tests inject a sync one, `realHost` returns an async one. */
  host: () => HostSample | Promise<HostSample>;
};

const MINUTE = 60_000;
const LOST_NOTE = "LOST";
const HOOK_TIMEOUT_MS = 60_000;
const DEAD_REPEAT_MS = 60 * MINUTE;
const UNKNOWN_TICKS = 3;
const STUCK_AFTER_MS = 10 * MINUTE;
const NUDGES = 2;
/** In steps of `nudgeAfterMin`: nudged after one and two of them, given to the lead after four. */
const SILENT_AFTER_STEPS = 4;
/** After such a report the next word is the lead's. */
const AWAITS_LEAD: readonly ReportKind[] = ["question", "blocker", "halted", "done"];

const skippedByConfig = (config: RezongConfig, pane: Pane): boolean =>
  config.ignorePanes.includes(pane.paneId) ||
  (config.workspaces.length > 0 && !config.workspaces.includes(pane.workspaceId));

const PAUSED_WORK_TICKS = 2;

/** Reports, once per pause, a paused lane seen at work on two ticks in a row. The pause itself stands. */
const pausedLines = async (registry: Registry, lane: Lane, pane: Pane): Promise<string[]> => {
  const seen = lane.pausedWork ?? 0;
  if (seen >= PAUSED_WORK_TICKS) return [];
  const next = pane.agentStatus === "working" ? seen + 1 : 0;
  if (next === seen) return [];
  const counted = await registry.update(lane.key, (fresh) =>
    fresh.status === "paused" ? { ...fresh, pausedWork: next } : null,
  );
  return counted && next === PAUSED_WORK_TICKS ? [`PAUSED_BUT_WORKING ${lane.key} pane=${lane.pane}`] : [];
};

/** Runs a posting hook; returns why it failed in one line, or undefined when it exited 0. */
const hookFailure = async (run: Runner, argv: readonly string[]): Promise<string | undefined> => {
  let reason: string;
  try {
    const { code, err } = await run(argv, { timeoutMs: HOOK_TIMEOUT_MS });
    if (code === 0) return undefined;
    reason = err.trim() || `exit ${code}`;
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  return reason.split("\n")[0];
};

/** The report as the thread may see it: unfit lines left out and counted, local paths and pane ids covered. */
const postText = (report: string, ids: string[]): string => {
  const { lines, dropped } = filterLines(report);
  const left = describeDropped(dropped);
  return redact([...lines, ...(left !== undefined ? [`[${left}]`] : [])].join("\n"), { ids });
};

/**
 * One freshness sweep over lanes with status `working` or `not-done`.
 * Two clocks run: a lane whose agent is not at work is nudged when it goes quiet and in the end given to the lead, and the
 * latest report is posted through `hooks.threadReply` once the last post is old enough, at work or not.
 * A lane standing at a question or permission prompt gets no text, which would be taken for the answer: the lead is told once.
 * Lanes whose pane vanished are reported once, recorded in history.
 * Of paused lanes it only reports those that work all the same.
 */
export const freshnessTick = async (deps: MonitorDeps): Promise<string[]> => {
  const { config, herdr, registry, journal, clock, run } = deps;
  const now = clock.now();
  const nudgeMs = config.nudgeAfterMin * MINUTE;
  const postMs = config.postAfterMin * MINUTE;
  const panes = await herdr.panes();
  const lines: string[] = [];

  for (const { key } of await registry.list()) {
    // Deliveries to the lanes before this one take seconds, so each lane is read when its turn comes.
    const lane = await registry.read(key);
    if (!lane) continue;
    if (lane.status !== "working" && lane.status !== "not-done" && lane.status !== "paused") continue;
    if (config.ignorePanes.includes(lane.pane)) continue;

    const pane = panes.find((item) => item.paneId === lane.pane);
    if (lane.status === "paused") {
      if (pane && !skippedByConfig(config, pane)) lines.push(...(await pausedLines(registry, lane, pane)));
      continue;
    }
    if (!pane) {
      const lastOf = (note: string): number => lane.history.findLastIndex((item) => item.note === note);
      if (lastOf(LOST_NOTE) <= lastOf(REOPENED_NOTE)) {
        const lost = await registry.update(key, (fresh) =>
          fresh.status !== lane.status || fresh.pane !== lane.pane
            ? null
            : {
                ...fresh,
                history: [...fresh.history, { at: new Date(now).toISOString(), status: fresh.status, note: LOST_NOTE }],
              },
        );
        if (lost) lines.push(`LOST ${lane.key}`);
      }
      continue;
    }
    if (config.workspaces.length > 0 && !config.workspaces.includes(pane.workspaceId)) continue;

    const atWork = pane.agentStatus === "working";
    const report = await journal.lastReport(lane.key);
    const reportAt = report ? Date.parse(report.at) : 0;
    const turnedAt = Date.parse(lane.history.at(-1)?.at ?? "") || 0;
    const activeAt = atWork ? now : Math.max(lane.lastActivityAt, reportAt, turnedAt);
    const quiet = now - activeAt;
    const patch: Partial<Lane> = atWork ? { lastActivityAt: now } : {};

    const isBlocked = pane.agentStatus === "blocked";
    if (isBlocked) {
      const since = lane.blocked?.since ?? now;
      const told = lane.blocked?.told === true || now - since >= STUCK_AFTER_MS;
      patch.blocked = { since, told };
      if (told && lane.blocked?.told !== true)
        lines.push(`STUCK ${lane.key} pane=${lane.pane} blocked=${Math.floor((now - since) / MINUTE)}m`);
    }

    const answeredAt = Math.max(turnedAt, lane.toldAt ?? 0);
    const awaitsLead = report !== undefined && AWAITS_LEAD.includes(report.kind) && reportAt >= answeredAt;
    const nudgedAt = lane.lastNudgeAt ?? 0;
    const nudges = nudgedAt > activeAt ? (lane.nudges ?? 1) : 0;
    const mayNudge = !atWork && !isBlocked && !awaitsLead && (lane.silentToldAt ?? 0) <= activeAt;
    const answerIsDue = nudges === 0 || now - nudgedAt >= nudgeMs;
    let unanswered = nudges >= NUDGES;
    if (mayNudge && answerIsDue && nudges < NUDGES && quiet >= nudgeMs * (nudges + 1)) {
      const text =
        `Reminder: you are the ${lane.key} lane. ` +
        `Report with: rezong report ${lane.key} --kind milestone --text "..."`;
      const delivery = await deliver(herdr, lane.pane, text);
      lines.push(...delivery.lines);
      if (delivery.outcome !== "failed") {
        patch.lastNudgeAt = now;
        patch.nudges = nudges + 1;
        lines.push(`NUDGED ${lane.key} delivery=${delivery.outcome}`);
      } else unanswered = true;
    }
    if (mayNudge && answerIsDue && unanswered && quiet >= nudgeMs * SILENT_AFTER_STEPS) {
      patch.silentToldAt = now;
      lines.push(`SILENT ${lane.key} pane=${lane.pane} quiet=${Math.floor(quiet / MINUTE)}m nudges=${nudges}`);
    }

    if (report) {
      const hook = config.hooks.threadReply;
      const postedAt = lane.lastPostedReportAt ?? (Date.parse(lane.openedAt) || 0);
      if (hook && lane.thread && now - postedAt > postMs && reportAt > (lane.lastPostedReportAt ?? 0)) {
        const text = postText(report.text, [config.leadPane, ...panes.flatMap((item) => [item.paneId, item.tabId ?? ""])]);
        const failure = await hookFailure(run, fill(hook, { thread: lane.thread, key: lane.key, text }));
        if (failure === undefined) {
          // The report may have come after the sweep began; it must not count as news again.
          patch.lastPostedReportAt = Math.max(now, reportAt);
          lines.push(`POSTED ${lane.key}`);
        } else {
          lines.push(`POST_FAIL ${lane.key} ${failure}`);
        }
      }
    } else if (quiet > postMs && now - (lane.lastNoReportAt ?? 0) > postMs) {
      patch.lastNoReportAt = now;
      lines.push(`NO-REPORT ${lane.key}`);
    }

    const unblocked = !isBlocked && lane.blocked !== undefined;
    if (Object.keys(patch).length === 0 && !unblocked) continue;
    // The lane may have reported or claimed while its prompt or hook ran: only the marks change, on its newest state.
    await registry.update(key, ({ blocked, ...fresh }) => ({
      ...fresh,
      ...(blocked && !unblocked ? { blocked } : {}),
      ...patch,
      lastActivityAt: Math.max(fresh.lastActivityAt, patch.lastActivityAt ?? 0),
    }));
  }
  return lines;
};

/** What the ticks before saw of a pane herdr has no agent status for. */
export type PaneSighting = {
  /** The dead screen of the last tick; unset when the last tick saw none. */
  deadScreen?: string;
  deadReportedAt?: number;
  /** Ticks in a row without a status and without a dead screen. */
  unknownTicks: number;
};

/**
 * One sweep over the panes without an agent status. The same dead screen on two ticks in a row prints
 * `DEAD_PANE`, at most once an hour per pane; three ticks in a row that say nothing print `UNKNOWN_PANE`
 * once. `state` carries the sightings between ticks.
 */
export const deadPanesTick = async (deps: MonitorDeps, state: Map<string, PaneSighting>): Promise<string[]> => {
  const { config, herdr, clock } = deps;
  const now = clock.now();
  const lines: string[] = [];
  const patterns = config.deadPanePatterns.map((pattern) => pattern.toLowerCase());
  const panes = await herdr.panes();
  const statuses = new Map((await herdr.agents()).map((agent) => [agent.paneId, agent.agentStatus]));

  const open = new Set(panes.map((pane) => pane.paneId));
  for (const id of state.keys()) if (!open.has(id)) state.delete(id);

  for (const pane of panes) {
    if (skippedByConfig(config, pane) || pane.paneId === config.leadPane) continue;
    const seen = state.get(pane.paneId) ?? { unknownTicks: 0 };
    state.set(pane.paneId, seen);

    const lastScreen = seen.deadScreen;
    delete seen.deadScreen;
    if ((statuses.get(pane.paneId) ?? pane.agentStatus ?? "unknown") !== "unknown") {
      seen.unknownTicks = 0;
      continue;
    }

    let screen: string;
    try {
      screen = await herdr.read(pane.paneId, 5);
    } catch {
      continue; // Closed since the list was read; the next tick no longer lists it.
    }
    const lowered = screen.toLowerCase();
    if (!patterns.some((pattern) => lowered.includes(pattern))) {
      seen.unknownTicks += 1;
      if (seen.unknownTicks === UNKNOWN_TICKS) lines.push(`UNKNOWN_PANE ${pane.paneId}`);
      continue;
    }
    seen.unknownTicks = 0;
    seen.deadScreen = screen;
    if (screen !== lastScreen || now - (seen.deadReportedAt ?? Number.NEGATIVE_INFINITY) < DEAD_REPEAT_MS) continue;
    seen.deadReportedAt = now;
    lines.push(`DEAD_PANE ${pane.paneId}`);
  }
  return lines;
};

const guardReasons = (config: RezongConfig, sample: HostSample, paneCount: number): string[] => {
  const { guard } = config;
  const reasons: string[] = [];
  if (sample.load1 > guard.loadAlert) reasons.push(`load1 ${sample.load1}>${guard.loadAlert}`);
  if (sample.memFreePct < guard.memFreeMinPct) reasons.push(`mem ${sample.memFreePct}%<${guard.memFreeMinPct}%`);
  if (sample.diskFreeGb < guard.diskFreeMinGb) reasons.push(`disk ${sample.diskFreeGb}GB<${guard.diskFreeMinGb}GB`);
  if (guard.panesMax > 0 && paneCount > guard.panesMax) reasons.push(`panes ${paneCount}>${guard.panesMax}`);
  return reasons;
};

/** One guard sample; prints only on transitions against the previous tick's state. */
export const guardTick = async (
  deps: MonitorDeps,
  last: { alert: boolean; busy: boolean },
): Promise<{ lines: string[]; next: { alert: boolean; busy: boolean } }> => {
  const sample = await deps.host();
  const paneCount = (await deps.herdr.panes()).length;
  const reasons = guardReasons(deps.config, sample, paneCount);
  const alert = reasons.length > 0;
  const busy = sample.load1 > deps.config.guard.loadOk;
  const lines: string[] = [];
  if (alert !== last.alert) lines.push(alert ? `HOST_GUARD ALERT ${reasons.join(", ")}` : "HOST_GUARD CLEAR");
  if (busy !== last.busy) lines.push(busy ? "COMPUTE_BUSY" : "COMPUTE_READY");
  return { lines, next: { alert, busy } };
};

/** Why the host has no room for `newPanes` more panes at work: low memory, low disk, too many panes. */
export const roomReasons = async (
  deps: Pick<MonitorDeps, "config" | "herdr" | "host">,
  newPanes: 0 | 1,
): Promise<string[]> => {
  const sample = await deps.host();
  const paneCount = (await deps.herdr.panes()).length;
  const { guard } = deps.config;
  const reasons: string[] = [];
  if (sample.memFreePct < guard.memFreeMinPct) reasons.push(`mem ${sample.memFreePct}%<${guard.memFreeMinPct}%`);
  if (sample.diskFreeGb < guard.diskFreeMinGb) reasons.push(`disk ${sample.diskFreeGb}GB<${guard.diskFreeMinGb}GB`);
  if (guard.panesMax > 0 && paneCount + newPanes > guard.panesMax)
    reasons.push(`panes ${paneCount}${newPanes > 0 ? ">=" : ">"}${guard.panesMax}`);
  return reasons;
};

/** Launch admission: HOLD on low memory, low disk or when no pane is left under panesMax; CPU load never holds. */
export const canLaunch = async (deps: MonitorDeps): Promise<{ lines: string[]; code: 0 | 4 }> => {
  const reasons = await roomReasons(deps, 1);
  return reasons.length > 0 ? { lines: [`HOLD ${reasons.join(", ")}`], code: 4 } : { lines: ["CAN_LAUNCH"], code: 0 };
};

const HOST_TIMEOUT_MS = 10_000;

/** The percentage `memory_pressure -Q` prints: what macOS itself would still hand out, compression and caches counted in. */
const parseMemoryPressure = (out: string): number | undefined => {
  const percent = Number(/memory free percentage:\s*(\d+)%/i.exec(out)?.[1]);
  return percent <= 100 ? percent : undefined;
};

const parseVmStat = (out: string): number | undefined => {
  const pageSize = Number(/page size of (\d+)/.exec(out)?.[1] ?? 4096);
  const free = Number(/Pages free:\s+(\d+)/.exec(out)?.[1]);
  const inactive = Number(/Pages inactive:\s+(\d+)/.exec(out)?.[1]);
  if (!Number.isFinite(free) || !Number.isFinite(inactive)) return undefined;
  return (((free + inactive) * pageSize) / totalmem()) * 100;
};

const parseMeminfo = (text: string): number | undefined => {
  const available = Number(/MemAvailable:\s+(\d+)/.exec(text)?.[1]);
  const total = Number(/MemTotal:\s+(\d+)/.exec(text)?.[1]);
  if (!Number.isFinite(available) || !Number.isFinite(total) || total <= 0) return undefined;
  return (available / total) * 100;
};

/**
 * The default host sampler. Load from `os.loadavg()`; free memory from `memory_pressure -Q`, else `vm_stat`
 * (darwin) or `/proc/meminfo` (linux) falling back to `os.freemem`; free disk from
 * `df -k <stateDir>`. The programs go through the runner so that tests can fake them.
 */
export const realHost = (run: Runner, stateDir: string, platform: NodeJS.Platform = process.platform) => async (): Promise<HostSample> => {
  const load1 = loadavg()[0] ?? 0;

  let memFreePct = (freemem() / totalmem()) * 100;
  if (platform === "darwin") {
    const pressure = await run(["memory_pressure", "-Q"], { timeoutMs: HOST_TIMEOUT_MS });
    const free = pressure.code === 0 ? parseMemoryPressure(pressure.out) : undefined;
    if (free !== undefined) memFreePct = free;
    else {
      // Free and inactive pages leave out what can be compressed or dropped, so this reads far lower.
      const vm = await run(["vm_stat"], { timeoutMs: HOST_TIMEOUT_MS });
      if (vm.code === 0) memFreePct = parseVmStat(vm.out) ?? memFreePct;
    }
  } else if (platform === "linux") {
    try {
      memFreePct = parseMeminfo(await readFile("/proc/meminfo", "utf8")) ?? memFreePct;
    } catch {
      // No /proc/meminfo: keep the os.freemem estimate.
    }
  }

  // Unknown disk space must not raise a false alert.
  let diskFreeGb = Number.POSITIVE_INFINITY;
  const df = await run(["df", "-k", stateDir]);
  if (df.code === 0) {
    const rows = df.out.split("\n").filter((line) => line.trim() !== "");
    const columns = rows[rows.length - 1]?.split(/\s+/) ?? [];
    const availKb = Number(columns[3]);
    if (Number.isFinite(availKb)) diskFreeGb = availKb / 1024 / 1024;
  }

  return { load1, memFreePct, diskFreeGb };
};
