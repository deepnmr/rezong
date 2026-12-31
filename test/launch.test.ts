import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

import { configPath, type RezongConfig } from "../src/config.ts";
import { Herdr } from "../src/herdr.ts";
import { adoptLane, launchLane, reopenLane, type LaunchDeps } from "../src/launch.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { sessionDirFor } from "../src/sessions.ts";
import type { Clock } from "../src/types.ts";
import { fakeClock, fakeRunner, newWorld, withState, type World } from "./fakes.ts";

const START_MS = Date.parse("2026-12-30T03:16:00.000Z");
const CLI = "/abs/src/cli.ts";
const UUID = "01a2c4f2-8d31-76bf-a981-49b7795614d4";

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups) done();
  cleanups = [];
});

type Setup = {
  world: World;
  config: RezongConfig;
  registry: Registry;
  clock: Clock & { advance(ms: number): void };
  deps: LaunchDeps;
  briefFile: string;
  stateDir: string;
};

const setup = (over: Partial<RezongConfig> = {}, clockOver?: Clock): Setup => {
  const state = withState();
  cleanups.push(state.done);
  const config: RezongConfig = { ...state.config, ...over };
  const world = newWorld();
  const run = fakeRunner(world);
  const herdr = new Herdr(run);
  const registry = new Registry(config.stateDir);
  const clock = fakeClock(START_MS);
  const briefFile = join(state.dir, "brief.md");
  writeFileSync(briefFile, "Do the thing.\nCarefully.");
  const deps: LaunchDeps = { config, herdr, run, registry, clock: clockOver ?? clock, cliPath: CLI, folderExists: () => true };
  return { world, config, registry, clock, deps, briefFile, stateDir: config.stateDir };
};

const writeLaneSession = (
  config: RezongConfig,
  key: string,
  atMs: number,
  goalActive: boolean,
  cwd = config.defaultCwd,
): void => {
  const dir = sessionDirFor(config.sessionsDir, cwd);
  mkdirSync(dir, { recursive: true });
  const name = `${new Date(atMs).toISOString().replaceAll(":", "-").replaceAll(".", "-")}_${UUID}.jsonl`;
  const lines = [
    JSON.stringify({
      type: "message",
      message: { role: "user", content: `ulw. You are the ${key} lane. Read the brief.` },
    }),
    JSON.stringify({
      type: "custom",
      customType: "layer:numaru:numaru:goal",
      data: { goal: { state: goalActive ? "active" : "completed" }, paused: false },
    }),
  ];
  writeFileSync(join(dir, name), lines.join("\n") + "\n");
};

const baseInput = (briefFile: string) => ({
  key: "alpha",
  title: "Alpha work",
  brief: briefFile,
  done: "file /tmp/alpha-out.txt",
});

test("dry run prints the assembled brief and the argv with the prompt as one element", async () => {
  const { deps, briefFile } = setup({ leadPane: "w:p0" });
  const { lines, code } = await launchLane(deps, {
    ...baseInput(briefFile),
    thread: "C1:123",
    dryRun: true,
  });
  expect(code).toBe(0);
  expect(lines).toHaveLength(2);
  const brief = lines[0] as string;
  expect(brief.startsWith("Do the thing.\nCarefully.")).toBe(true);
  expect(brief).toContain("<!-- rezong footer start -->");
  expect(brief).toContain("<!-- rezong footer end -->");
  expect(brief).toContain("alpha");
  expect(brief).toContain("C1:123");
  expect(brief).toContain("file /tmp/alpha-out.txt");
  expect(brief).toContain("checks these signals itself, at the moment of closing");
  expect(brief).toContain(`bun ${CLI} report alpha --kind milestone|partial|blocker|question|halted|done --text`);
  expect(brief).toContain(`bun ${CLI} checkpoint alpha --step <id> --result <text> --evidence <path-or-url>`);
  expect(brief).toContain(`bun ${CLI} checkpoints alpha`);
  expect(brief).toContain(`bun ${CLI} claim-done alpha --evidence`);
  expect(brief).toContain("lead pane is w:p0");

  const argvLine = lines[1] as string;
  expect(argvLine.startsWith("ARGV ")).toBe(true);
  const argv = JSON.parse(argvLine.slice("ARGV ".length)) as string[];
  expect(argv[0]).toBe("nmr");
  const prompt = argv[argv.length - 1] as string;
  expect(prompt).toBe(
    `ulw set goal and work. You are the alpha lane. Your job is written in ${resolve(
      join(deps.config.stateDir, "lanes", "alpha.brief.md"),
    )}: read all of it, then carry it out.`,
  );
});

