import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { pending } from "../src/distill.ts";
import { claimDone, closeLane, objectDone, watchTick, type FlowDeps } from "../src/flow.ts";
import { Herdr } from "../src/herdr.ts";
import { Journal } from "../src/journal.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { fakeClock, fakeRunner, HEAD_SHA, MERGE_SHA, newWorld, withState, type World } from "./fakes.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");

const lane = (key: string, extra: Partial<Lane> = {}): Lane => ({
  key,
  title: `Lane ${key}`,
  thread: "slack:T1",
  brief: `/state/lanes/${key}.brief.md`,
  done: "cmd true",
  cwd: "/repo",
  model: "anthropic/claude-fable-5",
  pane: "w:p1",
  tab: "w:t1",
  openedAt: new Date(START).toISOString(),
  status: "working",
  lastActivityAt: START,
  history: [{ at: new Date(START).toISOString(), status: "working" }],
  ...extra,
});

let state: ReturnType<typeof withState>;
let world: World;
let clock: ReturnType<typeof fakeClock>;
let deps: FlowDeps;
let registry: Registry;

beforeEach(() => {
  state = withState();
  world = newWorld();
  clock = fakeClock(START);
  const run = fakeRunner(world);
  registry = new Registry(state.config.stateDir);
  deps = {
    config: state.config,
    herdr: new Herdr(run),
    registry,
    journal: new Journal(state.config.stateDir),
    clock,
    run,
    exists: async (path) => path === "/tmp/present.txt",
  };
});

afterEach(() => {
  state.done();
});

describe("claimDone", () => {
  test("claims by key: sets claim, status done-claimed, prints CLAIMED", async () => {
    await registry.write(lane("alpha"));
    const result = await claimDone(deps, "alpha", "tests pass");
    expect(result.code).toBe(0);
    expect(result.lines).toEqual(["CLAIMED alpha 2026-01-01T00:00:00.000Z closes=2026-01-01T00:05:00.000Z"]);
    const saved = await registry.read("alpha");
    expect(saved?.status).toBe("done-claimed");
    expect(saved?.claim).toEqual({ at: "2026-01-01T00:00:00.000Z", evidence: "tests pass" });
  });

  test("without a key, resolves the lane whose pane is the caller's", async () => {
    await registry.write(lane("alpha", { pane: "w:p7" }));
    await registry.write(lane("beta", { pane: "w:p8" }));
    const result = await claimDone(deps, undefined, "done", "w:p8");
    expect(result.code).toBe(0);
    expect(result.lines[0]).toStartWith("CLAIMED beta ");
    expect((await registry.read("beta"))?.status).toBe("done-claimed");
    expect((await registry.read("alpha"))?.status).toBe("working");
    expect(world.prompts).toEqual([]);
  });

  test("without a key, a closed lane that had the same pane id is passed over", async () => {
    await registry.write(lane("a-old", { status: "closed" }));
    await registry.write(lane("b-new"));
    expect((await claimDone(deps, undefined, "done", "w:p1")).lines[0]).toStartWith("CLAIMED b-new ");
    expect((await claimDone(deps, undefined, "done", "w:p2")).lines).toEqual(["CLAIM_REFUSED no open lane for pane w:p2"]);
  });

  test("a claim made from another pane is told to the lane, with the closing time", async () => {
    await registry.write(lane("alpha"));
    world.waitStates["w:p1"] = "timeout";
    const result = await claimDone(deps, "alpha", "done", "w:p0");
    expect(result.lines[0]).toEndWith("closes=2026-01-01T00:05:00.000Z delivery=unconfirmed");
    expect(world.prompts[0]?.pane).toBe("w:p1");
    expect(world.prompts[0]?.text).toContain("2026-01-01T00:05:00.000Z");
  });

  test("refuses a closed lane and an unknown lane", async () => {
    await registry.write(lane("alpha", { status: "closed" }));
    const closed = await claimDone(deps, "alpha", "e");
    expect(closed.code).toBe(1);
    expect((await registry.read("alpha"))?.claim).toBeUndefined();
    const unknown = await claimDone(deps, "nope", "e");
    expect(unknown.code).toBe(1);
  });
});

