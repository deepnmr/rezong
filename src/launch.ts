// Lane launch and adopt, per docs/SPEC.md "Launch".

import { statSync } from "node:fs";
import { readFile, mkdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { configPath, envVar, fill, underHome, type RezongConfig } from "./config.ts";
import { HerdrError, type Herdr } from "./herdr.ts";
import { reportPath, reportShape } from "./lane-report.ts";
import { Registry, REOPENED_NOTE, validKey, withStatus, type Lane } from "./registry.ts";
import { runbooksFor } from "./runbooks.ts";
import { parseDone } from "./signals.ts";
import { laneSession, takenSessions } from "./live-session.ts";
import { withNewWork } from "./partial.ts";
import { goalActive, laneGoalActive, laneSessionId, sessionDirFor, sessionText } from "./sessions.ts";
import { startFailure } from "./start-failure.ts";
import type { Clock, Runner } from "./types.ts";

export type LaunchDeps = {
  config: RezongConfig;
  herdr: Herdr;
  registry: Registry;
  run: Runner;
  clock: Clock;
  /** Absolute path of src/cli.ts, passed in by the CLI. */
  cliPath: string;
  /** Whether a lane's folder is still there; the real disk when absent. */
  folderExists?: (path: string) => boolean;
};

export class LaunchError extends Error {}

export const FOOTER_START = "<!-- rezong footer start -->";
export const FOOTER_END = "<!-- rezong footer end -->";

/** The owner's brief verbatim, a blank line, then the rezong footer block. */
export const assembleBrief = (
  deps: LaunchDeps,
  input: { key: string; briefText: string; done: string; thread?: string; runbooks?: readonly string[] },
): string => {
  const cli = `bun ${deps.cliPath}`;
  const lines: string[] = [
    FOOTER_START,
    `You are the ${input.key} lane. Thread: ${input.thread ?? "none"}.`,
    "",
    `Done signals: ${input.done}`,
    "Rezong checks these signals itself, at the moment of closing. One that does not hold keeps the lane open.",
    "",
    `Tell the lead about progress and problems: ${cli} report ${input.key} --kind milestone|partial|blocker|question|halted|done --text "..."`,
    `Write down every step you finish: ${cli} checkpoint ${input.key} --step <id> --result <text> --evidence <path-or-url>, and --remote-effect <what> once for each thing it pushed, sent, published or changed elsewhere, named so that it is told apart from the others (commit, address, id).`,
    `After a restart, ${cli} checkpoints ${input.key} shows what is already done: whatever it lists as pushed, sent or published must not happen twice.`,
    `Before every claim write your report anew, as JSON, to ${reportPath(deps.config.stateDir, input.key)}: ${reportShape(input.key)}. externalEffects is true as soon as anything outside your own files was changed (pushed, sent, published, paid, deleted); ownerDecisions lists what only the owner can decide.`,
    `Before you claim, check every signal yourself. Once all of them hold, say so with: ${cli} claim-done ${input.key} --evidence "..." (once for each thing you can show)`,
    "Write the evidence item by item: each thing the brief and the owner's request in it ask for, and where to see it (address, path, command). Name what is missing or different too, with the reason. Signals that hold are not enough: the lead compares your claim with the owner's own words and objects to what is not there.",
    `If you can finish only a part, claim that part: ${cli} claim-done ${input.key} --partial --progress <finished>/<all> --remaining "..." (once for each thing left; begin it with "owner:" when only the owner can settle it). Then rest: what is left comes back to you as a message, or the lead decides.`,
    `After a full claim rest for ${deps.config.closeAfterMin} minutes and start nothing new: the lane is closed after that. An objection or a failed check arrives here as a message; fix what it names and claim again, which starts the ${deps.config.closeAfterMin} minutes anew.`,
    `Work that is not pushed is turned back: tracked files with changes, or commits no remote has. If you make a git worktree, name it ${input.key} or ${input.key}-<word> (its folder or its branch): it is checked before closing and removed after.`,
  ];
  if (input.runbooks !== undefined && input.runbooks.length > 0)
    lines.push(
      "",
      `Approved runbooks for this kind of job: ${input.runbooks.join(" and ")}. Read them first; where one differs from the brief, the brief counts.`,
    );
  if (deps.config.leadPane !== "") lines.push("", `The lead pane is ${deps.config.leadPane}.`);
  lines.push(FOOTER_END);
  return `${input.briefText}\n\n${lines.join("\n")}\n`;
};

/** A help, no condition: a ledger that cannot be read must not keep a lane from starting. */
const shownRunbooks = (deps: LaunchDeps, key: string): Promise<string[]> =>
  runbooksFor(deps.config, key, deps.clock.now()).catch(() => []);

type LaunchInput = {
  key: string;
  title: string;
  brief: string;
  done: string;
  thread?: string;
  model?: string;
  cwd?: string;
  dryRun?: boolean;
};

type ReopenInput = { key: string; text?: string; done?: string; dryRun?: boolean };

type AdoptInput = {
  key: string;
  pane: string;
  title: string;
  brief: string;
  done: string;
  thread?: string;
};

const isFolder = (deps: LaunchDeps, path: string): boolean =>
  deps.folderExists?.(path) ?? statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** Shared launch/adopt validations; refusal lines, or the brief text when valid. */
const validate = async (
  registry: Registry,
  input: { key: string; brief: string; done: string },
  readBrief: boolean,
): Promise<{ errors: string[] } | { briefText: string }> => {
  const errors: string[] = [];
  if (!validKey(input.key)) errors.push(`invalid lane key "${input.key}"`);
  else {
    // An unreadable file is still somebody's lane; writing over it would lose what can be saved of it.
    const taken = await registry.read(input.key).catch((error: Error) => error);
    if (taken instanceof Error) errors.push(taken.message);
    else if (taken !== null) errors.push(`lane "${input.key}" is already registered`);
  }
  let briefText = "";
  try {
    briefText = await readFile(input.brief, "utf8");
  } catch {
    errors.push(`brief file not found: ${input.brief}`);
  }
  const parsed = parseDone(input.done);
  if ("errors" in parsed) errors.push(...parsed.errors);
  if (errors.length > 0) return { errors };
  return { briefText: readBrief ? briefText : "" };
};

const READY = new Set(["idle", "working", "blocked"]);

/** The folder as the agent itself will name it: absolute and without links, which its session folder is named after. */
const laneFolder = async (path: string): Promise<string> => {
  const absolute = resolve(underHome(path, homedir()));
  return realpath(absolute).catch(() => absolute);
};

const openTab = (deps: LaunchDeps, key: string, cwd: string): Promise<{ tabId: string; paneId: string }> => {
  const leadPane = envVar("LEAD_PANE");
  return deps.herdr.tabCreate({
    ...(deps.config.laneWorkspace !== "" ? { workspaceId: deps.config.laneWorkspace } : {}),
    cwd,
    label: key,
    env: {
      REZONG_CONFIG: resolve(configPath()),
      REZONG_STATE_DIR: resolve(deps.config.stateDir),
      ...(leadPane ? { REZONG_LEAD_PANE: leadPane } : {}),
    },
  });
};

/**
 * Puts the lane on record and starts its agent. When that fails, the new tab is closed and `undo` takes the record
 * back, so that the same command can be given again; the lines say why.
 */
const startAgent = async (
  { herdr }: LaunchDeps,
  { key, tabId, paneId }: { key: string; tabId: string; paneId: string },
  argv: readonly string[],
  record: () => Promise<unknown>,
  undo: () => Promise<unknown>,
): Promise<string[] | undefined> => {
  const reason = (error: unknown): string => {
    const said = error instanceof HerdrError ? error.stderr.trim() || "herdr gave no reason" : String(error);
    return said.replace(/\s+/g, " ");
  };
  try {
    await record();
    await herdr.run(paneId, argv);
    return undefined;
  } catch (error) {
    const lines = [`STARTUP_ERROR ${key}: the agent command could not be run: ${reason(error)}`];
    try {
      await herdr.tabClose(tabId);
    } catch (closeError) {
      lines.push(`TAB_LEFT ${key} pane=${paneId} tab=${tabId} ${reason(closeError)}`);
    }
    await undo();
    return lines;
  }
};

export const launchLane = async (
  deps: LaunchDeps,
  input: LaunchInput,
): Promise<{ lines: string[]; code: 0 | 1 | 3 }> => {
  const { config, registry, clock } = deps;
  const checked = await validate(registry, input, true);
  if ("errors" in checked) return { lines: checked.errors, code: 1 };

  const launchStartMs = clock.now();
  const cwd = await laneFolder(input.cwd ?? config.defaultCwd);
  if (!isFolder(deps, cwd))
    return { lines: [`no such folder: ${cwd} (${input.cwd === undefined ? "defaultCwd" : "--cwd"})`], code: 1 };
  const model = input.model ?? config.defaultModel;
  const assembled = assembleBrief(deps, {
    key: input.key,
    briefText: checked.briefText,
    done: input.done,
    runbooks: await shownRunbooks(deps, input.key),
    ...(input.thread !== undefined ? { thread: input.thread } : {}),
  });
  const lanesDir = join(config.stateDir, "lanes");
  const briefPath = resolve(join(lanesDir, `${input.key}.brief.md`));
  await mkdir(lanesDir, { recursive: true });
  await mkdir(dirname(reportPath(config.stateDir, input.key)), { recursive: true });
  await writeFile(briefPath, assembled);

  const prompt = `${config.launchKeywords}. You are the ${input.key} lane. Your job is written in ${briefPath}: read all of it, then carry it out.`;
  const argv = fill(config.agentCommand, { model, prompt });

  if (input.dryRun === true) return { lines: [assembled, `ARGV ${JSON.stringify(argv)}`], code: 0 };

  const { tabId, paneId } = await openTab(deps, input.key, cwd);

  const now = clock.now();
  const lane: Lane = {
    key: input.key,
    title: input.title,
    ...(input.thread !== undefined ? { thread: input.thread } : {}),
    brief: briefPath,
    done: input.done,
    cwd,
    model,
    pane: paneId,
    tab: tabId,
    openedAt: new Date(now).toISOString(),
    status: "working",
    lastActivityAt: now,
    history: [{ at: new Date(now).toISOString(), status: "working", note: "launched" }],
  };
  const opened = { key: input.key, tabId, paneId };
  const failed = await startAgent(deps, opened, argv, () => registry.write(lane), () => registry.remove(input.key));
  if (failed) return { lines: failed, code: 3 };

  const started = await awaitStartup(deps, opened, prompt, launchStartMs, () =>
    laneGoalActive(config.sessionsDir, cwd, input.key, launchStartMs)
      ? laneSessionId(config.sessionsDir, cwd, input.key, launchStartMs)
      : undefined,
  );
  return { lines: [`LAUNCHED ${input.key} pane=${paneId} tab=${tabId}`, ...started.lines], code: started.code };
};

/**
 * Polls until the lane works, claims or fails; `activeSession` names its session once the goal is active.
 * `earlier` is the session file from before a reopen.
 */
const awaitStartup = async (
  deps: LaunchDeps,
  { key, paneId }: { key: string; paneId: string },
  prompt: string,
  launchStartMs: number,
  activeSession: () => string | undefined,
  earlier = "",
): Promise<{ lines: string[]; code: 0 | 3 }> => {
  const { config, herdr, registry, clock } = deps;
  const lines: string[] = [];
  const totalMs = config.startupWaitSeconds * 1000;
  let status: string | undefined;
  let first = true;
  for (;;) {
    await clock.sleep(first ? 15000 : 10000);
    first = false;
    const current = await registry.read(key);
    if (current?.claim) {
      lines.push(`STARTUP_DONE ${key}`);
      return { lines, code: 0 };
    }
    if (current?.partial) {
      lines.push(`STARTUP_OK ${key} ${paneId}`);
      return { lines, code: 0 };
    }
    const panes = await herdr.panes();
    if (!panes.some((pane) => pane.paneId === paneId)) {
      lines.push(`STARTUP_ERROR ${key}: pane gone`);
      return { lines, code: 3 };
    }
    status = await herdr.agentStatus(paneId);
    const session = status !== undefined && READY.has(status) ? activeSession() : undefined;
    if (session !== undefined) {
      await registry.update(key, (fresh) => ({ ...fresh, session }));
      lines.push(`STARTUP_OK ${key} ${paneId}`);
      return { lines, code: 0 };
    }
    // A working agent may well read or print such words; one that failed to start is not working.
    if (status !== "working") {
      const failure = startFailure(await herdr.read(paneId, 20, { unwrapped: true }), prompt, earlier);
      if (failure !== undefined) {
        lines.push(`STARTUP_ERROR ${key}: ${failure}`);
        return { lines, code: 3 };
      }
    }
    if (clock.now() - launchStartMs >= totalMs) break;
  }
  const tail = await herdr.read(paneId, 3);
  if (status !== undefined && READY.has(status)) {
    lines.push(`STARTUP_NO_GOAL ${key} last lines: ${tail}`);
  } else {
    lines.push(`STARTUP_UNCONFIRMED (${status ?? "unknown"}) ${key} last lines: ${tail}`);
  }
  return { lines, code: 3 };
};

const STOPPED_TEXT =
  "Your pane stopped before the job was finished. Compare your checkpoints with what is really there, then go on where you left off.";

/** Why this lane cannot be opened again with this input; empty when it can. */
const reopenRefusals = async (deps: LaunchDeps, lane: Lane, input: ReopenInput): Promise<string[]> => {
  if (lane.status === "done-claimed") return [`lane "${lane.key}" has an open claim: let watch check it first`];
  const refusals: string[] = [];
  if (lane.status === "closed") {
    if (input.text === undefined) refusals.push("a closed lane needs --text: what it shall do now");
    if (input.done === undefined) refusals.push("a closed lane needs --done: its old signals already hold");
  }
  const parsed = parseDone(input.done ?? lane.done);
  if ("errors" in parsed) refusals.push(...parsed.errors);
  // The close removes a clean worktree that carries the lane's name, and that may have been its own folder.
  if (!isFolder(deps, lane.cwd))
    refusals.push(`the folder of lane "${lane.key}" is gone: make ${lane.cwd} again first (git worktree add)`);

  // Two agents on one session file would write over each other.
  const others = (await deps.registry.list()).filter((item) => item.key !== lane.key && item.status !== "closed");
  const paneIsOurs = !others.some((item) => item.pane === lane.pane);
  const paneExists = (await deps.herdr.panes()).some((pane) => pane.paneId === lane.pane);
  if (paneIsOurs && paneExists && (await deps.herdr.agentPid(lane.pane)) !== undefined)
    refusals.push(`the agent of lane "${lane.key}" still runs in ${lane.pane}: use tell, or close that pane first`);
  return refusals;
};

/** Opens a closed or stopped lane again: its recorded numaru session, in a new tab. */
export const reopenLane = async (
  deps: LaunchDeps,
  input: ReopenInput,
): Promise<{ lines: string[]; code: 0 | 1 | 3 }> => {
  const { config, registry, clock } = deps;
  const { key } = input;
  const lane = await registry.read(key);
  if (lane === null) return { lines: [`unknown lane "${key}"`], code: 1 };
  const refusals = await reopenRefusals(deps, lane, input);
  if (refusals.length > 0) return { lines: refusals, code: 1 };

  const session = lane.session ?? laneSessionId(config.sessionsDir, lane.cwd, key, Date.parse(lane.openedAt));
  if (session === undefined) return { lines: [`lane "${key}" has no session on record`], code: 1 };
  const before = sessionText(config.sessionsDir, lane.cwd, session);
  if (before === undefined) {
    const dir = sessionDirFor(config.sessionsDir, lane.cwd);
    return { lines: [`session file of ${session} not found in ${dir}`], code: 1 };
  }

  const done = input.done ?? lane.done;
  const assembled = assembleBrief(deps, {
    key,
    briefText: `${input.text ?? STOPPED_TEXT}\n\nThe brief you began with: ${lane.brief}`,
    done,
    runbooks: await shownRunbooks(deps, key),
    ...(lane.thread !== undefined ? { thread: lane.thread } : {}),
  });
  const textPath = resolve(join(config.stateDir, "lanes", `${key}.reopen.md`));
  const prompt = `${config.launchKeywords}. You are the ${key} lane, opened again. What to do now is written in ${textPath}: read all of it, then carry it out.`;
  const argv = fill(config.reopenCommand, { session, model: lane.model, prompt });
  if (input.dryRun === true) return { lines: [assembled, `ARGV ${JSON.stringify(argv)}`], code: 0 };

  const startMs = clock.now();
  await mkdir(dirname(reportPath(config.stateDir, key)), { recursive: true });
  await writeFile(textPath, assembled);
  const { tabId, paneId } = await openTab(deps, key, lane.cwd);
  const startIso = new Date(startMs).toISOString();
  let previous: Lane | undefined;
  const reopened = (fresh: Lane): Lane => {
    previous = fresh;
    const { claim: _claim, pausedFrom: _from, pausedWork: _work, lastNudgeAt: _nudge, blocked: _blocked, claimAnnounced: _said, ...kept } =
      withNewWork(fresh, startIso);
    return {
      ...withStatus(kept, "working", REOPENED_NOTE, startIso),
      done,
      pane: paneId,
      tab: tabId,
      session,
      lastActivityAt: startMs,
    };
  };
  const undo = async (): Promise<void> => {
    if (previous) await registry.write(previous);
  };
  const failed = await startAgent(deps, { key, tabId, paneId }, argv, () => registry.update(key, reopened), undo);
  if (failed) return { lines: failed, code: 3 };

  // The goal of the time before may still stand as active, so only a file that went on counts.
  const activeAgain = (): string | undefined => {
    const now = sessionText(config.sessionsDir, lane.cwd, session) ?? "";
    return now.length > before.length && goalActive(now) ? session : undefined;
  };
  const started = await awaitStartup(deps, { key, paneId }, prompt, startMs, activeAgain, before);
  const head = `REOPENED ${key} pane=${paneId} tab=${tabId} session=${session}`;
  return { lines: [head, ...started.lines], code: started.code };
};

/** Registers an existing agent pane as a lane without starting anything. */
export const adoptLane = async (
  deps: LaunchDeps,
  input: AdoptInput,
): Promise<{ lines: string[]; code: 0 | 1 }> => {
  const { config, herdr, registry, clock } = deps;
  const checked = await validate(registry, input, false);
  if ("errors" in checked) return { lines: checked.errors, code: 1 };

  const agent = (await herdr.agents()).find((pane) => pane.paneId === input.pane);
  if (agent === undefined) return { lines: [`no agent pane "${input.pane}"`], code: 1 };

  const now = clock.now();
  const lane: Lane = {
    key: input.key,
    title: input.title,
    ...(input.thread !== undefined ? { thread: input.thread } : {}),
    brief: resolve(input.brief),
    done: input.done,
    cwd: agent.cwd ?? config.defaultCwd,
    model: config.defaultModel,
    pane: input.pane,
    tab: agent.tabId ?? "",
    openedAt: new Date(now).toISOString(),
    status: "working",
    lastActivityAt: now,
    history: [{ at: new Date(now).toISOString(), status: "working", note: "adopted" }],
  };
  const session = await laneSession(deps, lane, takenSessions(await registry.list()));
  await registry.write({ ...lane, ...(session !== undefined ? { session } : {}) });
  return { lines: [`ADOPTED ${input.key} pane=${input.pane}`], code: 0 };
};
