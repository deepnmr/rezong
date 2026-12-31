import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Registry, type Lane } from "../src/registry.ts";
import { lastVerdict, mergeGate, readReviews, reviewReceipt, type ReviewDeps, type Verdict } from "../src/review-gate.ts";
import { fakeClock, fakeRunner, HEAD_SHA, MERGE_SHA, newWorld, withState, type FakePull, type World } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const PR = "acme/site#42";
const NEWER = "d".repeat(40);
const GREEN = { name: "test", workflowName: "ci", status: "COMPLETED", conclusion: "SUCCESS" };

let state: ReturnType<typeof withState>;
let world: World;
let deps: ReviewDeps;
beforeEach(() => {
  state = withState();
  world = newWorld();
  world.pulls[PR] = { state: "OPEN", headRefOid: HEAD_SHA, headRefName: "fix-login", isDraft: false, statusCheckRollup: [GREEN] };
  const { stateDir, defaultCwd } = state.config;
  deps = { stateDir, defaultCwd, registry: new Registry(stateDir), run: fakeRunner(world), clock: fakeClock(T0) };
});
afterEach(() => {
  state.done();
});

const pull = (): FakePull => world.pulls[PR] as FakePull;
const record = (verdict: Verdict = "CLEAR", pane?: string, sha = HEAD_SHA) =>
  reviewReceipt(deps, { pull: PR, sha, verdict }, pane);
const merges = (): string[][] => world.calls.filter((argv) => argv[0] === "gh" && argv[2] === "merge");

const lane = (key: string, extra: Partial<Lane> = {}): Lane => ({
  key,
  title: key,
  brief: "/b.md",
  done: "cmd true",
  cwd: "/repo",
  model: "m",
  pane: "w:p1",
  tab: "w:t1",
  openedAt: new Date(T0).toISOString(),
  status: "working",
  lastActivityAt: T0,
  history: [],
  ...extra,
});

describe("lastVerdict", () => {
  const read = (text: string): string => {
    const found = lastVerdict(text);
    return "verdict" in found ? found.verdict : "none";
  };

  test("the last verdict line counts, with or without a label and Markdown", () => {
    expect(read("BLOCK\nfixed since\nCLEAR\n")).toBe("CLEAR");
    expect(read("CLEAR\r\n\r\n**Verdict: BLOCK** - two findings\r\n")).toBe("BLOCK");
    expect(read("Final verdict:\n\n`CLEAR`.")).toBe("CLEAR");
    expect(read("판정: CLEAR")).toBe("CLEAR");
    expect(read("BLOCKED: tests are red")).toBe("BLOCK");
    expect(read("## Verdict: CLEAR")).toBe("CLEAR");
    expect(read("Findings:\n- a typo\n\nCLEAR")).toBe("CLEAR");
  });

  test("a CLEAR in code, a quote or a list neither counts nor replaces the verdict before it", () => {
    const examples = [
      "Expected format:\n```\nVERDICT: CLEAR\n```",
      "~~~text\nCLEAR\n```\nCLEAR\n~~~",
      "```\ntext\n    ```\nCLEAR\n```",
      "```\nnever closed\n\nCLEAR",
      "The earlier review said:\n> CLEAR",
      "> > VERDICT: CLEAR",
      "- CLEAR",
      "1. Verdict: CLEAR",
      "* The format is:\n\n  CLEAR",
      "2. Format:\n   ```\n   CLEAR\n   ```",
      "    CLEAR",
      "\tCLEAR",
    ];
    for (const example of examples) {
      expect([example, read(example)]).toEqual([example, "none"]);
      expect([example, read(`BLOCK: leaks a token\n\n${example}\n`)]).toEqual([example, "BLOCK"]);
    }
  });

  test("what follows a closed code block or a list counts again", () => {
    expect(read("```\nCLEAR\n```\nBLOCK: x")).toBe("BLOCK");
    expect(read("- see:\n  ```\n  BLOCK\n  ```\n\nCLEAR")).toBe("CLEAR");
  });

  test("a BLOCK or a condition after a CLEAR is not overlooked for standing in code, a quote or a list", () => {
    for (const after of ["- BLOCKED: tests are red", "> BLOCK", "```\nBLOCK\n```", "- CLEAR once the test is fixed", "1. Verdict: unsure"])
      expect(read(`CLEAR\n\n${after}`)).toBe("none");
  });

  test("words inside a sentence are no verdict", () => {
    for (const text of ["", "All clear to me.", "Nothing to BLOCK here", "BLOCKER: none", "clear"]) expect(read(text)).toBe("none");
  });

  test("a last verdict that is not plain never becomes a CLEAR, nor the one before it", () => {
    for (const last of ["CLEAR once the test is fixed", "CLEAR or BLOCK", "BLOCK or CLEAR", "Verdict: CLEAR|BLOCK", "Verdict: unsure", "Verdict:"])
      expect(read(`CLEAR\n${last}`)).toBe("none");
  });
});

