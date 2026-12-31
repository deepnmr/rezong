import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { claimDone, closeLane, watchTick, type FlowDeps } from "../src/flow.ts";
import { Herdr } from "../src/herdr.ts";
import { Journal } from "../src/journal.ts";
import { reportPath } from "../src/lane-report.ts";
import { claimPartial, parseProgress } from "../src/partial.ts";
import { pauseLane, resumeLane } from "../src/pause.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { tellLane } from "../src/tell.ts";
import { fakeClock, fakeRunner, newWorld, withState, type World } from "./fakes.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const PANE = "w:p1";

let state: ReturnType<typeof withState>;
let world: World;
let clock: ReturnType<typeof fakeClock>;
let registry: Registry;
let deps: FlowDeps;
let host: { load1: number; memFreePct: number; diskFreeGb: number };

beforeEach(() => {
  state = withState();
  world = newWorld();
  clock = fakeClock(START);
  registry = new Registry(state.config.stateDir);
  host = { load1: 1, memFreePct: 80, diskFreeGb: 500 };
  const run = fakeRunner(world);
  deps = {
    config: state.config,
    herdr: new Herdr(run, async () => {}),
    registry,
    journal: new Journal(state.config.stateDir),
    clock,
    run,
    host: () => host,
  };
  world.panes.push({ pane_id: PANE, workspace_id: "w", tab_id: "w:t1", agent: "pi", agent_status: "idle" });
  world.waitStates[PANE] = "working";
  writeFileSync(join(state.dir, "brief.md"), "Write five pages.\n\n<!-- rezong footer start -->\nnever retry\n<!-- rezong footer end -->\n");
});
afterEach(() => {
  state.done();
});

const lane = (extra: Partial<Lane> = {}): Lane => ({
  key: "alpha",
  title: "Alpha",
  brief: join(state.dir, "brief.md"),
  done: "cmd true",
  cwd: "/repo",
  model: "m",
  pane: PANE,
  tab: "w:t1",
  openedAt: new Date(START).toISOString(),
  status: "working",
  lastActivityAt: START,
  history: [],
  ...extra,
});

const writeReport = (over: Record<string, unknown> = {}): void => {
  const path = reportPath(state.config.stateDir, "alpha");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({ lane: "alpha", status: "partial", summary: "s", notDone: ["x"], externalEffects: false, ...over }),
  );
  utimesSync(path, clock.now() / 1000, clock.now() / 1000);
};

const claim = async (progress: string, remaining: string[], report: Record<string, unknown> | null = {}) => {
  clock.advance(MIN);
  if (report !== null) writeReport(report);
  const parsed = parseProgress(progress);
  if (typeof parsed === "string") throw new Error(parsed);
  return claimPartial(deps, "alpha", { progress: parsed, remaining });
};

const tick = (): Promise<string[]> => watchTick(deps, clock.now());
const saved = async (): Promise<Lane> => (await registry.read("alpha")) as Lane;
const heldLine = (lines: string[]): string | undefined => lines.find((line) => line.startsWith("LANE_PARTIAL_HELD"));

