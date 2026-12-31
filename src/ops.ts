// Ops views per docs/SPEC.md "Ops": the sync drift table and the boot summary.

import { readdir } from "node:fs/promises";

import type { RezongConfig } from "./config.ts";
import type { Herdr } from "./herdr.ts";
import type { Journal } from "./journal.ts";
import { laneSession, paneSession, processTable, takenSessions } from "./live-session.ts";
import type { Registry } from "./registry.ts";
import type { Clock, Runner } from "./types.ts";

export type OpsDeps = {
  config: RezongConfig;
  herdr: Herdr;
  registry: Registry;
  journal: Journal;
  run: Runner;
  clock: Clock;
  /** Absolute path of the active config file, for the boot header. */
  configPath: string;
};

const MINUTE = 60_000;

const TABLE_HEAD = "key | pane | agent_status | session | status | thread";

const orDash = (text: string | undefined): string => (text === undefined || text === "" ? "-" : text);

/**
 * The sync table, one row per lane that is not closed (`all` adds the closed ones), then the drift:
 * lane files that cannot be read, lanes whose pane is gone, lanes whose pane moved to another session, and watched agent panes no
 * open lane owns. Nothing is changed unless `write` is set, which records the sessions found.
 */
export const syncLines = async (
  deps: OpsDeps,
  options: { write?: boolean; all?: boolean } = {},
): Promise<string[]> => {
  const { config, registry } = deps;
  const { lanes, unreadable } = await registry.scan();
  const open = lanes.filter((lane) => lane.status !== "closed");
  const panes = await deps.herdr.panes();
  const agents = await deps.herdr.agents();

  const processes = await processTable(deps.run);

  const lines = [TABLE_HEAD];
  const drift: string[] = [];
  const paneIds = new Set(panes.map((pane) => pane.paneId));
  for (const lane of options.all === true ? lanes : open) {
    const live = lane.status !== "closed";
    const agentStatus = live ? agents.find((pane) => pane.paneId === lane.pane)?.agentStatus : undefined;
    // A closed lane's pane id says nothing any more; its session is the recorded one.
    const session = live ? await laneSession(deps, lane, takenSessions(lanes, lane.key), processes) : lane.session;
    lines.push(
      [lane.key, orDash(lane.pane), orDash(agentStatus), orDash(session), lane.status, orDash(lane.thread)].join(" | "),
    );
    if (!live) continue;
    if (!paneIds.has(lane.pane)) drift.push(`VANISHED ${lane.key}`);
    if (session === undefined || session === lane.session) continue;
    if (lane.session !== undefined) drift.push(`SESSION_CHANGED ${lane.key} ${lane.session} -> ${session}`);
    if (options.write !== true) continue;
    if (await registry.update(lane.key, (fresh) => ({ ...fresh, session })))
      drift.push(`SESSION_SAVED ${lane.key} ${session}`);
  }
  if (options.all !== true && lanes.length > open.length) lines.push(`CLOSED_LANES ${lanes.length - open.length}`);
  lines.push(...unreadable.map(({ key, message }) => `LANE_UNREADABLE ${key} ${message}`));
  lines.push(...drift);

  const owned = new Set(open.map((lane) => lane.pane));
  for (const pane of agents) {
    if (config.workspaces.length > 0 && !config.workspaces.includes(pane.workspaceId)) continue;
    if (config.ignorePanes.includes(pane.paneId)) continue;
    if (pane.paneId === config.leadPane) continue;
    if (owned.has(pane.paneId)) continue;
    const { live, started } = await paneSession(deps, pane, takenSessions(lanes), processes);
    const title = pane.title?.replace(/\s+/g, " ").trim();
    lines.push(`UNREGISTERED ${pane.paneId} session=${orDash(live ?? started)} title=${orDash(title)}`);
  }
  return lines;
};

/**
 * The read-only boot summary after a restart: config and state paths, the sync
 * table, the last report of each lane that is not closed, and pending claims with their age in minutes.
 * Code 1 when the state dir or a lane file is unreadable.
 */
export const bootLines = async (deps: OpsDeps): Promise<{ lines: string[]; code: 0 | 1 }> => {
  const lines = [`CONFIG ${deps.configPath}`, `STATE ${deps.config.stateDir}`];

  // A missing state dir is a fresh install; anything else unreadable is a hard error.
  try {
    await readdir(deps.config.stateDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      lines.push(`ERROR state dir unreadable: ${error instanceof Error ? error.message : String(error)}`);
      return { lines, code: 1 };
    }
  }

  try {
    lines.push(...(await syncLines(deps)));
    const lanes = (await deps.registry.list()).filter((lane) => lane.status !== "closed");
    for (const lane of lanes) {
      const report = await deps.journal.lastReport(lane.key);
      lines.push(report ? `LAST ${lane.key} | ${report.kind} | ${report.text}` : `LAST ${lane.key} | none`);
    }
    const now = deps.clock.now();
    const age = (at: string): string => `${Math.max(0, Math.floor((now - Date.parse(at)) / MINUTE)) || 0}m`;
    for (const { key, status, claim, partial } of lanes) {
      if (status === "done-claimed" && claim) lines.push(`CLAIM ${key} ${age(claim.at)}`);
      if (status === "partial-claimed" && partial) {
        const { done, total } = partial.progress;
        lines.push(`PARTIAL ${key} ${done}/${total} ${age(partial.at)}${partial.held !== undefined ? ` held: ${partial.held}` : ""}`);
      }
    }
  } catch (error) {
    lines.push(`ERROR ${error instanceof Error ? error.message : String(error)}`);
    return { lines, code: 1 };
  }
  return { lines, code: lines.some((line) => line.startsWith("LANE_UNREADABLE ")) ? 1 : 0 };
};
