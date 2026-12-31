import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { parseReport, readLaneReport, reportPath, reportShape, type LaneReport } from "../src/lane-report.ts";
import type { Lane } from "../src/registry.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => {
  state.done();
});

const good: LaneReport = {
  lane: "alpha",
  status: "partial",
  summary: "three of five pages",
  notDone: ["footer"],
  risks: [],
  pitfalls: ["the build needs node 22"],
  externalEffects: false,
  ownerDecisions: [],
};

const lane = (done: string): Lane => ({ key: "alpha", cwd: state.dir, done }) as Lane;

const put = (path: string, content: unknown, atSeconds = 1000): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  utimesSync(path, atSeconds, atSeconds);
};

const read = (done = "cmd true"): ReturnType<typeof readLaneReport> => readLaneReport(lane(done), state.config.stateDir);

test("the shape shown to the lane is complete but for the choice of status", () => {
  const shown = JSON.parse(reportShape("alpha")) as Record<string, unknown>;
  expect(parseReport(shown)).toContain("status");
  expect(parseReport({ ...shown, status: "done" })).toMatchObject({ lane: "alpha", externalEffects: false });
});

test("a report that leaves open what matters is refused, optional lists may be missing", () => {
  const { risks: _risks, pitfalls: _pitfalls, ownerDecisions: _decisions, ...short } = good;
  expect(parseReport(short)).toEqual({ ...good, pitfalls: [] });
  expect(parseReport({ ...good, runbook: ["build", "check"] })).toMatchObject({ runbook: ["build", "check"] });
  for (const [change, said] of [
    [{ externalEffects: undefined }, "externalEffects"],
    [{ externalEffects: "no" }, "externalEffects"],
    [{ status: "ok" }, "status"],
    [{ summary: " " }, "summary"],
    [{ lane: undefined }, "lane"],
    [{ notDone: undefined }, "notDone"],
    [{ ownerDecisions: "price" }, "ownerDecisions"],
  ] as const)
    expect(parseReport({ ...good, ...change })).toContain(said);
  expect(parseReport([])).toBe("is not a JSON object");
});

test("it is found in the lane's own place and beside a file signal; the newer one counts", async () => {
  expect(await read()).toEqual({ problem: "no report file" });
  const own = reportPath(state.config.stateDir, "alpha");
  put(own, good, 1000);
  expect(await read("file out/a.txt")).toEqual({ path: own, writtenAt: 1_000_000, report: good });
  put(join(state.dir, "out", "report.json"), { ...good, summary: "newer" }, 2000);
  expect(await read("file out/a.txt")).toMatchObject({ report: { summary: "newer" } });
  expect(await read("file out/report.json")).toMatchObject({ report: { summary: "newer" } });
  expect(await read("cmd true")).toMatchObject({ report: { summary: good.summary } });
});

test("another lane's report in a shared folder, and a broken one, are named and not used", async () => {
  const path = join(state.dir, "report.json");
  put(path, { ...good, lane: "beta" });
  expect(await read("file a.txt")).toEqual({ problem: `${path} is the report of beta` });
  put(path, "{half");
  expect(await read("file a.txt")).toEqual({ problem: `${path} is not valid JSON` });
});