describe("claimPartial", () => {
  test("records progress and what is left, and waits for watch", async () => {
    await registry.write(lane());
    const result = await claim("3/5", ["footer", "index"]);
    expect(result).toEqual({
      lines: ["PARTIAL_CLAIMED alpha 2026-01-01T00:01:00.000Z progress=3/5 remaining=2"],
      code: 0,
    });
    expect((await saved()).status).toBe("partial-claimed");
    expect((await saved()).partial).toEqual({
      at: "2026-01-01T00:01:00.000Z",
      progress: { done: 3, total: 5 },
      remaining: ["footer", "index"],
    });
    expect(world.prompts).toEqual([]);
  });

  test("progress is P/N with something left", () => {
    expect(parseProgress("0/5")).toEqual({ done: 0, total: 5 });
    for (const bad of ["5/5", "6/5", "0/0", "3", "a/b", "-1/5", "1.5/5", ""]) expect(parseProgress(bad)).toBeString();
  });

  test("a partial claim takes back a full one, and a full one replaces a partial one", async () => {
    await registry.write(lane());
    await claimDone(deps, "alpha", "all");
    await claim("3/5", ["footer"]);
    expect((await saved()).claim).toBeUndefined();
    await claimDone(deps, "alpha", "all");
    expect((await saved()).status).toBe("done-claimed");
    expect((await saved()).partial).toBeUndefined();
  });

  test("a closed or unknown lane is refused", async () => {
    await registry.write(lane({ status: "closed" }));
    expect((await claim("3/5", ["footer"])).lines).toEqual(["CLAIM_REFUSED alpha closed"]);
    await registry.remove("alpha");
    expect((await claim("3/5", ["footer"])).code).toBe(1);
  });
});

describe("watch goes on with what is left", () => {
  test("announces the claim, asks once for the open items only, and records what it sent", async () => {
    await registry.write(lane());
    await claim("3/5", ["footer", "index"]);
    expect(await tick()).toEqual([
      'LANE_PARTIAL_CLAIMED alpha pane=w:p1 progress=3/5 remaining=["footer","index"]',
      "LANE_CONTINUED alpha 1/2 progress=3/5 delivery=delivered",
    ]);
    expect(world.prompts).toHaveLength(1);
    const text = world.prompts[0]?.text ?? "";
    expect(text).toContain("(1) footer (2) index");
    const after = await saved();
    expect(after.status).toBe("working");
    expect(after.continued).toEqual([
      {
        claimAt: "2026-01-01T00:01:00.000Z",
        at: "2026-01-01T00:01:00.000Z",
        progress: { done: 3, total: 5 },
        remaining: ["footer", "index"],
        text,
        delivery: "delivered",
      },
    ]);
    expect(await tick()).toEqual([]);
    expect(world.prompts).toHaveLength(1);
  });

  test("two continuations at most, then the lead has it, told once", async () => {
    await registry.write(lane());
    await claim("1/5", ["a", "b", "c", "d"]);
    await tick();
    await claim("2/5", ["b", "c", "d"]);
    expect(await tick()).toContain("LANE_CONTINUED alpha 2/2 progress=2/5 delivery=delivered");
    await claim("3/5", ["c", "d"]);
    const third = await tick();
    expect(third[0]).toStartWith("LANE_PARTIAL_CLAIMED alpha ");
    expect(third[1]).toBe("LANE_PARTIAL_HELD alpha it was continued 2 times already");
    expect(third).toHaveLength(2);
    expect(await tick()).toEqual([]);
    expect((await saved()).status).toBe("partial-claimed");
    expect(world.prompts).toHaveLength(2);
  });

  test("a lane still in its turn is not interrupted", async () => {
    await registry.write(lane());
    await claim("3/5", ["footer"]);
    const pane = world.panes[0]!;
    pane.agent_status = "working";
    expect(await tick()).toHaveLength(1);
    expect(world.prompts).toEqual([]);
    pane.agent_status = "idle";
    expect(await tick()).toEqual(["LANE_CONTINUED alpha 1/2 progress=3/5 delivery=delivered"]);
  });

  test("a full host puts it off to a later tick and says so once; its own pane needs no new room", async () => {
    deps.config = { ...deps.config, guard: { ...deps.config.guard, panesMax: 1 } };
    await registry.write(lane());
    await claim("3/5", ["footer"]);
    host.memFreePct = 5;
    expect((await tick()).at(-1)).toBe("LANE_CONTINUE_WAITS alpha mem 5%<20%");
    expect(await tick()).toEqual([]);
    expect((await saved()).status).toBe("partial-claimed");
    expect((await saved()).continued).toBeUndefined();
    host.memFreePct = 80;
    expect((await tick()).at(-1)).toStartWith("LANE_CONTINUED alpha 1/2");
  });

  test("what only the owner can settle is left out of the text", async () => {
    await registry.write(lane());
    await claim("3/6", ["footer", "owner: pick a price", "Choose the logo"], { ownerDecisions: ["choose the logo"] });
    await tick();
    expect(world.prompts[0]?.text).toContain("(1) footer");
    expect(world.prompts[0]?.text).not.toContain("(2)");
    expect(world.prompts[0]?.text).not.toContain("price");
  });
});