test("invalid key, duplicate key, missing brief and bad done are each refused with code 1", async () => {
  const { deps, registry, briefFile } = setup();

  const badKey = await launchLane(deps, { ...baseInput(briefFile), key: "Bad_Key" });
  expect(badKey.code).toBe(1);
  expect(badKey.lines.join("\n")).toContain("Bad_Key");

  await registry.write({
    key: "alpha",
    title: "t",
    brief: "b",
    done: "file /x",
    cwd: "/repo",
    model: "m",
    pane: "p",
    tab: "t",
    openedAt: new Date(START_MS).toISOString(),
    status: "working",
    lastActivityAt: START_MS,
    history: [],
  });
  const duplicate = await launchLane(deps, baseInput(briefFile));
  expect(duplicate.code).toBe(1);
  expect(duplicate.lines.join("\n")).toContain("already registered");

  const missingBrief = await launchLane(deps, {
    ...baseInput(briefFile),
    key: "beta",
    brief: "/no/such/brief.md",
  });
  expect(missingBrief.code).toBe(1);
  expect(missingBrief.lines.join("\n")).toContain("/no/such/brief.md");

  const badDone = await launchLane(deps, {
    ...baseInput(briefFile),
    key: "gamma",
    done: "frobnicate stuff and cmd a | b",
  });
  expect(badDone.code).toBe(1);
  expect(badDone.lines).toHaveLength(2);
  expect(badDone.lines[0]).toContain("unknown signal");
  expect(badDone.lines[1]).toContain("needs a shell");
});

test("launch creates the tab, runs the agent and reaches STARTUP_OK when the goal is active", async () => {
  const { deps, world, config, registry, briefFile } = setup();
  writeLaneSession(config, "alpha", START_MS, true);

  const { lines, code } = await launchLane(deps, { ...baseInput(briefFile), thread: "C1:9" });
  expect(code).toBe(0);
  expect(lines[0]).toBe("LAUNCHED alpha pane=w:p9 tab=w:t9");
  expect(lines[1]).toBe("STARTUP_OK alpha w:p9");

  expect(world.tabsCreated).toHaveLength(1);
  const tab = world.tabsCreated[0];
  expect(tab?.label).toBe("alpha");
  expect(tab?.cwd).toBe("/repo");
  expect(tab?.env).toContain(`REZONG_CONFIG=${resolve(configPath())}`);
  expect(tab?.env).toContain(`REZONG_STATE_DIR=${resolve(config.stateDir)}`);

  expect(world.runs).toHaveLength(1);
  expect(world.runs[0]?.pane).toBe("w:p9");
  expect(world.runs[0]?.command.startsWith("nmr ")).toBe(true);
  expect(world.runs[0]?.command).toContain("You are the alpha lane");

  const lane = await registry.read("alpha");
  expect(lane?.status).toBe("working");
  expect(lane?.pane).toBe("w:p9");
  expect(lane?.tab).toBe("w:t9");
  expect(lane?.thread).toBe("C1:9");
  expect(lane?.session).toBe(UUID);
  expect(lane?.brief).toBe(resolve(join(config.stateDir, "lanes", "alpha.brief.md")));
  expect(await Bun.file(lane?.brief ?? "").text()).toContain("<!-- rezong footer end -->");
});

