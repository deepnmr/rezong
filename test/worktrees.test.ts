import { describe, expect, test } from "bun:test";

import type { Runner } from "../src/types.ts";
import { laneWorktrees, removeWorktree } from "../src/worktrees.ts";
import { fakeRunner, HEAD_SHA, newWorld, type FakeTree, type World } from "./fakes.ts";

const worldWith = (trees: FakeTree[], remotes = ["origin"]): World => {
  const world = newWorld();
  world.repos.push({ remotes, trees });
  return world;
};

const look = (world: World, cwd = "/repo", heads: string[] = []) =>
  laneWorktrees(fakeRunner(world), { key: "alpha", cwd }, heads);

describe("laneWorktrees", () => {
  test("no repository, no folder, or no git: nothing to look at", async () => {
    expect(await look(newWorld())).toEqual([]);
    const answers = [
      { code: 128, out: "", err: "fatal: cannot change to '/gone': No such file or directory" },
      { code: 127, out: "", err: "cannot run git" },
    ];
    for (const answer of answers) {
      const run: Runner = async () => answer;
      expect(await laneWorktrees(run, { key: "alpha", cwd: "/gone" }, [])).toEqual([]);
    }
  });

  test("a git that cannot answer is a problem, not a clean folder", async () => {
    const run: Runner = async () => ({ code: 128, out: "", err: "fatal: detected dubious ownership" });
    const [tree] = await laneWorktrees(run, { key: "alpha", cwd: "/repo" }, []);
    expect(tree?.problem).toContain("dubious ownership");
  });

  test("the worktrees named after the lane, by folder or branch, stand for its work", async () => {
    const world = worldWith([
      { path: "/repo", branch: "main", changes: " M owner.ts\n" },
      { path: "/wt/alpha", branch: "x" },
      { path: "/wt/b", branch: "fix/alpha", changes: " M a.ts\n M b.ts\n" },
      { path: "/wt/alpha-2", branch: "alpha-2", unpushed: 3 },
    ]);
    expect(await look(world)).toEqual([
      { path: "/wt/alpha", main: "/repo", named: true },
      { path: "/wt/b", main: "/repo", named: true, problem: "2 changed tracked files" },
    ]);
  });

  test("without one, it is the lane's own folder, which is never named", async () => {
    const world = worldWith([{ path: "/repo", branch: "alpha", changes: " M a.ts\n", unpushed: 1 }]);
    expect(await look(world, "/repo/src")).toEqual([
      { path: "/repo", main: "/repo", named: false, problem: "1 changed tracked file, 1 commit on no remote" },
    ]);
  });

  test("a repository without remotes has nowhere to push", async () => {
    expect((await look(worldWith([{ path: "/repo", unpushed: 9 }], [])))[0]?.problem).toBeUndefined();
  });

  test("the head of a merged pull request counts as pushed, even with its branch deleted", async () => {
    const world = worldWith([{ path: "/repo", unpushed: 2, head: HEAD_SHA }]);
    expect((await look(world))[0]?.problem).toBe("2 commits on no remote");
    expect((await look(world, "/repo", [HEAD_SHA]))[0]?.problem).toBeUndefined();
    expect((await look(world, "/repo", ["d".repeat(40)]))[0]?.problem).toBe("2 commits on no remote");
  });
});

test("removeWorktree never forces, and says why git refused", async () => {
  const world = worldWith([{ path: "/repo" }, { path: "/wt/alpha" }, { path: "/wt/dirty", changes: "?? x\n" }]);
  const run = fakeRunner(world);
  expect(await removeWorktree(run, { path: "/wt/alpha", main: "/repo", named: true })).toBeUndefined();
  expect(world.treesRemoved).toEqual(["/wt/alpha"]);
  expect(await removeWorktree(run, { path: "/wt/dirty", main: "/repo", named: true })).toContain("modified or untracked");
  expect(world.calls.flat()).not.toContain("--force");
});