describe("watch leaves it to the lead", () => {
  const holds = async (why: string): Promise<void> => {
    expect(heldLine(await tick())).toContain(why);
    expect(await tick()).toEqual([]);
    expect(world.prompts).toEqual([]);
    expect((await saved()).status).toBe("partial-claimed");
  };

  beforeEach(async () => {
    await registry.write(lane());
  });

  test("after continueMaxHours", async () => {
    clock.advance(3 * HOUR);
    await claim("3/5", ["footer"]);
    await holds("3 hours");
  });

  test("without progress", async () => {
    await claim("0/5", ["footer"]);
    await holds("no progress");
  });

  test("when everything left is the owner's", async () => {
    await claim("3/5", ["owner: pick a price", "choose the logo"], { ownerDecisions: ["Choose the logo"] });
    await holds("owner");
  });

  test("when the report is missing, old, of another status, or tells of effects outside", async () => {
    await claim("3/5", ["footer"], null);
    await holds("no report file");

    writeReport();
    clock.advance(MIN);
    await registry.write(lane({ workSince: new Date(clock.now()).toISOString() }));
    await claim("3/5", ["footer"], null);
    await holds("older than this round of work");

    await claim("3/5", ["footer"], { status: "blocked" });
    await holds("says blocked");

    await claim("3/5", ["footer"], { externalEffects: true });
    await holds("outside its own files");
  });

  test("when a checkpoint of this job has a remote effect; one from the job before does not count", async () => {
    const step = { step: "push", result: "ok", evidence: [], remoteEffects: ["pushed main"] };
    await deps.journal.checkpoint("alpha", step, START);
    clock.advance(MIN);
    await registry.write(lane({ workSince: new Date(clock.now()).toISOString() }));
    await deps.journal.checkpoint("alpha", { ...step, step: "mail", remoteEffects: ["mailed ana"] }, clock.now() + MIN);
    await claim("3/5", ["footer"]);
    const line = heldLine(await tick());
    expect(line).toContain("mailed ana");
    expect(line).not.toContain("pushed main");
  });

  test("when the brief forbids another try, or cannot be read", async () => {
    for (const words of ["Do not retry this.", "No retries, please.", "재시도 금지", "다시 시도하지 말 것"]) {
      writeFileSync(join(state.dir, "brief.md"), `Pay the bill.\n${words}`);
      await claim("3/5", ["footer"]);
      await holds("brief");
    }
    await registry.write(lane({ brief: join(state.dir, "gone.md") }));
    await claim("3/5", ["footer"]);
    await holds("brief cannot be read");
  });

  test("when the text does not reach the lane", async () => {
    world.waitStates[PANE] = "error";
    await claim("3/5", ["footer"]);
    const lines = await tick();
    expect(lines.some((line) => line.startsWith("PROMPT_FAIL w:p1"))).toBe(true);
    expect(heldLine(lines)).toContain("could not be delivered");
    expect((await saved()).status).toBe("partial-claimed");
    expect((await saved()).continued?.[0]?.delivery).toBe("failed");
    expect(await tick()).toEqual([]);
  });

  test("when a watch died while it was sending: the text may have arrived", async () => {
    await claim("3/5", ["footer"]);
    const run = fakeRunner(world);
    deps.herdr = new Herdr(async (argv, options) => {
      if (argv[2] === "prompt") throw new Error("killed");
      return run(argv, options);
    });
    const update = registry.update.bind(registry);
    let writes = 0;
    registry.update = async (key, change) => (++writes > 2 ? null : update(key, change));
    await tick();
    registry.update = update;
    deps.herdr = new Herdr(run);
    expect((await saved()).continued?.[0]?.delivery).toBeUndefined();
    expect(await tick()).toEqual([]);
    clock.advance(2 * MIN);
    await holds("not known whether");
  });
});