test("a relative --cwd becomes absolute, so the goal is found in the session folder", async () => {
  const { deps, world, config, registry, briefFile } = setup();
  const here = realpathSync(".");
  writeLaneSession(config, "alpha", START_MS, true, here);
  const { lines } = await launchLane(deps, { ...baseInput(briefFile), cwd: "." });
  expect(lines[1]).toBe("STARTUP_OK alpha w:p9");
  expect(world.tabsCreated[0]?.cwd).toBe(here);
  expect((await registry.read("alpha"))?.cwd).toBe(here);
});

test("a --cwd that is no folder is refused before anything is written or opened", async () => {
  const { deps, world, briefFile, stateDir } = setup();
  delete deps.folderExists;
  for (const cwd of ["/nope/nothing", realpathSync(briefFile)])
    for (const dryRun of [true, false])
      expect(await launchLane(deps, { ...baseInput(briefFile), cwd, dryRun })).toEqual({
        lines: [`no such folder: ${cwd} (--cwd)`],
        code: 1,
      });
  expect((await launchLane(deps, baseInput(briefFile))).lines).toEqual(["no such folder: /repo (defaultCwd)"]);
  expect(existsSync(stateDir)).toBe(false);
  expect(world.calls).toEqual([]);
});

const refusing = (state: Setup, ...commands: string[]): LaunchDeps => ({
  ...state.deps,
  herdr: new Herdr(async (argv, options) =>
    commands.includes(`${argv[1]} ${argv[2]}`)
      ? { code: 1, out: "", err: "no pty\nleft" }
      : state.deps.run(argv, options),
  ),
});

test("an agent command that cannot be run closes the new tab and leaves no lane, so launch works again", async () => {
  const state = setup();
  const failed = await launchLane(refusing(state, "pane run"), baseInput(state.briefFile));
  expect(failed).toEqual({ lines: ["STARTUP_ERROR alpha: the agent command could not be run: no pty left"], code: 3 });
  expect(state.world.tabsClosed).toEqual(["w:t9"]);
  expect(await state.registry.read("alpha")).toBeNull();

  writeLaneSession(state.config, "alpha", START_MS, true);
  expect((await launchLane(state.deps, baseInput(state.briefFile))).code).toBe(0);
});

test("a tab that cannot be closed after that is named", async () => {
  const state = setup();
  const { lines } = await launchLane(refusing(state, "pane run", "tab close"), baseInput(state.briefFile));
  expect(lines[1]).toBe("TAB_LEFT alpha pane=w:p9 tab=w:t9 no pty left");
});

test("a reopen whose command cannot be run leaves the lane as it was", async () => {
  const state = setup();
  writeLaneSession(state.config, "alpha", START_MS - 3_600_000, false);
  await state.registry.write(closedLane());
  const before = await state.registry.read("alpha");
  const { lines, code } = await reopenLane(refusing(state, "pane run"), followUp);
  expect([lines.length, code]).toEqual([1, 3]);
  expect(await state.registry.read("alpha")).toEqual(before);
  expect(state.world.tabsClosed).toEqual(["w:t9"]);
});

test("the startup check reads the screen with the rows of a cut line joined", async () => {
  const state = setup({ startupWaitSeconds: 0 });
  await launchLane(withStatus(state, "idle"), baseInput(state.briefFile));
  expect(state.world.calls).toContainEqual(["herdr", "pane", "read", "w:p9", "--lines", "30", "--source", "recent-unwrapped"]);
});

test("--cwd follows a link to the folder the agent will report, and knows ~", async () => {
  const { deps, registry, briefFile, stateDir } = setup({ startupWaitSeconds: 0 });
  mkdirSync(join(stateDir, "real"), { recursive: true });
  symlinkSync(join(stateDir, "real"), join(stateDir, "link"));
  await launchLane(deps, { ...baseInput(briefFile), cwd: join(stateDir, "link") });
  expect((await registry.read("alpha"))?.cwd).toBe(realpathSync(join(stateDir, "real")));
  await launchLane(deps, { ...baseInput(briefFile), key: "beta", cwd: "~/no-such-folder" });
  expect((await registry.read("beta"))?.cwd).toBe(join(homedir(), "no-such-folder"));
});