describe("objectDone", () => {
  test("inside the window: clears the claim, prompts the pane, restores working", async () => {
    await registry.write(lane("alpha"));
    await claimDone(deps, "alpha", "evidence");
    clock.advance(2 * 60_000);
    const result = await objectDone(deps, "alpha", "tests are red");
    expect(result.code).toBe(0);
    expect(result.lines).toEqual(["OBJECTED alpha delivery=delivered"]);
    const saved = await registry.read("alpha");
    expect(saved?.status).toBe("working");
    expect(saved?.claim).toBeUndefined();
    expect(saved?.objection?.reason).toBe("tests are red");
    expect(world.prompts).toEqual([
      { pane: "w:p1", text: "Done objection: tests are red. Keep working and claim again with evidence." },
    ]);
  });

  test("says whether the objection reached the lane", async () => {
    for (const [state, outcome] of [
      ["timeout", "unconfirmed"],
      ["error", "failed"],
    ] as const) {
      await registry.write(lane("alpha"));
      await claimDone(deps, "alpha", "evidence");
      world.waitStates["w:p1"] = state;
      const { lines } = await objectDone(deps, "alpha", "red");
      expect(lines[0]).toBe(`OBJECTED alpha delivery=${outcome}`);
      expect(lines.slice(1).map((line) => line.split(" ")[0])).toEqual(outcome === "failed" ? ["PROMPT_FAIL"] : []);
    }
  });

  test("a closed lane is refused and stays closed", async () => {
    world.commands["true"] = 0;
    await registry.write(lane("alpha"));
    await claimDone(deps, "alpha", "evidence");
    await closeLane(deps, "alpha");
    const result = await objectDone(deps, "alpha", "too late");
    expect(result).toEqual({ lines: ["OBJECT_REFUSED alpha closed"], code: 1 });
    expect((await registry.read("alpha"))?.status).toBe("closed");
    expect(world.prompts).toEqual([]);
  });

  test("outside the window or without a claim: OBJECT_TOO_LATE, code 2", async () => {
    await registry.write(lane("alpha"));
    await claimDone(deps, "alpha", "evidence");
    clock.advance(6 * 60_000);
    const late = await objectDone(deps, "alpha", "too slow");
    expect(late.code).toBe(2);
    expect(late.lines).toEqual(["OBJECT_TOO_LATE alpha"]);
    expect((await registry.read("alpha"))?.status).toBe("done-claimed");

    await registry.write(lane("beta"));
    const noClaim = await objectDone(deps, "beta", "nothing claimed");
    expect(noClaim.code).toBe(2);
    expect(noClaim.lines).toEqual(["OBJECT_TOO_LATE beta"]);
  });
});