test("after a continuation, the same items or no more progress go to the lead", async () => {
  for (const [progress, remaining, why] of [
    ["3/5", ["index"], "no further"],
    ["4/5", [" Index ", "FOOTER"], "same"],
  ] as const) {
    await registry.write(lane({ workSince: new Date(clock.now()).toISOString() }));
    await claim("3/5", ["footer", "index"]);
    await tick();
    await claim(progress, [...remaining]);
    expect(heldLine(await tick())).toContain(why);
  }
});

describe("the owner's pause wins", () => {
  const onGoalCommand = (): void => {
    const run = fakeRunner(world);
    world.screens[PANE] = [""];
    deps.herdr = new Herdr(async (argv, options) => {
      const sent = argv[2] === "prompt" ? String(argv[4]) : "";
      if (sent === "/goal pause") world.screens[PANE] = [`${world.screens[PANE]?.[0]}\nGoal paused.`];
      if (sent === "/goal resume") world.screens[PANE] = [`${world.screens[PANE]?.[0]}\nGoal resumed.`];
      return run(argv, options);
    });
  };

  test("a partial claim can be paused, and goes on only after the resume", async () => {
    onGoalCommand();
    await registry.write(lane());
    await claim("3/5", ["footer"]);
    expect((await pauseLane(deps, "alpha")).lines).toEqual(["PAUSED alpha"]);
    expect(await tick()).toEqual([]);
    expect((await resumeLane(deps, "alpha")).lines).toEqual(["RESUMED alpha"]);
    expect((await saved()).status).toBe("partial-claimed");
    expect((await tick()).at(-1)).toStartWith("LANE_CONTINUED alpha 1/2");
  });

  test("a partial claim made while paused is only recorded", async () => {
    onGoalCommand();
    await registry.write(lane({ status: "paused", pausedFrom: "working" }));
    expect((await claim("3/5", ["footer"])).lines[0]).toEndWith("remaining=1 paused");
    expect((await saved()).status).toBe("paused");
    expect(await tick()).toEqual([]);
    await resumeLane(deps, "alpha");
    expect((await tick()).at(-1)).toStartWith("LANE_CONTINUED alpha 1/2");
  });

  test("a watch that looks while the pause is under way sends nothing", async () => {
    onGoalCommand();
    await registry.write(lane());
    await claim("3/5", ["footer"]);
    const { herdr } = deps;
    let seen: string[] = [];
    const prompt = herdr.prompt.bind(herdr);
    herdr.prompt = async (pane, text, timeoutMs) => {
      if (text === "/goal pause") seen = await tick();
      return prompt(pane, text, timeoutMs);
    };
    expect((await pauseLane(deps, "alpha")).code).toBe(0);
    expect(seen.map((line) => line.split(" ")[0])).toEqual(["LANE_PARTIAL_CLAIMED"]);
    expect(world.prompts.map((item) => item.text)).toEqual(["/goal pause"]);
  });

  test("a pause asked for in the last moment before sending is seen under the lock", async () => {
    await registry.write(lane());
    await claim("3/5", ["footer"]);
    deps.host = async () => {
      await registry.update("alpha", (fresh) => ({ ...fresh, pauseAsked: new Date(clock.now()).toISOString() }));
      return host;
    };
    expect(await tick()).toHaveLength(1);
    expect(world.prompts).toEqual([]);
    expect((await saved()).continued).toBeUndefined();
  });

  test("a pause that comes while a continuation is being sent waits for it and has the last word", async () => {
    onGoalCommand();
    await registry.write(lane());
    await claim("3/5", ["footer"]);
    const { herdr } = deps;
    const prompt = herdr.prompt.bind(herdr);
    let release = (): void => {};
    const sent = new Promise<void>((resolve) => {
      release = resolve;
    });
    let pausing: Promise<unknown> | undefined;
    herdr.prompt = async (pane, text, timeoutMs) => {
      if (!text.startsWith("/goal")) {
        pausing = pauseLane({ ...deps, clock: { now: clock.now, sleep: () => sent } }, "alpha");
        await Bun.sleep(30);
      }
      return prompt(pane, text, timeoutMs);
    };
    await tick();
    release();
    expect(await pausing).toEqual({ lines: ["PAUSED alpha"], code: 0 });
    expect(world.prompts.map((item) => item.text.slice(0, 11))).toEqual(["You claimed", "/goal pause"]);
    expect((await saved()).status).toBe("paused");
    expect((await saved()).pausedFrom).toBe("working");
  });

  test("an unconfirmed pause still keeps the lane from being continued, until resume", async () => {
    await registry.write(lane());
    await claim("3/5", ["footer"]);
    world.screens[PANE] = ["nothing to see"];
    expect((await pauseLane(deps, "alpha")).code).toBe(3);
    expect(world.prompts).toHaveLength(1);
    clock.advance(2 * MIN);
    expect(heldLine(await tick())).toContain("pause");
    expect(await tick()).toEqual([]);
    expect(world.prompts).toHaveLength(1);
    expect((await resumeLane(deps, "alpha")).lines).toEqual(["RESUMED alpha already"]);
    expect((await tick()).at(-1)).toStartWith("LANE_CONTINUED alpha 1/2");
  });
});