const withStatus = (state: Setup, status: string): LaunchDeps => ({
  ...state.deps,
  clock: {
    now: state.clock.now,
    sleep: async (ms) => {
      state.clock.advance(ms);
      for (const pane of state.world.panes) pane.agent_status = status;
    },
  },
});

test("a known start failure on the screen is STARTUP_ERROR at the first look", async () => {
  for (const message of [
    "error: Cannot find module '@acme/x' from '/a/b.ts'",
    "No API key found for anthropic.",
    "You've hit your usage limit, resets 3pm",
    "Error: model anthropic/nope not found",
    "zsh: command not found: nmr",
  ]) {
    const state = setup();
    state.world.screens["w:p9"] = [`$ nmr --model m 'ulw'\n${message}\n$`];
    const { lines, code } = await launchLane(withStatus(state, "idle"), baseInput(state.briefFile));
    expect(code).toBe(3);
    expect(lines[1]).toBe(`STARTUP_ERROR alpha: ${message}`);
    expect(state.clock.now() - START_MS).toBe(15_000);
  }
});

test("such words do not fail a lane that is working or has its goal", async () => {
  const busy = setup({ startupWaitSeconds: 30 });
  busy.world.screens["w:p9"] = ["reading: rate limit exceeded"];
  const working = await launchLane(withStatus(busy, "working"), baseInput(busy.briefFile));
  expect(working.lines[1]).toStartWith("STARTUP_NO_GOAL");

  const started = setup();
  started.world.screens["w:p9"] = ["reading: rate limit exceeded"];
  writeLaneSession(started.config, "alpha", START_MS, true);
  const ok = await launchLane(withStatus(started, "idle"), baseInput(started.briefFile));
  expect(ok.lines[1]).toBe("STARTUP_OK alpha w:p9");
});

test("the footer tells the lane how a claim is settled", async () => {
  const { deps, briefFile } = setup({ closeAfterMin: 7 });
  const brief = (await launchLane(deps, { ...baseInput(briefFile), dryRun: true })).lines[0] as string;
  expect(brief).toContain("check every signal yourself");
  expect(brief).toContain("rest for 7 minutes");
  expect(brief).toContain("claim again");
  expect(brief).toContain("not pushed");
  expect(brief).toContain(join(deps.config.stateDir, "reports", "alpha.json"));
  expect(brief).toContain('"lane":"alpha"');
  expect(brief).toContain("name it alpha or alpha-<word>");
});

test("the footer asks for evidence item by item, against the owner's request", async () => {
  const { deps, briefFile } = setup();
  const brief = (await launchLane(deps, { ...baseInput(briefFile), dryRun: true })).lines[0] as string;
  expect(brief).toContain("item by item");
  expect(brief).toContain("missing or different");
  expect(brief).toContain("Signals that hold are not enough");
});

test("the footer names approved runbooks of the lane's family by path, and none that ran out", async () => {
  const { deps, briefFile, stateDir, clock } = setup();
  const path = join(stateDir, "alpha.md");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path, "THE STEPS");
  const approval = {
    at: new Date(START_MS).toISOString(), name: "alpha", family: "alpha", path, by: "lead", from: [],
    sha256: new Bun.CryptoHasher("sha256").update("THE STEPS").digest("hex"),
    expiresAt: new Date(START_MS + 1000).toISOString(),
  };
  writeFileSync(join(stateDir, "runbooks.jsonl"), `${JSON.stringify(approval)}\n{broken\n`);
  const briefOf = async (key: string): Promise<string> =>
    (await launchLane(deps, { ...baseInput(briefFile), key, dryRun: true })).lines[0] as string;

  const brief = await briefOf("alpha-7");
  expect(brief).toContain(`Approved runbooks for this kind of job: ${path}. `);
  expect(brief).not.toContain("THE STEPS");
  expect(await briefOf("beta")).not.toContain("runbook");
  clock.advance(1000);
  expect(await briefOf("alpha-7")).not.toContain("runbook");
});

