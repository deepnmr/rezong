// Lane launch and adopt, per docs/SPEC.md "Launch".

import { readFile, mkdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { configPath, envVar, fill, underHome, type RezongConfig } from "./config.ts";
import type { Herdr } from "./herdr.ts";
import { Registry, validKey, type Lane } from "./registry.ts";
import { parseDone } from "./signals.ts";
import { laneSession, takenSessions } from "./live-session.ts";
import { laneGoalActive, laneSessionId } from "./sessions.ts";
import type { Clock, Runner } from "./types.ts";

export type LaunchDeps = {
  config: RezongConfig;
  herdr: Herdr;
  registry: Registry;
  run: Runner;
  clock: Clock;
  /** Absolute path of src/cli.ts, passed in by the CLI. */
  cliPath: string;
};

export class LaunchError extends Error {}

export const FOOTER_START = "<!-- rezong footer start -->";
export const FOOTER_END = "<!-- rezong footer end -->";

/** The owner's brief verbatim, a blank line, then the rezong footer block. */
export const assembleBrief = (
  deps: LaunchDeps,
  input: { key: string; briefText: string; done: string; thread?: string },
): string => {
  const cli = `bun ${deps.cliPath}`;
  const lines: string[] = [
    FOOTER_START,
    `You are the ${input.key} lane. Thread: ${input.thread ?? "none"}.`,
    "",
    `Done signals: ${input.done}`,
    "Rezong checks these signals itself, at the moment of closing. One that does not hold keeps the lane open.",
    "",
    `Tell the lead about progress and problems: ${cli} report ${input.key} --kind milestone|blocker|question|halted|done --text "..."`,
    `Write down every step you finish: ${cli} checkpoint ${input.key} --step <id> --result <text> --evidence <path-or-url>`,
    `After a restart, ${cli} checkpoints ${input.key} shows what is already done: whatever it lists as pushed, sent or published must not happen twice.`,
    `Before you claim, check every signal yourself. Once all of them hold, say so with: ${cli} claim-done ${input.key} --evidence "..."`,
    `Then rest for ${deps.config.closeAfterMin} minutes and start nothing new: the lane is closed after that. An objection or a failed check arrives here as a message; fix what it names and claim again, which starts the ${deps.config.closeAfterMin} minutes anew.`,
    `Work that is not pushed is turned back: tracked files with changes, or commits no remote has. If you make a git worktree, name it ${input.key} (its folder or its branch): it is checked before closing and removed after.`,
  ];
  if (deps.config.leadPane !== "") lines.push("", `The lead pane is ${deps.config.leadPane}.`);
  lines.push(FOOTER_END);
  return `${input.briefText}\n\n${lines.join("\n")}\n`;
};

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

type AdoptInput = {
  key: string;
  pane: string;
  title: string;
  brief: string;
  done: string;
  thread?: string;
};

/** Shared launch/adopt validations; refusal lines, or the brief text when valid. */
const validate = async (
  registry: Registry,
  input: { key: string; brief: string; done: string },
  readBrief: boolean,
): Promise<{ errors: string[] } | { briefText: string }> => {
  const errors: string[] = [];
  if (!validKey(input.key)) errors.push(`invalid lane key "${input.key}"`);
  else if ((await registry.read(input.key)) !== null) errors.push(`lane "${input.key}" is already registered`);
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

const START_FAILURES = [
  /cannot find (module|package)|module not found/i,
  /command not found|: not found$/i,
  /\b(no|missing|invalid|incorrect) (api key|credentials)\b|\bapi[ _-]?key\b.{0,40}\b(missing|not found|not set|required|invalid)\b/i,
  /\bnot logged in\b|\bauthentication[ _](failed|error)\b/i,
  /\blimit\b.{0,40}\b(reached|exceeded)\b|\b(hit|reached|exceeded) (your|the)\b.{0,30}\blimit\b|quota exceeded|insufficient_quota/i,
  /\b(unknown|no such|invalid) model\b|\bmodel\b.{0,80}\b(not found|does not exist|not available|not supported)\b/i,
];

/** The screen line that says why the agent did not start, leaving out the typed command with its prompt. */
const startFailure = (screen: string, key: string): string | undefined =>
  screen
    .split("\n")
    .map((line) => line.trim())
    .find((line) => !line.includes(`You are the ${key} lane`) && START_FAILURES.some((known) => known.test(line)));

/** The folder as the agent itself will name it: absolute and without links, which its session folder is named after. */
const laneFolder = async (path: string): Promise<string> => {
  const absolute = resolve(underHome(path, homedir()));
  return realpath(absolute).catch(() => absolute);
};

export const launchLane = async (
  deps: LaunchDeps,
  input: LaunchInput,
): Promise<{ lines: string[]; code: 0 | 1 | 3 }> => {
  const { config, herdr, registry, clock } = deps;
  const checked = await validate(registry, input, true);
  if ("errors" in checked) return { lines: checked.errors, code: 1 };

  const launchStartMs = clock.now();
  const cwd = await laneFolder(input.cwd ?? config.defaultCwd);
  const model = input.model ?? config.defaultModel;
  const assembled = assembleBrief(deps, {
    key: input.key,
    briefText: checked.briefText,
    done: input.done,
    ...(input.thread !== undefined ? { thread: input.thread } : {}),
  });
  const lanesDir = join(config.stateDir, "lanes");
  const briefPath = resolve(join(lanesDir, `${input.key}.brief.md`));
  await mkdir(lanesDir, { recursive: true });
  await writeFile(briefPath, assembled);

  const prompt = `${config.launchKeywords}. You are the ${input.key} lane. Your job is written in ${briefPath}: read all of it, then carry it out.`;
  const argv = fill(config.agentCommand, { model, prompt });

  if (input.dryRun === true) return { lines: [assembled, `ARGV ${JSON.stringify(argv)}`], code: 0 };

  const leadPane = envVar("LEAD_PANE");
  const { tabId, paneId } = await herdr.tabCreate({
    ...(config.laneWorkspace !== "" ? { workspaceId: config.laneWorkspace } : {}),
    cwd,
    label: input.key,
    env: {
      REZONG_CONFIG: resolve(configPath()),
      REZONG_STATE_DIR: resolve(config.stateDir),
      ...(leadPane ? { REZONG_LEAD_PANE: leadPane } : {}),
    },
  });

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
  await registry.write(lane);
  await herdr.run(paneId, argv);

  const lines = [`LAUNCHED ${input.key} pane=${paneId} tab=${tabId}`];
  const totalMs = config.startupWaitSeconds * 1000;
  let status: string | undefined;
  let first = true;
  for (;;) {
    await clock.sleep(first ? 15000 : 10000);
    first = false;
    const current = await registry.read(input.key);
    if (current?.claim) {
      lines.push(`STARTUP_DONE ${input.key}`);
      return { lines, code: 0 };
    }
    const panes = await herdr.panes();
    if (!panes.some((pane) => pane.paneId === paneId)) {
      lines.push(`STARTUP_ERROR ${input.key}: pane gone`);
      return { lines, code: 3 };
    }
    status = await herdr.agentStatus(paneId);
    if (
      status !== undefined &&
      READY.has(status) &&
      laneGoalActive(config.sessionsDir, cwd, input.key, launchStartMs)
    ) {
      const session = laneSessionId(config.sessionsDir, cwd, input.key, launchStartMs);
      if (session !== undefined) await registry.update(input.key, (fresh) => ({ ...fresh, session }));
      lines.push(`STARTUP_OK ${input.key} ${paneId}`);
      return { lines, code: 0 };
    }
    // A working agent may well read or print such words; one that failed to start is not working.
    if (status !== "working") {
      const failure = startFailure(await herdr.read(paneId, 20), input.key);
      if (failure !== undefined) {
        lines.push(`STARTUP_ERROR ${input.key}: ${failure}`);
        return { lines, code: 3 };
      }
    }
    if (clock.now() - launchStartMs >= totalMs) break;
  }
  const tail = await herdr.read(paneId, 3);
  if (status !== undefined && READY.has(status)) {
    lines.push(`STARTUP_NO_GOAL ${input.key} last lines: ${tail}`);
  } else {
    lines.push(`STARTUP_UNCONFIRMED (${status ?? "unknown"}) ${input.key} last lines: ${tail}`);
  }
  return { lines, code: 3 };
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
    brief: input.brief,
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