describe("the lead takes over", () => {
  test("tell brings a held lane back to work and keeps the count", async () => {
    await registry.write(lane());
    await claim("3/5", ["footer"]);
    await tick();
    await claim("3/5", ["footer"]);
    await tick();
    expect((await tellLane(deps, "alpha", "Leave the footer out.")).code).toBe(0);
    expect((await saved()).status).toBe("working");
    expect((await saved()).continued).toHaveLength(1);
  });

  test("tell --done starts time and count anew", async () => {
    const old = { claimAt: "x", at: "x", progress: { done: 1, total: 2 }, remaining: ["a"], text: "t", delivery: "delivered" as const };
    await registry.write(lane({ continued: [old, old] }));
    clock.advance(10 * HOUR);
    await tellLane(deps, "alpha", "Now the shop.", "cmd true");
    expect((await saved()).workSince).toBe(new Date(clock.now()).toISOString());
    expect((await saved()).continued).toBeUndefined();
    await claim("1/5", ["b"]);
    expect((await tick()).at(-1)).toStartWith("LANE_CONTINUED alpha 1/2");
  });

  test("tell waits its turn while a continuation is being sent", async () => {
    await registry.write(lane());
    await claim("3/5", ["footer"]);
    const { herdr } = deps;
    const prompt = herdr.prompt.bind(herdr);
    let told: { lines: string[]; code: number } | undefined;
    herdr.prompt = async (pane, text, timeoutMs) => {
      told ??= await tellLane(deps, "alpha", "x");
      return prompt(pane, text, timeoutMs);
    };
    await tick();
    expect(told?.code).toBe(1);
    expect(told?.lines[0]).toContain("being continued right now");
    expect(world.prompts).toHaveLength(1);
  });

  test("a close by hand still checks the signals", async () => {
    await registry.write(lane());
    await claim("3/5", ["footer"]);
    expect((await closeLane(deps, "alpha")).code).toBe(2);
    expect((await saved()).status).toBe("not-done");
    expect(await tick()).toEqual([]);
  });
});