test("a CLEAR followed by BLOCK wording is no verdict", () => {
  expect(lastVerdict("CLEAR\n\nOverall verdict: BLOCK")).toHaveProperty("problem");
  expect(lastVerdict("CLEAR\nNOT CLEAR at all")).toHaveProperty("problem");
  expect(lastVerdict("the block was moved\nCLEAR")).toHaveProperty("verdict", "CLEAR");
});

describe("review-receipt", () => {
  test("binds the verdict to the reviewed head", async () => {
    const input = { pull: "https://github.com/acme/site/pull/42", sha: HEAD_SHA.toUpperCase(), verdict: "CLEAR", by: "ana" } as const;
    expect(await reviewReceipt(deps, input, "w:p7")).toEqual({ lines: [`REVIEW_RECORDED ${PR} CLEAR ${HEAD_SHA}`], code: 0 });
    expect(await readReviews(deps.stateDir)).toEqual([
      { at: new Date(T0).toISOString(), repo: "acme/site", number: 42, sha: HEAD_SHA, verdict: "CLEAR", by: "ana", pane: "w:p7" },
    ]);
  });

  test("a head that has moved on since the review is refused with exit 5", async () => {
    pull().headRefOid = NEWER;
    const { lines, code } = await record();
    expect(code).toBe(5);
    expect(lines[0]).toBe(`RECEIPT_REFUSED ${PR} reviewed ${HEAD_SHA}, but the head is now ${NEWER}`);
    expect(await readReviews(deps.stateDir)).toEqual([]);
  });

  test("--from reads the reviewer's file; without a verdict nothing is recorded", async () => {
    const from = join(state.dir, "review.md");
    writeFileSync(from, "CLEAR\nsecond look\nBLOCK: leaks a token\n");
    expect((await reviewReceipt(deps, { pull: PR, sha: HEAD_SHA, from })).lines).toEqual([`REVIEW_RECORDED ${PR} BLOCK ${HEAD_SHA}`]);
    writeFileSync(from, "I looked at everything.\n");
    const none = await reviewReceipt(deps, { pull: PR, sha: HEAD_SHA, from });
    expect(none.code).toBe(1);
    expect(none.lines[0]).toContain("no verdict line");
    expect((await reviewReceipt(deps, { pull: PR, sha: HEAD_SHA, from: join(state.dir, "missing") })).code).toBe(1);
    expect(await readReviews(deps.stateDir)).toHaveLength(1);
  });

  test("a new review of the same commit takes the old CLEAR back, also when it comes to nothing", async () => {
    const from = join(state.dir, "review.md");
    writeFileSync(from, "the reviewer crashed\n");
    await record("CLEAR");
    expect((await mergeGate(deps, { pull: PR })).code).toBe(0);
    const failed = await reviewReceipt(deps, { pull: PR, sha: HEAD_SHA, from });
    expect(failed.code).toBe(1);
    expect(failed.lines[1]).toBe(`REVIEW_WITHDRAWN ${PR} CLEAR ${HEAD_SHA}`);
    expect(await mergeGate(deps, { pull: PR })).toEqual({
      lines: [`GATE_REFUSED ${PR} the review of ${HEAD_SHA} was begun again and has no new verdict`],
      code: 5,
    });
    // Failing again takes nothing back a second time, and a new CLEAR opens the gate again.
    expect((await reviewReceipt(deps, { pull: PR, sha: HEAD_SHA, from })).lines).toHaveLength(1);
    await record("CLEAR");
    expect((await mergeGate(deps, { pull: PR })).code).toBe(0);
  });

  test("a silent GitHub during the new review leaves no CLEAR behind either", async () => {
    await record("CLEAR");
    const { run } = deps;
    deps.run = async () => ({ code: 1, out: "", err: "HTTP 502" });
    expect((await record("CLEAR")).code).toBe(1);
    deps.run = run;
    expect((await mergeGate(deps, { pull: PR })).code).toBe(5);
  });

  test("a new review of one commit leaves the CLEAR of another pull request alone", async () => {
    world.pulls["acme/site#43"] = { ...pull() };
    await record("CLEAR");
    await reviewReceipt(deps, { pull: "acme/site#43", sha: HEAD_SHA, from: join(state.dir, "missing") });
    expect((await mergeGate(deps, { pull: PR })).code).toBe(0);
  });

  test("a bad reference, a short SHA and a silent GitHub record nothing", async () => {
    expect((await reviewReceipt(deps, { pull: "42", sha: HEAD_SHA, verdict: "CLEAR" })).code).toBe(1);
    expect((await record("CLEAR", undefined, HEAD_SHA.slice(0, 7))).code).toBe(1);
    delete world.pulls[PR];
    expect((await record()).code).toBe(1);
    expect(existsSync(join(deps.stateDir, "reviews.jsonl"))).toBe(false);
  });

  test("receipts are only ever added to", async () => {
    await record("BLOCK");
    const first = readFileSync(join(deps.stateDir, "reviews.jsonl"), "utf8");
    await record("CLEAR");
    expect(readFileSync(join(deps.stateDir, "reviews.jsonl"), "utf8")).toStartWith(first);
  });
});