describe("closeLane", () => {
  test("keeps the session and a receipt of the checks and the cleanup on the lane", async () => {
    const session = "0f9d2c4e-1a2b-4c3d-8e9f-0123456789ab";
    world.commands["true"] = 0;
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "numaru" });
    world.processes = [
      { pid: 2, ppid: 1, elapsed: "01:00", command: "nmr" },
      { pid: 3, ppid: 2, elapsed: "00:05", command: `bash PI_SESSION_ID=${session}` },
    ];
    await registry.write(lane("alpha"));
    const { results, code } = await closeLane(deps, "alpha", "shipped");
    expect(code).toBe(0);
    const saved = await registry.read("alpha");
    expect(saved?.session).toBe(session);
    expect(saved?.receipt).toEqual({ at: "2026-01-01T00:00:00.000Z", checks: results, tab: "closed", note: "shipped" });

    await registry.write(lane("beta", { tab: "w:t2", pane: "w:p2" }));
    await closeLane(deps, "beta");
    expect((await registry.read("beta"))?.receipt?.tab).toBe("gone");
  });

  test("a check that fails leaves no receipt", async () => {
    await registry.write(lane("alpha", { done: "cmd false" }));
    expect((await closeLane(deps, "alpha")).code).toBe(2);
    expect((await registry.read("alpha"))?.receipt).toBeUndefined();
  });

  test("all signals ok: SIGNAL OK lines, threadDone hook, tab closed, lane closed", async () => {
    deps.config = {
      ...state.config,
      hooks: { threadDone: ["notify", "--thread", "{thread}", "--key", "{key}", "--text", "{text}"] },
    };
    world.refs["acme/tool#12"] = "MERGED";
    world.commands["bun test"] = 0;
    world.commands["notify --thread slack:T1 --key alpha --text all green"] = 0;
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" });
    await registry.write(
      lane("alpha", { done: "merged acme/tool#12 and file /tmp/present.txt and cmd bun test" }),
    );
    await claimDone(deps, "alpha", "all green");

    const result = await closeLane(deps, "alpha", "shipped");
    expect(result.code).toBe(0);
    expect(result.lines.slice(0, 3)).toEqual([
      `SIGNAL OK merged acme/tool#12 -> MERGED ${MERGE_SHA}`,
      "SIGNAL OK file /tmp/present.txt -> present",
      "SIGNAL OK cmd bun test -> exit 0",
    ]);
    expect(result.lines[3]).toStartWith("CLOSED alpha {");
    const summary = JSON.parse((result.lines[3] as string).slice("CLOSED alpha ".length)) as {
      checks: unknown[];
      note?: string;
    };
    expect(summary.checks).toHaveLength(3);
    expect(summary.note).toBe("shipped");
    expect(world.calls).toContainEqual([
      "notify",
      "--thread",
      "slack:T1",
      "--key",
      "alpha",
      "--text",
      "all green",
    ]);
    expect(world.tabsClosed).toEqual(["w:t1"]);
    expect((await registry.read("alpha"))?.status).toBe("closed");
  });

  test("runs the signals in the lane's folder", async () => {
    world.commands["true"] = 0;
    await registry.write(lane("alpha", { cwd: "/repo/lane" }));
    await closeLane(deps, "alpha");
    expect(world.options[world.calls.findIndex((argv) => argv[0] === "true")]?.cwd).toBe("/repo/lane");
  });

  test("a closed lane is refused: nothing is checked, nothing changes", async () => {
    await registry.write(lane("alpha", { status: "closed" }));
    const result = await closeLane(deps, "alpha");
    expect(result.code).toBe(1);
    expect(result.lines).toEqual(["CLOSE_REFUSED alpha closed"]);
    expect(world.calls).toEqual([]);
    expect((await registry.read("alpha"))?.status).toBe("closed");
  });

  test("a failing threadDone hook is reported, and the lane still closes", async () => {
    deps.config = { ...state.config, hooks: { threadDone: ["notify", "{thread}"] } };
    world.commands["true"] = 0;
    world.commands["notify slack:T1"] = { code: 3, out: "", err: "no\nsuch thread\n" };
    await registry.write(lane("alpha"));
    const result = await closeLane(deps, "alpha");
    expect(result.code).toBe(0);
    expect(result.lines[1]).toBe("HOOK_FAIL alpha threadDone exit 3: no such thread");
    expect(result.lines[2]).toContain('"hookError":"exit 3: no such thread"');
    expect((await registry.read("alpha"))?.status).toBe("closed");
  });

  test("a mark that failed inside the threadDone hook reaches the lead, though the hook itself went well", async () => {
    deps.config = { ...state.config, hooks: { threadDone: ["notify", "{thread}"] } };
    world.commands["true"] = 0;
    world.commands["notify slack:T1"] = { code: 0, out: "SENT 1.9\nMARK_FAIL slack:C1/1.2 slack: no_permission\n", err: "" };
    await registry.write(lane("alpha"));
    const result = await closeLane(deps, "alpha");
    expect(result.lines[1]).toBe("HOOK_NOTE alpha threadDone MARK_FAIL slack:C1/1.2 slack: no_permission");
    expect(result.lines[2]).not.toContain("hookError");
  });

  test("without a thread, a hook that wants one is left out", async () => {
    world.commands["true"] = 0;
    const { thread: _thread, ...rest } = lane("alpha");
    deps.config = { ...state.config, hooks: { threadDone: ["notify", "--thread={thread}"] } };
    await registry.write(rest);
    await closeLane(deps, "alpha");
    expect(world.calls.some((argv) => argv[0] === "notify")).toBe(false);

    deps.config = { ...state.config, hooks: { threadDone: ["notify", "{key}"] } };
    await registry.write({ ...rest, key: "beta" });
    await closeLane(deps, "beta");
    expect(world.calls).toContainEqual(["notify", "beta"]);
  });

  test("the threadDone hook gets the evidence without local paths and pane ids", async () => {
    deps.config = { ...state.config, hooks: { threadDone: ["notify", "{text}"] } };
    world.commands["true"] = 0;
    await registry.write(lane("alpha"));
    await claimDone(deps, "alpha", "report at /home/li/out.pdf from w:p1");
    expect((await closeLane(deps, "alpha")).code).toBe(0);
    expect(world.calls).toContainEqual(["notify", "report at [path] from [pane]"]);
  });

  test("a failing signal: SIGNAL FAIL, not-done, code 2, tab stays open", async () => {
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" });
    await registry.write(lane("alpha", { done: "cmd bun test" }));
    await claimDone(deps, "alpha", "hopeful");
    const result = await closeLane(deps, "alpha");
    expect(result.code).toBe(2);
    expect(result.lines).toEqual(["SIGNAL FAIL cmd bun test -> exit 1"]);
    expect(world.tabsClosed).toEqual([]);
    expect((await registry.read("alpha"))?.status).toBe("not-done");
  });
});