test("a lead pane given by environment is handed on, so the lane's reports find the lead", async () => {
  const { deps, world, briefFile } = setup();
  await launchLane(deps, { ...baseInput(briefFile), key: "plain" });
  expect(world.tabsCreated[0]?.env.some((item) => item.startsWith("REZONG_LEAD_PANE="))).toBe(false);

  process.env["REZONG_LEAD_PANE"] = "w:p0";
  try {
    await launchLane(deps, baseInput(briefFile));
  } finally {
    delete process.env["REZONG_LEAD_PANE"];
  }
  expect(world.tabsCreated[1]?.env).toContain("REZONG_LEAD_PANE=w:p0");
});

test("a claim recorded before readiness yields STARTUP_DONE", async () => {
  const state = setup();
  const { registry, clock } = state;
  const claimingClock: Clock = {
    now: clock.now,
    sleep: async (ms) => {
      clock.advance(ms);
      const lane = await registry.read("alpha");
      if (lane && !lane.claim) {
        await registry.write({
          ...lane,
          status: "done-claimed",
          claim: { at: new Date(clock.now()).toISOString(), evidence: "done early" },
        });
      }
    },
  };
  const deps: LaunchDeps = { ...state.deps, clock: claimingClock };

  const { lines, code } = await launchLane(deps, baseInput(state.briefFile));
  expect(code).toBe(0);
  expect(lines[1]).toBe("STARTUP_DONE alpha");
});

test("a partial claim made during the startup check counts as started", async () => {
  const state = setup();
  const { registry, clock } = state;
  state.deps.clock = {
    now: clock.now,
    sleep: async (ms) => {
      clock.advance(ms);
      const partial = { at: new Date(clock.now()).toISOString(), progress: { done: 1, total: 2 }, remaining: ["b"] };
      await registry.update("alpha", (lane) => ({ ...lane, status: "partial-claimed", partial }));
    },
  };
  const { lines, code } = await launchLane(state.deps, baseInput(state.briefFile));
  expect([lines[1], code]).toEqual(["STARTUP_OK alpha w:p9", 0]);
});

test("reopen starts the time and the count of continuations anew", async () => {
  const state = setup();
  writeLaneSession(state.config, "alpha", START_MS - 3_600_000, false);
  const at = new Date(START_MS - 60_000).toISOString();
  const claim = { at, progress: { done: 1, total: 2 }, remaining: ["b"] };
  const sent = { claimAt: at, at, progress: claim.progress, remaining: ["b"], text: "t", delivery: "delivered" as const };
  await state.registry.write(closedLane({ partial: claim, continued: [sent, sent], pauseAsked: at }));
  await reopenLane({ ...state.deps, clock: resumingClock(state, "active") }, followUp);
  const lane = await state.registry.read("alpha");
  expect(lane?.workSince).toBe(new Date(START_MS).toISOString());
  expect(lane?.openedAt).toBe(new Date(START_MS - 3_600_000).toISOString());
  expect([lane?.partial, lane?.continued, lane?.pauseAsked]).toEqual([undefined, undefined, undefined]);
});

test("a vanished pane without a claim yields STARTUP_ERROR with code 3", async () => {
  const state = setup();
  const { world, clock } = state;
  const removingClock: Clock = {
    now: clock.now,
    sleep: async (ms) => {
      clock.advance(ms);
      world.panes = world.panes.filter((pane) => pane.pane_id !== "w:p9");
    },
  };
  const deps: LaunchDeps = { ...state.deps, clock: removingClock };

  const { lines, code } = await launchLane(deps, baseInput(state.briefFile));
  expect(code).toBe(3);
  expect(lines[0]).toBe("LAUNCHED alpha pane=w:p9 tab=w:t9");
  expect(lines[1]).toBe("STARTUP_ERROR alpha: pane gone");
});

