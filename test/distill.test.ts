import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  candidatePath, distillLane, distillList, enqueue, familyOf, judge, pending, settle, type DistillDeps,
} from "../src/distill.ts";
import type { LaneReview } from "../src/distill-inputs.ts";
import { Journal } from "../src/journal.ts";
import { reportPath, type LaneReport } from "../src/lane-report.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { sessionDirFor } from "../src/sessions.ts";
import { fakeClock, withState } from "./fakes.ts";

const START = Date.parse("2026-12-30T10:00:00.000Z");
const at = (minute: number): string => new Date(START + minute * 60_000).toISOString();
const SESSION = "01a2c4f2-8d31-76bf-a981-49b7795614d4";

let state: ReturnType<typeof withState>;
let work: string;
let deps: DistillDeps;

beforeEach(() => {
  state = withState();
  work = join(state.dir, "work");
  mkdirSync(work, { recursive: true });
  const { stateDir } = state.config;
  deps = { config: state.config, registry: new Registry(stateDir), journal: new Journal(stateDir), clock: fakeClock(START) };
});
afterEach(() => state.done());

const closedLane = (key: string, extra: Partial<Lane> = {}): Lane => ({
  key,
  title: `Lane ${key}`,
  brief: "/b.md",
  done: "file out/result.txt",
  cwd: work,
  model: "m",
  pane: "w:p1",
  tab: "w:t1",
  session: SESSION,
  openedAt: at(0),
  status: "closed",
  claim: { at: at(10), evidence: "e" },
  lastActivityAt: START,
  history: [{ at: at(0), status: "working", note: "launched" }, { at: at(20), status: "closed" }],
  ...extra,
});

const reportOf = (key: string, extra: Partial<LaneReport> = {}): LaneReport => ({
  lane: key,
  status: "done",
  summary: "Shipped it",
  notDone: [],
  risks: [],
  pitfalls: ["the build needs node 22"],
  externalEffects: false,
  ownerDecisions: [],
  ...extra,
});

/** Where the footer of its brief tells the lane to write it. */
const putReport = (key: string, extra: Partial<LaneReport> = {}): void => {
  const path = reportPath(state.config.stateDir, key);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(reportOf(key, extra)));
};

const pass = (extra: Partial<LaneReview> = {}): LaneReview => ({
  at: at(15),
  basis: at(10),
  reviewer: "lead",
  items: [{ item: "ships", verdict: "PASS", evidence: "PR 1" }],
  ...extra,
});

const putReview = (key: string, review: LaneReview): void => {
  const path = join(state.config.stateDir, "lanes", `${key}.reviews.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(review)}\n`);
};

const putSession = (messages: { role: string; content: unknown; minute?: number }[]): void => {
  const dir = sessionDirFor(state.config.sessionsDir, work);
  mkdirSync(dir, { recursive: true });
  const lines = messages.map(({ role, content, minute = 1 }) =>
    JSON.stringify({ type: "message", timestamp: at(minute), message: { role, content } }),
  );
  writeFileSync(join(dir, `2026-12-30T10-00-00-000Z_${SESSION}.jsonl`), `${lines.join("\n")}\n{"type":"mess`);
};

const said = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const ran = (command: string, name = "bash") => ({
  role: "assistant",
  content: [{ type: "toolCall", id: "c", name, arguments: { command } }],
});

test("familyOf takes numbers and dates off the end of a lane name, and nothing else", () => {
  const names = {
    "release-12": "release",
    "blog-post-2026-12-31": "blog-post",
    "blog-post-20261231-2": "blog-post",
    "fix-http2": "fix-http2",
    "r32-office": "r32-office",
    deploy: "deploy",
    "2026-12-31": "2026-12-31",
  };
  for (const [name, family] of Object.entries(names)) expect(familyOf(name)).toBe(family);
});

