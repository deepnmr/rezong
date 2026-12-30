// Read-only ops views per docs/SPEC.md "Ops": the sync drift table and the boot summary.

import { readdir } from "node:fs/promises";

import type { RezongConfig } from "./config.ts";
import type { Herdr } from "./herdr.ts";
import type { Journal } from "./journal.ts";
import type { Registry } from "./registry.ts";
import { laneSessionId } from "./sessions.ts";
import type { Clock } from "./types.ts";

export type OpsDeps = {
  config: RezongConfig;
  herdr: Herdr;
  registry: Registry;
  journal: Journal;
  clock: Clock;
  /** Absolute path of the active config file, for the boot header. */
  configPath: string;
};

const MINUTE = 60_000;

/**
 * The sync table (`key | pane | agent_status | session | status`), one row per
 * registered lane, then `VANISHED <key>` for live lanes whose pane is gone and
 * `UNREGISTERED <pane>` for watched agent panes no lane owns.
 */
export const syncLines = async (deps: OpsDeps): Promise<string[]> => {
  const { config } = deps;
  const lanes = await deps.registry.list();
  const panes = await deps.herdr.panes();
  const agents = await deps.herdr.agents();

  const lines = ["key | pane | agent_status | session | status"];
  for (const lane of lanes) {
    const agentStatus = agents.find((pane) => pane.paneId === lane.pane)?.agentStatus ?? "-";
    const session =
      laneSessionId(config.sessionsDir, lane.cwd, lane.key, Date.parse(lane.openedAt)) ?? "-";
    lines.push(
      `${lane.key} | ${lane.pane === "" ? "-" : lane.pane} | ${agentStatus} | ${session} | ${lane.status}`,
    );
  }

  const paneIds = new Set(panes.map((pane) => pane.paneId));
  for (const lane of lanes) {
    // A closed lane's pane is gone by design; only live lanes count as drift.
    if (lane.status === "closed") continue;
    if (!paneIds.has(lane.pane)) lines.push(`VANISHED ${lane.key}`);
  }

  const owned = new Set(lanes.map((lane) => lane.pane));
  for (const pane of agents) {
    if (config.workspaces.length > 0 && !config.workspaces.includes(pane.workspaceId)) continue;
    if (config.ignorePanes.includes(pane.paneId)) continue;
    if (pane.paneId === config.leadPane) continue;
    if (!owned.has(pane.paneId)) lines.push(`UNREGISTERED ${pane.paneId}`);
  }
  return lines;
};

/**
 * The read-only boot summary after a restart: config and state paths, the sync
 * table, each lane's last report, and pending claims with their age in minutes.
 * Code 1 when the state dir (or anything under it) is unreadable.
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
    const lanes = await deps.registry.list();
    for (const lane of lanes) {
      const report = await deps.journal.lastReport(lane.key);
      lines.push(report ? `LAST ${lane.key} | ${report.kind} | ${report.text}` : `LAST ${lane.key} | none`);
    }
    const now = deps.clock.now();
    for (const lane of lanes) {
      if (lane.status !== "done-claimed" || !lane.claim) continue;
      const claimAt = Date.parse(lane.claim.at);
      const minutes = Number.isFinite(claimAt) ? Math.max(0, Math.floor((now - claimAt) / MINUTE)) : 0;
      lines.push(`CLAIM ${lane.key} ${minutes}m`);
    }
  } catch (error) {
    lines.push(`ERROR ${error instanceof Error ? error.message : String(error)}`);
    return { lines, code: 1 };
  }
  return { lines, code: 0 };
};