test("ready status without a goal until timeout yields STARTUP_NO_GOAL with the last lines", async () => {
  const { deps, world, briefFile } = setup({ startupWaitSeconds: 30 });
  world.screens["w:p9"] = ["$ nmr\nwaiting for input\nno goal set"];

  const { lines, code } = await launchLane(deps, baseInput(briefFile));
  expect(code).toBe(3);
  expect(lines[1]).toBe("STARTUP_NO_GOAL alpha last lines: $ nmr\nwaiting for input\nno goal set");
});

test("a non-ready status at timeout yields STARTUP_UNCONFIRMED with the status", async () => {
  const { deps, world, briefFile, clock } = setup({ startupWaitSeconds: 30 });
  const sleeper = clock.sleep.bind(clock);
  deps.clock = {
    now: clock.now,
    sleep: async (ms) => {
      await sleeper(ms);
      const pane = world.panes.find((item) => item.pane_id === "w:p9");
      if (pane) pane.agent_status = "unknown";
    },
  };
  world.screens["w:p9"] = ["crashed"];

  const { lines, code } = await launchLane(deps, baseInput(briefFile));
  expect(code).toBe(3);
  expect(lines[1]).toBe("STARTUP_UNCONFIRMED (unknown) alpha last lines: crashed");
});

test("adopt registers an existing agent pane and refuses an unknown one", async () => {
  const { deps, world, registry, briefFile } = setup();
  world.panes.push({
    pane_id: "w:p4",
    workspace_id: "w",
    tab_id: "w:t4",
    agent: "pi",
    agent_status: "idle",
    cwd: "/elsewhere",
  });
  world.processes = [
    { pid: 2, ppid: 1, elapsed: "01:00", command: "nmr" },
    { pid: 3, ppid: 2, elapsed: "00:05", command: `bash PI_SESSION_ID=${UUID}` },
  ];

  const adopted = await adoptLane(deps, { ...baseInput(briefFile), pane: "w:p4", thread: "C2:7" });
  expect(adopted.code).toBe(0);
  expect(adopted.lines).toEqual(["ADOPTED alpha pane=w:p4"]);

  const lane = await registry.read("alpha");
  expect(lane?.status).toBe("working");
  expect(lane?.pane).toBe("w:p4");
  expect(lane?.tab).toBe("w:t4");
  expect(lane?.cwd).toBe("/elsewhere");
  expect(lane?.brief).toBe(briefFile);
  expect(lane?.thread).toBe("C2:7");
  expect(lane?.session).toBe(UUID);

  const unknown = await adoptLane(deps, { ...baseInput(briefFile), key: "beta", pane: "w:p99" });
  expect(unknown.code).toBe(1);
  expect(unknown.lines.join("\n")).toContain("w:p99");
  expect(await registry.read("beta")).toBeNull();
});

test("adopt keeps the path of the brief absolute, since watch reads it from elsewhere", async () => {
  const { deps, world, registry, briefFile } = setup();
  world.panes.push({ pane_id: "w:p4", workspace_id: "w", agent: "pi", agent_status: "idle" });
  await adoptLane(deps, { ...baseInput(relative(process.cwd(), briefFile)), pane: "w:p4" });
  expect((await registry.read("alpha"))?.brief).toBe(briefFile);
});

const closedLane = (over: Partial<Lane> = {}): Lane => ({
  key: "alpha",
  title: "Alpha work",
  thread: "C1:9",
  brief: "/state/alpha.brief.md",
  done: "file /tmp/alpha-out.txt",
  cwd: "/repo",
  model: "m",
  pane: "w:p1",
  tab: "w:t1",
  session: UUID,
  openedAt: new Date(START_MS - 3_600_000).toISOString(),
  status: "closed",
  claim: { at: new Date(START_MS - 60_000).toISOString(), evidence: "done" },
  lastActivityAt: START_MS - 60_000,
  lastNudgeAt: START_MS - 120_000,
  history: [],
  ...over,
});
const followUp = { key: "alpha", text: "Also fix the footer.", done: "file /tmp/footer.txt" };