describe("the queue", () => {
  test("a closing is queued once, a settled one is gone, the next closing comes back", async () => {
    const dir = state.config.stateDir;
    const lane = closedLane("alpha");
    await enqueue(dir, lane, START);
    await enqueue(dir, lane, START);
    expect(readFileSync(join(dir, "distill", "queue.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
    await enqueue(dir, closedLane("beta"), START);
    expect((await pending(dir)).map((item) => item.key)).toEqual(["alpha", "beta"]);

    expect(await settle(dir, "alpha", START)).toBe(true);
    expect(await settle(dir, "alpha", START)).toBe(false);
    await enqueue(dir, lane, START);
    expect((await pending(dir)).map((item) => item.key)).toEqual(["beta"]);

    await enqueue(dir, { ...lane, history: [...lane.history, { at: at(40), status: "closed" }] }, START);
    expect(await pending(dir)).toEqual([{ key: "beta", closedAt: at(20) }, { key: "alpha", closedAt: at(40) }]);
  });

  test("an open lane is not queued", async () => {
    await enqueue(state.config.stateDir, closedLane("alpha", { status: "working" }), START);
    expect(await pending(state.config.stateDir)).toEqual([]);
  });

  test("the report is kept, so the verdict outlives the lane's folder", async () => {
    const lane = closedLane("alpha", { cwd: join(work, "gone") });
    mkdirSync(join(work, "gone", "out"), { recursive: true });
    writeFileSync(join(work, "gone", "out", "report.json"), JSON.stringify(reportOf("alpha")));
    await deps.registry.write(lane);
    await enqueue(state.config.stateDir, lane, START);
    writeFileSync(join(work, "gone", "out", "report.json"), "{}");
    putReview("alpha", pass());
    expect((await distillList(deps)).lines).toEqual([`DISTILL alpha ${at(20)} family=alpha kind=procedure`]);
  });
});

describe("judge", () => {
  const report = reportOf("a");

  test("closed, reported done, nothing undone, reviewed PASS throughout: a procedure", () => {
    expect(judge(closedLane("a"), report, [pass()])).toEqual({ kind: "procedure", reasons: [] });
    const { claim: _claim, ...byHand } = closedLane("a", { receipt: { at: at(21), checks: [], tab: "gone" } });
    expect(judge(byHand, report, [pass({ basis: at(21) })]).kind).toBe("procedure");
  });

  test("without a report, or still open: nothing", () => {
    const problem = "no report file";
    expect(judge(closedLane("a"), { problem }, [pass()])).toEqual({ kind: "none", reasons: [problem] });
    expect(judge(closedLane("a", { status: "working" }), report, [pass()]).kind).toBe("none");
  });

  test("anything less: pitfalls only, with the reason", () => {
    const { claim: _claim, ...unclaimed } = closedLane("a", { receipt: { at: at(10), checks: [], tab: "gone" } });
    const item = { item: "x", verdict: "PASS", evidence: "e" };
    const cases: [Lane, LaneReport, LaneReview[], string][] = [
      [closedLane("a", { objection: { at: at(12), reason: "r" } }), report, [pass()], "objection"],
      [{ ...unclaimed, objection: { at: at(5), reason: "r" } }, report, [pass()], "objection"],
      [closedLane("a"), { ...report, status: "partial" }, [pass()], "report says partial"],
      [closedLane("a"), { ...report, notDone: ["docs"] }, [pass()], "1 not done"],
      [closedLane("a"), report, [], "no independent review"],
      [closedLane("a"), report, [pass({ basis: at(5) })], "no independent review"],
      [closedLane("a"), report, [pass({ reviewer: "a" })], "no independent review"],
      [closedLane("a"), report, [pass({ items: [item, { item: "y", verdict: "WARN" }] })], "not PASS"],
      [closedLane("a"), report, [pass({ items: [{ item: "y", verdict: "PASS" }] })], "not PASS"],
      [closedLane("a"), report, [pass({ items: [] })], "not PASS"],
      [closedLane("a"), report, [pass(), pass({ reviewer: "b", items: [{ item: "y", verdict: "UNDECIDABLE" }] })], "not PASS"],
    ];
    for (const [lane, given, reviews, reason] of cases) {
      const verdict = judge(lane, given, reviews);
      expect(verdict.kind).toBe("pitfalls");
      expect(verdict.reasons.join()).toContain(reason);
    }
  });

  test("an objection answered by a later claim, and a review its reviewer replaced, do not count", () => {
    const lane = closedLane("a", { objection: { at: at(5), reason: "r" } });
    const warned = pass({ items: [{ item: "y", verdict: "WARN" }] });
    expect(judge(lane, report, [warned, pass()]).kind).toBe("procedure");
  });
});

describe("the candidate", () => {
  test("a procedure has steps, pitfalls and an excerpt of the lane's own words and commands only", async () => {
    putReport("alpha-3", { runbook: ["bump the version", "push the tag"] });
    putReview("alpha-3", pass());
    await deps.registry.write(closedLane("alpha-3"));
    putSession([
      { ...said("before the lane was opened"), minute: -60 },
      { role: "user", content: "You are the alpha-3 lane. OWNER WORDS" },
      { role: "assistant", content: [{ type: "thinking", thinking: "SECRET THOUGHT" }, { type: "text", text: "First the tests.\n\nThen the tag." }] },
      ran("bun test \\\n  --only THE_SECOND_LINE"),
      ran("bun run dev", "bg_run"),
      { role: "assistant", content: [{ type: "toolCall", name: "write", arguments: { path: "f", content: "FILE BODY" } }] },
      { role: "toolResult", content: [{ type: "text", text: "TOOL OUTPUT" }] },
      said("password is hunter22\nmail ana@example.com"),
    ]);
    const { lines, code } = await distillLane(deps, "alpha-3");
    expect(code).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("# Lane alpha-3");
    expect(text).toContain("family alpha,");
    expect(text).toContain("## Summary\n\nShipped it");
    expect(text).toContain("## Steps\n\n- bump the version\n- push the tag");
    expect(text).toContain("- the build needs node 22");
    const excerpt = text.split("excerpt start -->\n")[1]?.split("\n<!-- rezong excerpt end")[0];
    expect(excerpt).toBe("> First the tests.\n> Then the tag.\n$ bun test \\\n$ bun run dev");
    expect(text).toContain("[2 lines left out: 1 secret, 1 email]");
    for (const never of ["OWNER", "THOUGHT", "FILE BODY", "TOOL OUTPUT", "SECOND_LINE", "hunter22", "before the lane"])
      expect(text).not.toContain(never);
    expect(existsSync(candidatePath(state.config.stateDir, "alpha-3"))).toBe(false);
  });

  test("the excerpt ends after 40 lines, long ones are cut; without material the checkpoints are the steps", async () => {
    putReport("alpha");
    putReview("alpha", pass());
    await deps.registry.write(closedLane("alpha"));
    await deps.journal.checkpoint("alpha", { step: "s1", result: "tag pushed", evidence: [], remoteEffects: [] }, START);
    putSession([said("word ".repeat(100)), ...Array.from({ length: 60 }, (_, index) => ran(`step ${index}`)), said("word ".repeat(100))]);
    const text = (await distillLane(deps, "alpha")).lines.join("\n");
    const excerpt = text.split("excerpt start -->\n")[1]?.split("\n<!-- rezong excerpt end")[0]?.split("\n") ?? [];
    expect(excerpt).toHaveLength(40);
    expect(excerpt[0]).toBe("$ step 21");
    expect(excerpt.at(-1)?.length).toBeLessThan(210);
    expect(text).toContain("- s1: tag pushed");
  });

  test("pitfalls only: neither steps nor excerpt", async () => {
    putReport("alpha", { status: "partial" });
    await deps.registry.write(closedLane("alpha"));
    putSession([said("secret plan")]);
    const text = (await distillLane(deps, "alpha")).lines.join("\n");
    expect(text).toContain("Verdict: pitfalls (its report says partial; no independent review of its last claim)");
    expect(text).toContain("- the build needs node 22");
    expect(text).not.toContain("## Steps");
    expect(text).not.toContain("secret plan");
  });

  test("no report: nothing is made", async () => {
    await deps.registry.write(closedLane("alpha"));
    expect(await distillLane(deps, "alpha", { write: true })).toEqual({
      lines: ["DISTILL_NONE alpha no report file"],
      code: 0,
    });
    expect(existsSync(candidatePath(state.config.stateDir, "alpha"))).toBe(false);
    expect((await distillLane(deps, "nope")).code).toBe(1);
  });

  test("a report from before the lane's last job teaches nothing", async () => {
    putReport("alpha");
    putReview("alpha", pass());
    const lane = closedLane("alpha", { workSince: new Date(Date.now() + 60_000).toISOString() });
    await deps.registry.write(lane);
    await enqueue(state.config.stateDir, lane, START);
    expect((await distillList(deps)).lines[0]).toContain("kind=none (its report ");
  });

  test("--write writes the candidate, and never over one that was edited", async () => {
    putReport("alpha");
    putReview("alpha", pass());
    await deps.registry.write(closedLane("alpha"));
    const path = candidatePath(state.config.stateDir, "alpha");
    for (let round = 0; round < 2; round++)
      expect(await distillLane(deps, "alpha", { write: true })).toEqual({ lines: [`CANDIDATE alpha kind=procedure ${path}`], code: 0 });
    writeFileSync(path, "rewritten by the lead");
    expect((await distillLane(deps, "alpha", { write: true })).code).toBe(1);
    expect(readFileSync(path, "utf8")).toBe("rewritten by the lead");
  });

  test("--drop takes a lane off the queue", async () => {
    await deps.registry.write(closedLane("alpha"));
    await enqueue(state.config.stateDir, closedLane("alpha"), START);
    expect((await distillList(deps)).lines).toEqual([`DISTILL alpha ${at(20)} family=alpha kind=none (no report file)`]);
    expect((await distillLane(deps, "alpha", { drop: true })).lines).toEqual(["DISTILL_DROPPED alpha"]);
    expect((await distillList(deps)).lines).toEqual([]);
    expect((await distillLane(deps, "alpha", { drop: true })).code).toBe(1);
  });
});