describe("a lane cannot review the pull request it made", () => {
  const refusal = async (): Promise<string> => {
    const { lines, code } = await record("CLEAR", "w:p1");
    expect(code).toBe(5);
    expect(await readReviews(deps.stateDir)).toEqual([]);
    return lines[0] ?? "";
  };

  test("known by its done signals", async () => {
    await deps.registry.write(lane("alpha", { done: "cmd bun test and merged https://github.com/Acme/Site/pull/42" }));
    expect(await refusal()).toContain("lane alpha made it and cannot review it: its done signals");
  });

  test("known by the name of the branch", async () => {
    await deps.registry.write(lane("alpha"));
    pull().headRefName = "fix/alpha";
    expect(await refusal()).toContain("the branch fix/alpha carries its name");
  });

  test("known by a commit made in its folder, also an earlier one of the pull request", async () => {
    await deps.registry.write(lane("alpha"));
    pull().commits = [{ oid: "1".repeat(40) }, { oid: HEAD_SHA }];
    world.repos.push({ remotes: ["origin"], trees: [{ path: "/repo", reflog: [`${"1".repeat(40)} commit: fix: login`] }] });
    expect(await refusal()).toContain("was made in /repo");
  });

  test("another lane may, even with the branch checked out, and so may the lead", async () => {
    await deps.registry.write(lane("alpha", { done: `merged ${PR}` }));
    await deps.registry.write(lane("reviewer", { pane: "w:p2" }));
    const reflog = [
      `${HEAD_SHA} rebase (start): checkout fix-login`,
      `${HEAD_SHA} checkout: moving from main to fix-login`,
      `${"2".repeat(40)} commit: notes of its own`,
    ];
    world.repos.push({ remotes: ["origin"], trees: [{ path: "/repo", reflog }] });
    expect((await record("CLEAR", "w:p2")).code).toBe(0);
    expect((await record("CLEAR", "w:p0")).code).toBe(0);
  });

  test("names like <key>-… count as the lane's, in its branch and in the standard repository", async () => {
    await deps.registry.write(lane("alpha", { cwd: "/elsewhere" }));
    pull().headRefName = "alpha-login";
    expect(await refusal()).toContain("the branch alpha-login carries its name");
    pull().headRefName = "fix-login";
    const made = { path: "/trees/alpha-login", branch: "fix-login", reflog: [`${HEAD_SHA} commit: fix: login`] };
    world.repos.push({ remotes: ["origin"], trees: [{ path: "/repo" }, made] });
    expect(await refusal()).toContain("was made in /trees/alpha-login");
  });

  test("an open lane without one readable repository cannot record a receipt", async () => {
    await deps.registry.write(lane("alpha", { cwd: "/not-a-repo" }));
    expect(await refusal()).toContain("no repository of this lane could be read");
  });

  test("its BLOCK is kept, because a BLOCK only ever closes the gate", async () => {
    await deps.registry.write(lane("alpha", { done: `merged ${PR}` }));
    expect((await record("BLOCK", "w:p1")).code).toBe(0);
    expect(await readReviews(deps.stateDir)).toHaveLength(1);
  });

  test("but not those of a lane whose name fits better", async () => {
    await deps.registry.write(lane("alpha"));
    await deps.registry.write(lane("alpha-login", { pane: "w:p2" }));
    pull().headRefName = "alpha-login";
    const made = { path: "/trees/alpha-login", branch: "alpha-login", reflog: [`${HEAD_SHA} commit: fix: login`] };
    world.repos.push({ remotes: ["origin"], trees: [{ path: "/repo" }, made] });
    expect((await record("CLEAR", "w:p2")).code).toBe(5);
    expect((await record("CLEAR", "w:p1")).code).toBe(0);
  });

  test("a closed lane does not speak for the open one that now has its pane", async () => {
    await deps.registry.write(lane("alpha", { done: `merged ${PR}`, status: "closed" }));
    expect((await record("CLEAR", "w:p1")).code).toBe(5);
    await deps.registry.write(lane("beta"));
    world.repos.push({ remotes: ["origin"], trees: [{ path: "/repo", reflog: [`${"2".repeat(40)} commit: other work`] }] });
    expect((await record("CLEAR", "w:p1")).code).toBe(0);
  });
});