/** The session goes on in its file while the clock runs, as a resumed agent would write it. */
const resumingClock = (state: Setup, goalState: string): Clock => ({
  now: state.clock.now,
  sleep: async (ms) => {
    state.clock.advance(ms);
    const dir = sessionDirFor(state.config.sessionsDir, "/repo");
    const stamp = new Date(START_MS - 3_600_000).toISOString().replaceAll(":", "-").replaceAll(".", "-");
    const data = { goal: { state: goalState }, paused: false };
    appendFileSync(
      join(dir, `${stamp}_${UUID}.jsonl`),
      `${JSON.stringify({ type: "custom", customType: "layer:numaru:numaru:goal", data })}\n`,
    );
  },
});

test("reopen brings a closed lane back in a new tab with its session, the new text and new signals", async () => {
  const state = setup();
  const { world, registry, config } = state;
  writeLaneSession(config, "alpha", START_MS - 3_600_000, false);
  await registry.write(closedLane());

  const { lines, code } = await reopenLane({ ...state.deps, clock: resumingClock(state, "active") }, followUp);
  expect(lines).toEqual([`REOPENED alpha pane=w:p9 tab=w:t9 session=${UUID}`, "STARTUP_OK alpha w:p9"]);
  expect(code).toBe(0);
  expect(world.tabsCreated[0]).toMatchObject({ cwd: "/repo", label: "alpha" });
  expect(world.runs[0]?.command).toStartWith(`nmr --session ${UUID} `);

  const lane = await registry.read("alpha");
  expect(lane).toMatchObject({ status: "working", pane: "w:p9", tab: "w:t9", session: UUID, done: followUp.done });
  expect(lane?.brief).toBe("/state/alpha.brief.md");
  expect(lane?.claim).toBeUndefined();
  expect(lane?.lastNudgeAt).toBeUndefined();
  expect(lane?.history.at(-1)?.note).toBe("reopened");
  const text = await Bun.file(join(config.stateDir, "lanes", "alpha.reopen.md")).text();
  expect(text).toContain("Also fix the footer.");
  expect(text).toContain("/state/alpha.brief.md");
  expect(text).toContain(`Done signals: ${followUp.done}`);
});

test("reopen does not take the goal the session had before for a start", async () => {
  const state = setup({ startupWaitSeconds: 30 });
  writeLaneSession(state.config, "alpha", START_MS - 3_600_000, true);
  await state.registry.write(closedLane());
  const { lines, code } = await reopenLane(state.deps, followUp);
  expect(code).toBe(3);
  expect(lines[1]).toStartWith("STARTUP_NO_GOAL alpha");
});

test("reopen names a new start failure, not the one the session already shows", async () => {
  const limit = "You've hit your \"weekly\" usage limit, resets 3pm";
  const reopened = async (screen: string): Promise<string | undefined> => {
    const state = setup({ startupWaitSeconds: 30 });
    writeLaneSession(state.config, "alpha", START_MS - 3_600_000, false);
    const stamp = new Date(START_MS - 3_600_000).toISOString().replaceAll(":", "-").replaceAll(".", "-");
    const file = join(sessionDirFor(state.config.sessionsDir, "/repo"), `${stamp}_${UUID}.jsonl`);
    appendFileSync(file, `${JSON.stringify({ type: "message", message: { role: "assistant", content: limit } })}\n`);
    await state.registry.write(closedLane({ status: "working" }));
    state.world.screens["w:p9"] = [screen];
    return (await reopenLane(withStatus(state, "idle"), { key: "alpha" })).lines[1];
  };
  expect(await reopened(limit)).toStartWith("STARTUP_NO_GOAL alpha");
  expect(await reopened(`${limit}\nNo API key found for anthropic.`)).toBe(
    "STARTUP_ERROR alpha: No API key found for anthropic.",
  );
});

