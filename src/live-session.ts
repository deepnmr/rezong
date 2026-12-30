// Which numaru session a pane is in, per docs/SPEC.md "numaru sessions".

import type { RezongConfig } from "./config.ts";
import type { Herdr } from "./herdr.ts";
import type { Lane } from "./registry.ts";
import { laneSessionId, sessionsBegun } from "./sessions.ts";
import type { Clock, Runner } from "./types.ts";

export type SessionDeps = { config: RezongConfig; herdr: Herdr; run: Runner; clock: Clock };

export type Process = { pid: number; ppid: number; ageMs: number; command: string };

const PS_TIMEOUT_MS = 10_000;
const START_SLACK_MS = 5_000;
const START_WINDOW_MS = 180_000;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const sessionEnv = new RegExp(`\\sPI_SESSION_ID=(${UUID})(?=\\s|$)`, "g");
const sessionArgument = new RegExp(`\\s--session(?:-id)?[ =](${UUID})(?=\\s|$)`);

/** `[[days-]hours:]minutes:seconds`, the way ps prints an age. */
const ageMs = (elapsed: string): number => {
  const [clock = "", days = "0"] = elapsed.split("-").reverse();
  const seconds = clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
  return (Number(days) * 86_400 + seconds) * 1000;
};

/** Every process with its environment behind the command; empty when ps fails. */
export const processTable = async (run: Runner): Promise<Process[]> => {
  const flags = process.platform === "darwin" ? "axEww" : "axeww";
  const { code, out } = await run(["ps", flags, "-o", "pid=,ppid=,etime=,command="], { timeoutMs: PS_TIMEOUT_MS });
  if (code !== 0) return [];
  return out.split("\n").flatMap((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+([\d:-]+)\s(.*)$/.exec(line);
    if (!row) return [];
    const [, pid, ppid, elapsed = "", command = ""] = row;
    return [{ pid: Number(pid), ppid: Number(ppid), ageMs: ageMs(elapsed), command }];
  });
};

// The environment stands behind the arguments, so the last match is the real one.
const inheritedSession = (command: string): string | undefined => [...command.matchAll(sessionEnv)].at(-1)?.[1];

const isNmr = (command: string): boolean => command.trim().split(/\s/)[0]?.split("/").pop() === "nmr";

const below = (table: readonly Process[], root: number): Process[] => {
  const found: Process[] = [];
  const open = [root];
  for (let pid = open.pop(); pid !== undefined; pid = open.pop()) {
    for (const child of table.filter((item) => item.ppid === pid)) {
      found.push(child);
      if (!isNmr(child.command)) open.push(child.pid);
    }
  }
  return found;
};

/**
 * `live` is what the pane's running children say; `started` is how its agent began, which a switch
 * inside the pane makes stale. `taken` holds the sessions known to belong to other lanes.
 */
export const paneSession = async (
  deps: SessionDeps,
  pane: { paneId: string; cwd?: string },
  taken: ReadonlySet<string>,
  table?: readonly Process[],
): Promise<{ live?: string; started?: string }> => {
  try {
    const rootPid = await deps.herdr.agentPid(pane.paneId);
    if (rootPid === undefined) return {};
    const processes = table ?? (await processTable(deps.run));
    const root = processes.find((item) => item.pid === rootPid);
    if (root === undefined) return {};

    const outer = inheritedSession(root.command);
    const live = below(processes, rootPid)
      .sort((left, right) => left.ageMs - right.ageMs)
      .map((item) => inheritedSession(item.command))
      .find((id) => id !== undefined && id !== outer);
    if (live !== undefined) return { live };

    const argument = sessionArgument.exec(root.command)?.[1];
    if (argument !== undefined) return { started: argument };
    if (pane.cwd === undefined) return {};
    const startMs = deps.clock.now() - root.ageMs;
    const begun = sessionsBegun(
      deps.config.sessionsDir,
      pane.cwd,
      startMs - START_SLACK_MS,
      startMs + START_WINDOW_MS,
    ).filter((id) => !taken.has(id));
    return begun.length === 1 && begun[0] !== undefined ? { started: begun[0] } : {};
  } catch {
    return {}; // a pane that vanished or a host without ps: the session stays unknown
  }
};

export const takenSessions = (lanes: readonly Lane[], key?: string): Set<string> =>
  new Set(lanes.flatMap((lane) => (lane.key !== key && lane.session !== undefined ? [lane.session] : [])));

/** The session of a lane, best evidence first. */
export const laneSession = async (
  deps: SessionDeps,
  lane: Pick<Lane, "key" | "pane" | "cwd" | "openedAt" | "session">,
  taken: ReadonlySet<string>,
  table?: readonly Process[],
): Promise<string | undefined> => {
  const { live, started } = await paneSession(deps, { paneId: lane.pane, cwd: lane.cwd }, taken, table);
  return (
    live ??
    lane.session ??
    laneSessionId(deps.config.sessionsDir, lane.cwd, lane.key, Date.parse(lane.openedAt)) ??
    started
  );
};