describe("the distill queue", () => {
  test("every closing puts the lane on it, a failed close does not", async () => {
    await registry.write(lane("alpha"));
    await closeLane(deps, "alpha");
    expect(await pending(state.config.stateDir)).toEqual([]);
    world.commands["true"] = 0;
    await closeLane(deps, "alpha");
    expect(await pending(state.config.stateDir)).toEqual([{ key: "alpha", closedAt: "2026-01-01T00:00:00.000Z" }]);
  });

  test("a queue that cannot be written is a line, and the lane closes with its tab", async () => {
    world.commands["true"] = 0;
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" });
    await registry.write(lane("alpha"));
    writeFileSync(join(state.config.stateDir, "distill"), "in the way");
    const { lines, code } = await closeLane(deps, "alpha");
    expect(code).toBe(0);
    expect(lines.some((line) => line.startsWith("DISTILL_QUEUE_FAIL alpha "))).toBe(true);
    expect(lines.at(-1)).toStartWith("CLOSED alpha ");
    expect(world.tabsClosed).toEqual(["w:t1"]);
  });
});

describe("what a close takes with it", () => {
  const adopted = [{ at: new Date(START).toISOString(), status: "working" as const, note: "adopted" }];

  beforeEach(() => {
    world.commands["true"] = 0;
    world.panes.push(
      { pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" },
      { pane_id: "w:p0", workspace_id: "w", tab_id: "w:t1", agent: "pi" },
    );
  });

  test("an adopted lane loses only its pane, a launched one its tab", async () => {
    await registry.write(lane("alpha", { history: adopted }));
    expect((await closeLane(deps, "alpha")).code).toBe(0);
    expect(world.tabsClosed).toEqual([]);
    expect(world.panes.map((pane) => pane.pane_id)).toEqual(["w:p0"]);

    await registry.write(lane("beta", { pane: "w:p0" }));
    await closeLane(deps, "beta");
    expect(world.tabsClosed).toEqual(["w:t1"]);
  });

  test("an adopted lane that was opened again owns the tab made for it", async () => {
    const at = new Date(START).toISOString();
    world.panes.find((pane) => pane.pane_id === "w:p0")!.tab_id = "w:t0";
    await registry.write(lane("alpha", { history: [...adopted, { at, status: "working", note: "reopened" }] }));
    await closeLane(deps, "alpha");
    expect(world.tabsClosed).toEqual(["w:t1"]);
  });

  test("a launched lane whose tab also holds someone else loses only its own pane", async () => {
    await registry.write(lane("alpha"));
    expect((await closeLane(deps, "alpha")).code).toBe(0);
    expect(world.tabsClosed).toEqual([]);
    expect(world.panes.map((pane) => pane.pane_id)).toEqual(["w:p0"]);
  });

  test("a lane whose pane is gone closes nothing, although its tab still holds a shell", async () => {
    world.panes.splice(0, world.panes.length, { pane_id: "w:p9", workspace_id: "w", tab_id: "w:t1" });
    await registry.write(lane("alpha"));
    expect((await closeLane(deps, "alpha")).code).toBe(0);
    expect(world.tabsClosed).toEqual([]);
    expect(world.panes.map((pane) => pane.pane_id)).toEqual(["w:p9"]);
  });

  test("unpushed work stops the automatic close and goes back to the lane with its path", async () => {
    world.repos.push({ remotes: ["origin"], trees: [{ path: "/repo", unpushed: 2 }] });
    await registry.write(lane("alpha"));
    await claimDone(deps, "alpha", "green");
    clock.advance(6 * 60_000);
    const lines = await watchTick(deps, clock.now());
    expect(lines).toContain("UNPUSHED alpha /repo -> 2 commits on no remote");
    expect(lines.at(-1)).toBe("LANE_NOT_DONE alpha unpushed work in /repo delivery=delivered");
    expect(world.prompts[0]?.text).toContain("unpushed work in /repo -> 2 commits on no remote");
    expect((await registry.read("alpha"))?.status).toBe("not-done");
    expect(world.tabsClosed).toEqual([]);
  });

  test("a close by hand names unpushed work, closes, and keeps that folder", async () => {
    world.repos.push({ remotes: ["origin"], trees: [{ path: "/repo" }, { path: "/wt/alpha", unpushed: 1 }] });
    await registry.write(lane("alpha"));
    const { lines, code } = await closeLane(deps, "alpha");
    expect(code).toBe(0);
    expect(lines).toContain("UNPUSHED alpha /wt/alpha -> 1 commit on no remote");
    expect(world.treesRemoved).toEqual([]);
  });

  test("a merged pull request with a deleted branch closes on its own", async () => {
    world.refs["acme/tool#1"] = "MERGED";
    world.repos.push({ remotes: ["origin"], trees: [{ path: "/repo", unpushed: 2, head: HEAD_SHA }] });
    await registry.write(lane("alpha", { done: "merged acme/tool#1" }));
    await claimDone(deps, "alpha", "merged");
    clock.advance(6 * 60_000);
    expect((await watchTick(deps, clock.now())).at(-1)).toBe("LANE_CLOSED alpha");
  });

  test("the lane's own worktree goes after the tab, the main folder stays", async () => {
    world.repos.push({ remotes: ["origin"], trees: [{ path: "/repo" }, { path: "/wt/alpha" }] });
    await registry.write(lane("alpha", { cwd: "/wt/alpha" }));
    const { lines } = await closeLane(deps, "alpha");
    expect(lines).toContain("WORKTREE_REMOVED alpha /wt/alpha");
    expect(world.treesRemoved).toEqual(["/wt/alpha"]);
    const order = world.calls.map((argv) => argv.join(" "));
    expect(order.findIndex((call) => call.includes("tab close"))).toBeLessThan(
      order.findIndex((call) => call.includes("worktree remove")),
    );
  });

  test("worktrees called <key>-… go too, also from the default repository, but not those of another lane", async () => {
    deps.config = { ...state.config, defaultCwd: "/std" };
    world.repos.push({ remotes: ["origin"], trees: [{ path: "/repo" }, { path: "/wt/alpha-docs" }, { path: "/wt/alpha-fix" }] });
    world.repos.push({ remotes: ["origin"], trees: [{ path: "/std" }, { path: "/wt/std/alpha" }] });
    await registry.write(lane("alpha"));
    await registry.write(lane("alpha-fix"));
    await closeLane(deps, "alpha");
    expect(world.treesRemoved).toEqual(["/wt/alpha-docs", "/wt/std/alpha"]);
  });

  test("unpushed work in a <key>-… worktree stops the automatic close", async () => {
    world.repos.push({ remotes: ["origin"], trees: [{ path: "/repo" }, { path: "/wt/alpha-fix", unpushed: 3 }] });
    await registry.write(lane("alpha"));
    await claimDone(deps, "alpha", "green");
    clock.advance(6 * 60_000);
    expect(await watchTick(deps, clock.now())).toContain("UNPUSHED alpha /wt/alpha-fix -> 3 commits on no remote");
    expect((await registry.read("alpha"))?.status).toBe("not-done");
  });

  test("a worktree is kept while an agent or another open lane is in it, or its tab did not close", async () => {
    const repo = { remotes: ["origin"], trees: [{ path: "/repo" }, { path: "/wt/alpha" }] };
    world.repos.push(repo);
    world.panes.push({ pane_id: "w:p5", workspace_id: "w", tab_id: "w:t5", agent: "pi", cwd: "/wt/alpha/src" });
    await registry.write(lane("alpha"));
    expect((await closeLane(deps, "alpha")).lines).toContain(
      "WORKTREE_KEPT alpha /wt/alpha -> the agent in w:p5 is working in it",
    );

    world.panes = [];
    await registry.write(lane("alpha"));
    await registry.write(lane("beta", { cwd: "/wt/alpha" }));
    expect((await closeLane(deps, "alpha")).lines).toContain(
      "WORKTREE_KEPT alpha /wt/alpha -> the lane beta is working in it",
    );

    const run = fakeRunner(world);
    deps.herdr = new Herdr(async () => ({ code: 1, out: "", err: "herdr is down" }));
    deps.run = run;
    await registry.write(lane("alpha"));
    await registry.remove("beta");
    const { lines, code } = await closeLane(deps, "alpha");
    expect(code).toBe(0);
    expect(lines.some((line) => line.startsWith("WORKTREE_KEPT alpha /wt/alpha -> its pane was not closed"))).toBe(true);
    expect(world.treesRemoved).toEqual([]);
  });
});

describe("changes made while a close is checking", () => {
  // The done check of alpha runs this first, as if another process had done it.
  const whileChecking = (change: () => Promise<unknown>): void => {
    const run = deps.run;
    deps.run = async (argv, options) => {
      if (argv.includes("check-it")) await change();
      return run(argv, options);
    };
  };

  test("an objection during the automatic close wins: nothing is closed", async () => {
    world.commands["check-it"] = 0;
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" });
    await registry.write(lane("alpha", { done: "cmd check-it" }));
    await claimDone(deps, "alpha", "green");
    clock.advance(6 * 60_000);
    whileChecking(async () => {
      const fresh = (await registry.read("alpha")) as Lane;
      delete fresh.claim;
      await registry.write({ ...fresh, status: "working" });
    });
    const lines = await watchTick(deps, clock.now());
    expect(lines.some((line) => line.startsWith("CLOSE_SKIPPED alpha"))).toBe(true);
    expect((await registry.read("alpha"))?.status).toBe("working");
    expect(world.tabsClosed).toEqual([]);
  });

  test("a new claim made during a failing check is not turned back", async () => {
    await registry.write(lane("alpha", { done: "cmd check-it" }));
    await claimDone(deps, "alpha", "first");
    clock.advance(6 * 60_000);
    whileChecking(async () => claimDone(deps, "alpha", "second"));
    await watchTick(deps, clock.now());
    const saved = await registry.read("alpha");
    expect(saved?.status).toBe("done-claimed");
    expect(saved?.claim?.evidence).toBe("second");
    expect(world.prompts).toEqual([]);
  });
});

describe("watchTick", () => {
  test("announces a new claim exactly once", async () => {
    await registry.write(lane("alpha"));
    await claimDone(deps, "alpha", 'all "green"\nPR 12');
    const first = await watchTick(deps, clock.now());
    expect(first).toEqual([
      'LANE_DONE_CLAIMED alpha pane=w:p1 closes=2026-01-01T00:05:00.000Z evidence="all \\"green\\"\\nPR 12"',
    ]);
    const second = await watchTick(deps, clock.now());
    expect(second).toEqual([]);
  });

  test("auto-closes a claim older than closeAfterMin when signals hold", async () => {
    world.commands["bun test"] = 0;
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" });
    await registry.write(lane("alpha", { done: "cmd bun test" }));
    await claimDone(deps, "alpha", "green");
    clock.advance(6 * 60_000);
    const lines = await watchTick(deps, clock.now());
    expect(lines[0]).toStartWith("LANE_DONE_CLAIMED alpha ");
    expect(lines).toContain("SIGNAL OK cmd bun test -> exit 0");
    expect(lines[lines.length - 1]).toBe("LANE_CLOSED alpha");
    expect(world.tabsClosed).toEqual(["w:t1"]);
    expect((await registry.read("alpha"))?.status).toBe("closed");
  });

  test("a lane whose check breaks does not keep the next one from closing", async () => {
    world.commands["true"] = 0;
    await registry.write(lane("alpha"));
    await registry.write(lane("beta"));
    await claimDone(deps, "alpha", "e");
    await claimDone(deps, "beta", "e");
    clock.advance(6 * 60_000);
    const read = registry.read.bind(registry);
    registry.read = async (key) => {
      if (key === "alpha") throw new Error("disk\ntrouble");
      return read(key);
    };
    const lines = await watchTick(deps, clock.now());
    expect(lines).toContain("LANE_CHECK_FAIL alpha disk trouble");
    expect(lines.at(-1)).toBe("LANE_CLOSED beta");
  });

  test("without gh the claim fails its check, and the tick goes on", async () => {
    const run = deps.run;
    deps.run = async (argv, options) =>
      argv[0] === "gh" ? { code: 127, out: "", err: "cannot run gh" } : run(argv, options);
    await registry.write(lane("alpha", { done: "merged acme/tool#1" }));
    await claimDone(deps, "alpha", "merged");
    clock.advance(6 * 60_000);
    expect(await watchTick(deps, clock.now())).toContain("SIGNAL FAIL merged acme/tool#1 -> cannot run gh");
  });

  test("a vanished pane never kills the watch tick: the failure becomes a PROMPT_FAIL line", async () => {
    world.waitStates["w:p1"] = "error";
    await registry.write(lane("alpha", { done: "cmd bun test" }));
    await claimDone(deps, "alpha", "hopeful");
    clock.advance(6 * 60_000);
    const lines = await watchTick(deps, clock.now());
    expect(lines.some((line) => line.startsWith("PROMPT_FAIL w:p1"))).toBe(true);
    expect(lines[lines.length - 1]).toBe("LANE_NOT_DONE alpha cmd bun test delivery=failed");
    expect((await registry.read("alpha"))?.status).toBe("not-done");
  });

  test("marks not-done and prompts the lane when verification fails", async () => {
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1", agent: "pi" });
    await registry.write(lane("alpha", { done: "cmd bun test" }));
    await claimDone(deps, "alpha", "hopeful");
    clock.advance(6 * 60_000);
    const lines = await watchTick(deps, clock.now());
    expect(lines).toContain("SIGNAL FAIL cmd bun test -> exit 1");
    expect(lines[lines.length - 1]).toBe("LANE_NOT_DONE alpha cmd bun test delivery=delivered");
    expect((await registry.read("alpha"))?.status).toBe("not-done");
    const prompt = world.prompts[world.prompts.length - 1];
    expect(prompt?.pane).toBe("w:p1");
    expect(prompt?.text).toContain("cmd bun test -> exit 1");
    expect(world.tabsClosed).toEqual([]);
  });
});