test("a reopened lane reports to the same lead and starts with fresh marks", async () => {
  const state = setup();
  writeLaneSession(state.config, "alpha", START_MS - 3_600_000, false);
  await state.registry.write(closedLane({ claimAnnounced: true, pausedWork: 2 }));
  process.env["REZONG_LEAD_PANE"] = "w:p0";
  try {
    await reopenLane({ ...state.deps, clock: resumingClock(state, "active") }, followUp);
  } finally {
    delete process.env["REZONG_LEAD_PANE"];
  }
  expect(state.world.tabsCreated[0]?.env).toContain("REZONG_LEAD_PANE=w:p0");
  const lane = await state.registry.read("alpha");
  expect(lane?.claimAnnounced).toBeUndefined();
  expect(lane?.pausedWork).toBeUndefined();
});

test("a stopped lane reopens without new text or signals; one whose agent runs does not", async () => {
  const state = setup();
  const { world, registry, config } = state;
  writeLaneSession(config, "alpha", START_MS - 3_600_000, true);
  world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "numaru", agent_status: "idle" });
  await registry.write(closedLane({ status: "working" }));

  const running = await reopenLane(state.deps, { key: "alpha" });
  expect(running.code).toBe(1);
  expect(running.lines[0]).toContain("still runs in w:p1");
  expect(world.tabsCreated).toEqual([]);

  world.shellInFront.push("w:p1");
  const stopped = await reopenLane({ ...state.deps, clock: resumingClock(state, "active") }, { key: "alpha" });
  expect(stopped.code).toBe(0);
  expect((await registry.read("alpha"))?.done).toBe("file /tmp/alpha-out.txt");
});

test("reopen refuses what it cannot bring back, and starts nothing", async () => {
  const { deps, world, registry, config } = setup();
  const refusal = async (input: Parameters<typeof reopenLane>[1], given = deps): Promise<string> => {
    const { lines, code } = await reopenLane(given, input);
    expect(code).toBe(1);
    return lines.join("\n");
  };
  expect(await refusal(followUp)).toContain("unknown lane");
  await registry.write(closedLane());
  expect(await refusal(followUp)).toContain("session file");
  writeLaneSession(config, "alpha", START_MS - 3_600_000, false);
  expect(await refusal({ key: "alpha", text: "more" })).toContain("--done");
  expect(await refusal({ key: "alpha", done: followUp.done })).toContain("--text");
  expect(await refusal({ ...followUp, done: "cmd a | b" })).toContain("sh -c");
  expect(await refusal(followUp, { ...deps, folderExists: () => false })).toContain("make /repo again");
  await registry.write(closedLane({ status: "done-claimed" }));
  expect(await refusal(followUp)).toContain("claim");
  const { session: _session, ...unrecorded } = closedLane({ openedAt: new Date(START_MS).toISOString() });
  await registry.write(unrecorded);
  expect(await refusal(followUp)).toContain("no session");
  expect(world.tabsCreated).toEqual([]);
});

test("reopen --dry-run shows the text and the argv and changes nothing", async () => {
  const { deps, world, registry, config } = setup();
  writeLaneSession(config, "alpha", START_MS - 3_600_000, false);
  await registry.write(closedLane());
  const { lines, code } = await reopenLane(deps, { ...followUp, dryRun: true });
  expect(code).toBe(0);
  expect(lines[0]).toContain("Also fix the footer.");
  expect(lines[1]).toStartWith(`ARGV ["nmr","--session","${UUID}"`);
  expect(world.tabsCreated).toEqual([]);
  expect((await registry.read("alpha"))?.status).toBe("closed");
  expect(existsSync(join(config.stateDir, "lanes", "alpha.reopen.md"))).toBe(false);
});

test("launch does not write over a lane file it cannot read", async () => {
  const { deps, world, briefFile, stateDir } = setup();
  mkdirSync(join(stateDir, "lanes"), { recursive: true });
  const path = join(stateDir, "lanes", "alpha.json");
  writeFileSync(path, '{"key":"alpha",');
  const { lines, code } = await launchLane(deps, baseInput(briefFile));
  expect(code).toBe(1);
  expect(lines[0]).toStartWith("lane alpha is unreadable: ");
  expect(await Bun.file(path).text()).toBe('{"key":"alpha",');
  expect(world.tabsCreated).toEqual([]);
});
