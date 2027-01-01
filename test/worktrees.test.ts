import { describe, expect, test } from "bun:test";

import type { Runner } from "../src/types.ts";
import { laneWorktrees, removeWorktree } from "../src/worktrees.ts";
import { fakeRunner, HEAD_SHA, newWorld, type FakeRemote, type FakeTree, type World } from "./fakes.ts";

const worldWith = (trees: FakeTree[], remotes: FakeRemote[] = ["origin"]): World => {
  const world = newWorld();
  world.repos.push({ remotes, trees });
  return world;
};

const look = (
  world: World,
  cwd = "/repo",
  heads: string[] = [],
  around: { defaultCwd?: string; otherKeys?: string[] } = {},
) => laneWorktrees(fakeRunner(world), { key: "alpha", cwd }, heads, around);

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
      { path: "/wt/c", branch: "feat/alpha-docs" },
      { path: "/wt/alphabet", branch: "my-alpha" },
    ]);
    expect(await look(world)).toEqual([
      { path: "/wt/alpha", main: "/repo", named: true },
      { path: "/wt/b", main: "/repo", named: true, problem: "2 changed tracked files" },
      { path: "/wt/alpha-2", main: "/repo", named: true, problem: "3 commits on no remote" },
      { path: "/wt/c", main: "/repo", named: true },
    ]);
  });

  test("a name that fits another lane better is that lane's", async () => {
    const world = worldWith([
      { path: "/repo" },
      { path: "/wt/alpha-fix", branch: "alpha-fix", unpushed: 1 },
      { path: "/wt/alpha-fix-2" },
      { path: "/wt/alpha-9", branch: "beta-9" },
      { path: "/wt/alpha-docs" },
    ]);
    const trees = await look(world, "/repo", [], { otherKeys: ["alpha-fix", "beta", "al"] });
    expect(trees.map((tree) => tree.path)).toEqual(["/wt/alpha-docs"]);
  });

  test("the repository at the default folder is looked at too, but only for the lane's name", async () => {
    const world = worldWith([{ path: "/repo", unpushed: 1 }]);
    const trees = [{ path: "/std", changes: " M a\n" }, { path: "/wt/alpha", unpushed: 2 }];
    world.repos.push({ remotes: ["origin"], trees });
    const around = { defaultCwd: "/std" };
    expect(await look(world, "/repo", [], around)).toEqual([
      { path: "/repo", main: "/repo", named: false, problem: "1 commit on no remote" },
      { path: "/wt/alpha", main: "/std", named: true, problem: "2 commits on no remote" },
    ]);
    expect((await look(world, "/nowhere", [], around)).map((tree) => tree.path)).toEqual(["/wt/alpha"]);
    expect(await look(world, "/wt/alpha", [], around)).toHaveLength(1);
  });

  test("a default folder git cannot read holds no lane back", async () => {
    const fine = fakeRunner(worldWith([{ path: "/repo" }]));
    const run: Runner = async (argv) =>
      argv.includes("/broken") ? { code: 128, out: "", err: "fatal: dubious ownership" } : fine(argv);
    expect(await laneWorktrees(run, { key: "alpha", cwd: "/repo" }, [], { defaultCwd: "/broken" })).toEqual([
      { path: "/repo", main: "/repo", named: false },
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

  describe("remotes that pushing was switched off for", () => {
    const blocked = { name: "origin", push: ["DISABLED-use-.numaru/release.py"] };
    const problemWith = async (remotes: FakeRemote[], tree: Partial<FakeTree> = {}) =>
      (await look(worldWith([{ path: "/repo", unpushed: 444, ...tree }], remotes)))[0]?.problem;

    test("only such remotes: commits have nowhere to go and are not counted", async () => {
      expect(await problemWith([blocked])).toBeUndefined();
      expect(await problemWith([blocked, { name: "old", push: ["no_push", "DISABLED"] }])).toBeUndefined();
    });

    test("one remote or push URL that can be pushed to: commits are counted", async () => {
      expect(await problemWith([blocked, "backup"])).toBe("444 commits on no remote");
      expect(await problemWith(["origin"])).toBe("444 commits on no remote");
      const addresses = ["https://x.example/a.git", "git@x.example:a.git", "host:a", "/srv/a.git", "../a.git", "~/a.git"];
      for (const url of addresses)
        expect(await problemWith([{ name: "origin", push: ["DISABLED", url] }])).toBe("444 commits on no remote");
    });

    test("a word that names a repository in the worktree or the main folder is a place to push to", async () => {
      const remotes = [{ name: "origin", push: ["mirror.git"] }];
      for (const path of ["/repo/mirror.git", "/wt/alpha/mirror.git"]) {
        const world = worldWith([{ path: "/repo" }, { path: "/wt/alpha", unpushed: 2 }], remotes);
        world.repos.push({ remotes: [], trees: [{ path }] });
        expect((await look(world))[0]?.problem).toBe("2 commits on no remote");
      }
    });

    test("a changed tracked file is a problem whatever the remotes are", async () => {
      const changes = " M a.ts\n";
      expect(await problemWith([blocked], { changes })).toBe("1 changed tracked file");
      for (const remotes of [[blocked, "backup"], ["origin"]])
        expect(await problemWith(remotes, { changes })).toBe("1 changed tracked file, 444 commits on no remote");
    });

    test("a git that cannot tell the remotes, their URLs or what is behind them does not excuse the commits", async () => {
      const counted = "444 commits on no remote";
      const answers = {
        remote: "git cannot be asked: fatal: broken",
        "get-url": counted,
        "--push": counted,
        "ls-remote": counted,
      };
      for (const [broken, problem] of Object.entries(answers)) {
        const fine = fakeRunner(worldWith([{ path: "/repo", unpushed: 444 }], [blocked]));
        const run: Runner = async (argv) =>
          argv.includes(broken) ? { code: 128, out: "", err: "fatal: broken" } : fine(argv);
        expect((await laneWorktrees(run, { key: "alpha", cwd: "/repo" }, []))[0]?.problem).toBe(problem);
      }
    });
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
