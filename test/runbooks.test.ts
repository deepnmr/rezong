import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { RezongConfig } from "../src/config.ts";
import { distillLane, enqueue, pending } from "../src/distill.ts";
import { Journal } from "../src/journal.ts";
import { Registry, type Lane } from "../src/registry.ts";
import { approveRunbook, listRunbooks, runbooksFor, type ApproveInput, type RunbookDeps } from "../src/runbooks.ts";
import { sessionDirFor } from "../src/sessions.ts";
import { fakeClock, withState } from "./fakes.ts";

const START = Date.parse("2026-12-30T10:00:00.000Z");
const DAY = 86_400_000;
const at = (minute: number): string => new Date(START + minute * 60_000).toISOString();
const SESSION = "01a2c4f2-8d31-76bf-a981-49b7795614d4";
const SPOKEN = "First I bump the version, then I push the tag.";
const TEXT = "# Release\n\n1. Bump the version.\n2. `bun test`, then push the tag.\n";

let state: ReturnType<typeof withState>;
let config: RezongConfig;
let clock: ReturnType<typeof fakeClock>;
let deps: RunbookDeps;
let file: string;

beforeEach(async () => {
  state = withState();
  config = { ...state.config, leadPane: "w:p0" };
  clock = fakeClock(START);
  deps = { config, registry: new Registry(config.stateDir), clock };
  file = join(state.dir, "release.md");
  writeFileSync(file, TEXT);
  await addProvenLane("release-1");
});
afterEach(() => state.done());

const reviewsPath = (key: string): string => join(config.stateDir, "lanes", `${key}.reviews.jsonl`);

const addProvenLane = async (key: string, extra: Partial<Lane> = {}): Promise<Lane> => {
  const cwd = join(state.dir, "work", key);
  mkdirSync(cwd, { recursive: true });
  const report = { lane: key, status: "done", summary: "s", notDone: [], externalEffects: false };
  writeFileSync(join(cwd, "report.json"), JSON.stringify(report));
  const lane: Lane = {
    key, title: key, brief: "/b", done: "file result.txt", cwd, model: "m", pane: `pane-${key}`, tab: "t", session: SESSION,
    openedAt: at(0), status: "closed", claim: { at: at(10), evidence: "e" }, lastActivityAt: START,
    history: [{ at: at(0), status: "working" }, { at: at(20), status: "closed" }],
    ...extra,
  };
  await deps.registry.write(lane);
  mkdirSync(dirname(reviewsPath(key)), { recursive: true });
  const review = { at: at(15), basis: at(10), reviewer: "lead", items: [{ item: "i", verdict: "PASS", evidence: "e" }] };
  appendFileSync(reviewsPath(key), `${JSON.stringify(review)}\n`);
  const sessions = sessionDirFor(config.sessionsDir, cwd);
  mkdirSync(sessions, { recursive: true });
  const content = [{ type: "text", text: `${SPOKEN}\nDone.` }, { type: "toolCall", name: "bash", arguments: { command: "bun test" } }];
  const entry = { type: "message", timestamp: at(1), message: { role: "assistant", content } };
  writeFileSync(join(sessions, `2026-12-30T10-00-00-000Z_${SESSION}.jsonl`), JSON.stringify(entry));
  return lane;
};

const approve = (extra: Partial<ApproveInput> = {}) => approveRunbook(deps, { file, from: ["release-1"], by: "Rezong", ...extra });

const refused = async (reason: string, extra: Partial<ApproveInput> = {}): Promise<void> => {
  const { lines, code } = await approve(extra);
  expect(lines.join("\n")).toContain(reason);
  expect(lines.every((line) => line.startsWith("RUNBOOK_REFUSED "))).toBe(true);
  expect(code).toBe(1);
  expect(existsSync(join(config.stateDir, "runbooks.jsonl"))).toBe(false);
};