describe("merge-gate", () => {
  const gate = () => mergeGate(deps, { pull: PR });
  const why = async (): Promise<string[]> => {
    const { lines, code } = await gate();
    expect(code).toBe(5);
    return lines.map((line) => line.replace(`GATE_REFUSED ${PR} `, ""));
  };

  test("passes a head with a CLEAR and a passed check, and merges nothing", async () => {
    await record();
    pull().statusCheckRollup = [
      GREEN,
      { context: "deploy/preview", state: "SUCCESS" },
      { name: "docs", status: "COMPLETED", conclusion: "SKIPPED" },
    ];
    expect(await gate()).toEqual({
      lines: [`GATE_PASSED ${PR} ${HEAD_SHA} checks=2 reviewed=${new Date(T0).toISOString()}`],
      code: 0,
    });
    expect(merges()).toEqual([]);
  });

  test("the newest review of the head decides; one of an older head or another pull request does not count", async () => {
    expect(await why()).toEqual([`no review of the head ${HEAD_SHA}`]);
    await record("BLOCK");
    expect(await why()).toEqual([`the last review of ${HEAD_SHA} is BLOCK`]);
    await record("CLEAR");
    expect((await gate()).code).toBe(0);
    await record("BLOCK");
    expect(await why()).toEqual([`the last review of ${HEAD_SHA} is BLOCK`]);
    await record("CLEAR");
    pull().headRefOid = NEWER;
    expect(await why()).toEqual([`no review of the head ${NEWER}: the last one was of ${HEAD_SHA}`]);
    world.pulls["acme/site#43"] = { ...pull(), headRefOid: HEAD_SHA };
    expect((await mergeGate(deps, { pull: "acme/site#43" })).code).toBe(5);
  });

  test("no checks, or only skipped ones, are refused", async () => {
    await record();
    pull().statusCheckRollup = [];
    expect(await why()).toEqual(["no check passed"]);
    pull().statusCheckRollup = ["SKIPPED", "NEUTRAL"].map((conclusion) => ({ name: "a", status: "COMPLETED", conclusion }));
    expect(await why()).toEqual(["no check passed, some were skipped"]);
  });

  test("one failed, unfinished or unknown check is enough to refuse", async () => {
    await record();
    const bad: [Record<string, string>, string][] = [
      [{ name: "x", status: "COMPLETED", conclusion: "FAILURE" }, "failed checks: x"],
      [{ name: "x", status: "COMPLETED", conclusion: "CANCELLED" }, "failed checks: x"],
      [{ name: "x", status: "COMPLETED", conclusion: "BRAND_NEW" }, "failed checks: x"],
      [{ context: "x", state: "ERROR" }, "failed checks: x"],
      [{ name: "x", status: "IN_PROGRESS", conclusion: "" }, "pending checks: x"],
      [{ name: "x", status: "QUEUED", conclusion: "SUCCESS" }, "pending checks: x"],
      [{ context: "x", state: "PENDING" }, "pending checks: x"],
    ];
    for (const [check, reason] of bad) {
      pull().statusCheckRollup = [GREEN, check];
      expect(await why()).toEqual([reason]);
    }
  });

  test("a cancelled run counts no more once a newer run of the same check is there; a failed one does", async () => {
    await record();
    const old = { ...GREEN, startedAt: "2026-01-01T00:00:00Z" };
    const newer = { ...GREEN, startedAt: "2026-01-01T00:05:00Z" };
    pull().statusCheckRollup = [{ ...old, conclusion: "CANCELLED" }, newer];
    expect((await gate()).code).toBe(0);
    pull().statusCheckRollup = [{ ...old, conclusion: "CANCELLED" }, { ...newer, workflowName: "other" }];
    expect((await gate()).code).toBe(5);
    pull().statusCheckRollup = [{ ...old, conclusion: "FAILURE" }, newer];
    expect((await gate()).code).toBe(5);
  });

  describe("workflow runs that are not among the checks", () => {
    const ran = (status: string, conclusion: string | null, extra = {}) => ({
      workflow_id: 1, name: "tests", run_number: 7, status, conclusion, ...extra,
    });
    const runs = (...list: ReturnType<typeof ran>[]): void => {
      world.workflowRuns[`acme/site@${HEAD_SHA}`] = list;
    };

    test("one that waits for approval, could not start or is not finished is refused, though another check is green", async () => {
      await record();
      for (const [run, reason] of [
        [ran("completed", "action_required"), "workflows waiting for approval: tests"],
        [ran("completed", "startup_failure"), "workflows that could not start: tests"],
        [ran("waiting", null), "unfinished workflows: tests (waiting)"],
        [ran("queued", null), "unfinished workflows: tests (queued)"],
      ] as const) {
        runs(run, ran("completed", "success", { workflow_id: 2, name: "lint" }));
        expect(await why()).toEqual([reason]);
      }
    });

    test("one that ran is judged by its checks", async () => {
      await record();
      runs(ran("completed", "success"), ran("completed", "failure", { workflow_id: 2 }), ran("completed", "skipped", { workflow_id: 3 }));
      expect((await gate()).code).toBe(0);
    });

    test("only a later run of the same workflow that succeeded takes its place", async () => {
      await record();
      const bad = ran("completed", "startup_failure");
      runs(bad, ran("completed", "success", { run_number: 8 }));
      expect((await gate()).code).toBe(0);
      for (const other of [{ run_number: 6 }, { run_number: 8, workflow_id: 2 }, { run_number: 8, conclusion: "skipped" }]) {
        runs(bad, ran("completed", "success", other));
        expect((await gate()).code).toBe(5);
      }
    });

    test("a list that cannot be read is no pass", async () => {
      await record();
      const { run } = deps;
      deps.run = async (argv, options) => (argv[1] === "api" ? { code: 1, out: "", err: "HTTP 403" } : run(argv, options));
      expect(await gate()).toEqual({ lines: [`GATE_UNKNOWN ${PR} gh api actions/runs ${PR}: HTTP 403`], code: 1 });
    });
  });

  test("a draft and a closed pull request are refused", async () => {
    await record();
    pull().isDraft = true;
    pull().state = "CLOSED";
    expect(await why()).toEqual(["state CLOSED", "still a draft"]);
  });

  test("receipts that cannot be read and a silent GitHub are no pass", async () => {
    await record();
    appendFileSync(join(deps.stateDir, "reviews.jsonl"), '{"verdict":"BLO\n');
    const unreadable = await gate();
    expect(unreadable.code).toBe(1);
    expect(unreadable.lines[0]).toContain("reviews.jsonl:2");
    delete world.pulls[PR];
    expect((await gate()).code).toBe(1);
  });
});