describe("approve", () => {
  test("keeps the lead's text as it is, with its checksum, its lanes and its end in the ledger", async () => {
    await enqueue(config.stateDir, (await deps.registry.read("release-1")) as Lane, START);
    const path = join(config.stateDir, "runbooks", "release.md");
    expect(await approve()).toEqual({
      lines: [`RUNBOOK_APPROVED release family=release expires=2027-02-28T10:00:00.000Z ${path}`],
      code: 0,
    });
    expect(readFileSync(path, "utf8")).toBe(TEXT);
    expect(JSON.parse(readFileSync(join(config.stateDir, "runbooks.jsonl"), "utf8"))).toEqual({
      at: at(0), name: "release", family: "release", path, by: "Rezong", expiresAt: "2027-02-28T10:00:00.000Z",
      sha256: new Bun.CryptoHasher("sha256").update(TEXT).digest("hex"),
      from: [{ key: "release-1", closedAt: at(20) }],
    });
    expect(await pending(config.stateDir)).toEqual([]);
  });

  test("60 lines pass, 61 do not, nor an empty file or none", async () => {
    writeFileSync(file, "x\n".repeat(61));
    await refused("61 lines, at most 60");
    writeFileSync(file, " \n");
    await refused("the file is empty");
    await refused("file not found", { file: "/no/such.md" });
    writeFileSync(file, "x\n".repeat(60));
    expect((await approve()).code).toBe(0);
  });

  test("the candidate itself, or a line left from its excerpt, is refused", async () => {
    const written = await distillLane({ ...deps, journal: new Journal(config.stateDir) }, "release-1", { write: true });
    await refused("copied from the candidate", { file: written.lines[0]?.split(" ").at(-1) ?? "" });
    for (const left of [`- ${SPOKEN}`, SPOKEN.toUpperCase(), "$ bun test"]) {
      writeFileSync(file, `# Release\n${left}\n`);
      await refused("copied from the candidate instead of rewritten: line 2");
    }
    writeFileSync(file, "# Release\nDone.\n");
    expect((await approve()).code).toBe(0);
  });

  test("the excerpt of a written candidate still counts when the session is gone", async () => {
    await distillLane({ ...deps, journal: new Journal(config.stateDir) }, "release-1", { write: true });
    rmSync(config.sessionsDir, { recursive: true });
    writeFileSync(file, `${SPOKEN}\n`);
    await refused("line 1");
  });

  test("a text that would not pass the line filter is refused", async () => {
    writeFileSync(file, "# Release\npassword is hunter22\nask ana@example.com\n");
    await refused("not fit to be passed on: line 2 (secret), line 3 (email)");
  });

  test("every lane it rests on is judged anew", async () => {
    await addProvenLane("release-2");
    const warned = { at: at(30), basis: at(10), reviewer: "lead", items: [{ item: "i", verdict: "WARN" }] };
    appendFileSync(reviewsPath("release-2"), `${JSON.stringify(warned)}\n`);
    await refused("lane release-2 proves no procedure: the review of lead", { from: ["release-1", "release-2"] });
    await refused("unknown lane release-9", { from: ["release-1", "release-9"] });
    await addProvenLane("blog-1");
    await refused("different families: release, blog", { from: ["release-1", "blog-1"] });
  });

  test("a lane does not approve: not by its name, not from its pane, not from the pane of another open lane", async () => {
    await refused("a lane cannot approve", { by: "release-1" });
    await refused("a lane cannot approve", { callerPane: "pane-release-1" });
    await addProvenLane("other", { status: "working", pane: "w:p7" });
    await refused("a lane cannot approve", { callerPane: "w:p7" });
    expect((await approve({ callerPane: "w:p0" })).code).toBe(0);
  });

  test("it lasts 60 days, or up to 180 when asked", async () => {
    for (const days of [0, 181, 1.5, Number.NaN]) await refused("--days must be 1 to 180", { days });
    expect((await approve({ days: 180 })).lines[0]).toContain(`expires=${new Date(START + 180 * DAY).toISOString()}`);
  });

  test("a name is one file: another family cannot take it, the same one replaces it", async () => {
    await addProvenLane("blog-1");
    await refused('invalid name "../x"', { name: "../x" });
    await approve({ name: "shared" });
    const other = await approve({ name: "shared", from: ["blog-1"] });
    expect(other.lines).toEqual(["RUNBOOK_REFUSED the name shared belongs to the family release"]);
    writeFileSync(file, "# Release, again\n");
    expect((await approve({ name: "shared" })).code).toBe(0);
    expect(await listRunbooks(deps)).toHaveLength(1);
    expect(await runbooksFor(config, "release-7", START)).toHaveLength(1);
  });

  test("runbooksDir names another folder", async () => {
    config.runbooksDir = join(state.dir, "books");
    await approve();
    expect(readFileSync(join(state.dir, "books", "release.md"), "utf8")).toBe(TEXT);
  });
});

describe("what a new lane is shown", () => {
  test("at most two of its family, the newest first", async () => {
    await addProvenLane("blog-1");
    await approve({ name: "blog", from: ["blog-1"] });
    for (const name of ["one", "two", "three"]) await approve({ name });
    const dir = join(config.stateDir, "runbooks");
    expect(await runbooksFor(config, "release-2026-12-31", START)).toEqual([join(dir, "three.md"), join(dir, "two.md")]);
    expect(await runbooksFor(config, "releases-1", START)).toEqual([]);
  });

  test("not one that ran out, was changed since, or is gone; the list says why", async () => {
    for (const name of ["old", "edited", "gone", "good"]) await approve({ name, days: name === "old" ? 1 : 60 });
    const dir = join(config.stateDir, "runbooks");
    appendFileSync(join(dir, "edited.md"), "one more step\n");
    rmSync(join(dir, "gone.md"));
    clock.advance(DAY);
    expect(await runbooksFor(config, "release-3", clock.now())).toEqual([join(dir, "good.md")]);
    const lines = await listRunbooks(deps, "release-3");
    expect(lines[0]).toBe("FAMILY release-3 -> release");
    expect(lines.slice(1).map((line) => /^RUNBOOK (\S+) .*state=(\w+)/.exec(line)?.slice(1).join(" "))).toEqual([
      "old expired", "edited changed", "gone missing", "good ok",
    ]);
    expect(await listRunbooks(deps, "blog-3")).toEqual(["FAMILY blog-3 -> blog"]);
  });
});