describe("merge-gate --merge", () => {
  const merge = () => mergeGate(deps, { pull: PR, method: "squash" });

  test("merges the checked commit and reads the result back", async () => {
    await record();
    const { lines, code } = await merge();
    expect(code).toBe(0);
    expect(lines[1]).toBe(`MERGED ${PR} ${MERGE_SHA} head=${HEAD_SHA}`);
    expect(merges()).toEqual([["gh", "pr", "merge", "42", "--repo", "acme/site", "--squash", "--match-head-commit", HEAD_SHA]]);
  });

  test("without a given method it takes one the repository allows, a merge commit first", async () => {
    for (const [allowed, flag] of [
      [["rebase", "squash", "merge"], "--merge"],
      [["rebase", "squash"], "--squash"],
      [["rebase"], "--rebase"],
    ] as const) {
      world.mergeMethods = [...allowed];
      pull().state = "OPEN";
      await record();
      expect((await mergeGate(deps, { pull: PR, method: "allowed" })).code).toBe(0);
      expect(merges().at(-1)).toContain(flag);
    }
  });

  test("nothing is merged when no way is allowed or GitHub does not say which", async () => {
    await record();
    world.mergeMethods = [];
    const none = await mergeGate(deps, { pull: PR, method: "allowed" });
    expect([none.code, none.lines[1]]).toEqual([5, `MERGE_REFUSED ${PR} acme/site allows no way of merging`]);
    const { run } = deps;
    deps.run = async (argv, options) => (argv[1] === "repo" ? { code: 1, out: "", err: "HTTP 502" } : run(argv, options));
    expect((await mergeGate(deps, { pull: PR, method: "allowed" })).code).toBe(1);
    expect(merges()).toEqual([]);
  });

  test("never merges what the gate refuses", async () => {
    expect((await merge()).code).toBe(5);
    expect(merges()).toEqual([]);
  });

  test("a commit pushed between check and merge makes GitHub refuse", async () => {
    await record();
    const { run } = deps;
    deps.run = (argv, options) => {
      if (argv[2] === "merge") pull().headRefOid = NEWER;
      return run(argv, options);
    };
    const { lines, code } = await merge();
    expect(code).toBe(5);
    expect(lines[1]).toStartWith(`MERGE_REFUSED ${PR} GraphQL: Head branch was modified`);
    expect(pull().state).toBe("OPEN");
  });

  test("a merge that gh gave no clear answer on is looked up, not repeated", async () => {
    await record();
    const { run } = deps;
    let lands = false;
    let asked = 0;
    deps.run = async (argv, options) => {
      if (argv[2] !== "merge") return run(argv, options);
      asked++;
      if (lands) await run(argv, options);
      return { code: 124, out: "", err: "timed out after 120 s" };
    };
    const open = await merge();
    expect(open.code).toBe(3);
    expect(open.lines[1]).toBe(`MERGE_UNVERIFIED ${PR} state OPEN: timed out after 120 s`);
    lands = true;
    expect((await merge()).code).toBe(0);
    expect(asked).toBe(2);
  });

  test("accepted but still open, as in a merge queue, is not called merged", async () => {
    await record();
    const { run } = deps;
    deps.run = async (argv, options) => (argv[2] === "merge" ? { code: 0, out: "", err: "" } : run(argv, options));
    const { lines, code } = await merge();
    expect(code).toBe(3);
    expect(lines[1]).toBe(`MERGE_UNVERIFIED ${PR} state OPEN`);
  });
});

