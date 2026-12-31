import { describe, expect, test } from "bun:test";

import { deliver } from "../src/delivery.ts";
import { Herdr, HerdrError } from "../src/herdr.ts";
import { fakeRunner, newWorld, type World } from "./fakes.ts";

const setup = (): { world: World; herdr: Herdr } => {
  const world = newWorld();
  return { world, herdr: new Herdr(fakeRunner(world), async () => {}) };
};

describe("panes and agents", () => {
  test("panes() maps pane fields", async () => {
    const { world, herdr } = setup();
    world.panes.push(
      { pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "working" },
      { pane_id: "w:p2", workspace_id: "w" },
    );
    const panes = await herdr.panes();
    expect(panes).toEqual([
      { paneId: "w:p1", workspaceId: "w", agent: "pi", agentStatus: "working" },
      { paneId: "w:p2", workspaceId: "w" },
    ]);
    expect(world.calls).toEqual([["herdr", "pane", "list"]]);
  });

  test("agents() lists only agent panes and maps every field", async () => {
    const { world, herdr } = setup();
    world.panes.push(
      {
        pane_id: "w:p1",
        workspace_id: "w",
        tab_id: "w:t1",
        agent: "pi",
        agent_status: "idle",
        cwd: "/repo",
        terminal_title: "lane-a",
      },
      { pane_id: "w:p2", workspace_id: "w" },
    );
    const agents = await herdr.agents();
    expect(agents).toEqual([
      {
        paneId: "w:p1",
        workspaceId: "w",
        tabId: "w:t1",
        agent: "pi",
        agentStatus: "idle",
        cwd: "/repo",
        title: "lane-a",
      },
    ]);
    expect(world.calls).toEqual([["herdr", "agent", "list"]]);
  });

  test("agentStatus() comes from agents(), undefined for non-agent panes", async () => {
    const { world, herdr } = setup();
    world.panes.push(
      { pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "blocked" },
      { pane_id: "w:p2", workspace_id: "w" },
    );
    expect(await herdr.agentStatus("w:p1")).toBe("blocked");
    expect(await herdr.agentStatus("w:p2")).toBeUndefined();
    expect(await herdr.agentStatus("w:p9")).toBeUndefined();
  });
});

describe("read", () => {
  test("returns the tail, right-trimmed, trailing blanks dropped", async () => {
    const { world, herdr } = setup();
    world.screens["w:p1"] = ["a  \nb\nc\t\n\n   \n"];
    expect(await herdr.read("w:p1", 2)).toBe("b\nc");
  });

  test("consumes multi-screen sequences in order, last screen repeats", async () => {
    const { world, herdr } = setup();
    world.screens["w:p1"] = ["first\n\n", "second one\nsecond two\n"];
    expect(await herdr.read("w:p1", 5)).toBe("first");
    expect(await herdr.read("w:p1", 1)).toBe("second two");
    expect(await herdr.read("w:p1", 5)).toBe("second one\nsecond two");
  });

  test("empty screen yields an empty string", async () => {
    const { herdr } = setup();
    expect(await herdr.read("w:p1", 3)).toBe("");
  });
});

describe("tabCreate", () => {
  test("builds the argv with env pairs and returns the ids", async () => {
    const { world, herdr } = setup();
    const created = await herdr.tabCreate({
      workspaceId: "w",
      cwd: "/repo",
      label: "lane-a",
      env: { REZONG_CONFIG: "/tmp/c.json", REZONG_STATE_DIR: "/tmp/state" },
    });
    expect(created).toEqual({ tabId: "w:t9", paneId: "w:p9" });
    expect(world.tabsCreated).toEqual([
      {
        workspace: "w",
        cwd: "/repo",
        label: "lane-a",
        env: ["REZONG_CONFIG=/tmp/c.json", "REZONG_STATE_DIR=/tmp/state"],
      },
    ]);
    expect(world.calls[0]).toEqual([
      "herdr",
      "tab",
      "create",
      "--no-focus",
      "--cwd",
      "/repo",
      "--label",
      "lane-a",
      "--workspace",
      "w",
      "--env",
      "REZONG_CONFIG=/tmp/c.json",
      "--env",
      "REZONG_STATE_DIR=/tmp/state",
    ]);
  });

  test("omits --workspace when no workspaceId is given", async () => {
    const { world, herdr } = setup();
    await herdr.tabCreate({ cwd: "/repo", label: "lane-b", env: {} });
    expect(world.calls[0]).toEqual(["herdr", "tab", "create", "--no-focus", "--cwd", "/repo", "--label", "lane-b"]);
    expect(world.tabsCreated[0]).toEqual({ cwd: "/repo", label: "lane-b", env: [] });
  });
});

describe("run and sendKeys", () => {
  test("run() types one shell-quoted line, so argument boundaries survive the pane's shell", async () => {
    const { world, herdr } = setup();
    await herdr.run("w:p1", ["nmr", "--model", "m", "hello 'quoted' world"]);
    expect(world.runs).toEqual([{ pane: "w:p1", command: "nmr --model m 'hello '\\''quoted'\\'' world'" }]);
    expect(world.calls[0]?.slice(0, 4)).toEqual(["herdr", "pane", "run", "w:p1"]);
  });

  test("sendKeys() goes through pane send-keys", async () => {
    const { world, herdr } = setup();
    await herdr.sendKeys("w:p1", "escape");
    expect(world.keys).toEqual([{ pane: "w:p1", keys: "escape" }]);
  });
});

describe("prompt and waitAgent", () => {
  test("prompt() delivers the text and returns the observed state", async () => {
    const { world, herdr } = setup();
    world.waitStates["w:p1"] = "working";
    expect(await herdr.prompt("w:p1", "do the thing", 5000)).toBe("working");
    expect(world.prompts).toEqual([{ pane: "w:p1", text: "do the thing" }]);
    expect(world.calls[0]).toEqual([
      "herdr",
      "agent",
      "prompt",
      "w:p1",
      "do the thing",
      "--wait",
      "--until",
      "idle",
      "--until",
      "working",
      "--until",
      "blocked",
      "--until",
      "done",
      "--timeout",
      "5000",
    ]);
  });

  test("prompt() returns unconfirmed on timeout", async () => {
    const { world, herdr } = setup();
    world.waitStates["w:p1"] = "timeout";
    expect(await herdr.prompt("w:p1", "hello", 1000)).toBe("unconfirmed");
  });

  for (const status of ["idle", "working", "done"]) {
    test(`prompt() types into a ${status} agent herdr does not accept prompts for`, async () => {
      const { world, herdr } = setup();
      world.panes.push({ pane_id: "w:p1", workspace_id: "w", agent: "numaru", agent_status: status });
      world.notReady.push("w:p1");
      expect(await herdr.prompt("w:p1", "/goal pause", 1000)).toBe("unconfirmed");
      expect(world.typed).toEqual([{ pane: "w:p1", text: "/goal pause" }]);
      expect(world.keys).toEqual([{ pane: "w:p1", keys: "Enter" }]);
    });
  }

  test("typed text counts as delivered only when the agent goes to work after Enter", async () => {
    for (const status of ["idle", "done"]) {
      const { world, herdr } = setup();
      const pane = { pane_id: "w:p1", workspace_id: "w", agent: "numaru", agent_status: status };
      world.panes.push(pane);
      world.notReady.push("w:p1");
      world.onKeys = () => {
        pane.agent_status = "working";
      };
      expect(await deliver(herdr, "w:p1", "go on")).toEqual({ outcome: "delivered", lines: [] });
    }
  });

  test("an agent that began to work before Enter proves nothing", async () => {
    const { world, herdr } = setup();
    const pane = { pane_id: "w:p1", workspace_id: "w", agent: "numaru", agent_status: "idle" };
    world.panes.push(pane);
    world.notReady.push("w:p1");
    world.onTyped = () => {
      pane.agent_status = "working";
    };
    expect(await herdr.prompt("w:p1", "go on", 1000)).toBe("unconfirmed");
  });

  test("a status that cannot be read after Enter is unconfirmed, not failed: the text is out", async () => {
    const world = newWorld();
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", agent: "numaru", agent_status: "idle" });
    world.notReady.push("w:p1");
    const run = fakeRunner(world);
    const herdr = new Herdr(
      async (argv, options) => (world.keys.length > 0 ? { code: 1, out: "", err: "herdr is down" } : run(argv, options)),
      async () => {},
    );
    expect(await deliver(herdr, "w:p1", "go on")).toEqual({ outcome: "unconfirmed", lines: [] });
  });

  test("prompt() never types into a pane without an agent, where a shell would run the text", async () => {
    const { world, herdr } = setup();
    world.panes.push({ pane_id: "w:p1", workspace_id: "w" });
    world.notReady.push("w:p1");
    await expect(herdr.prompt("w:p1", "hello", 1000)).rejects.toThrow("agent_not_ready");
    expect(world.typed).toEqual([]);
    expect(world.keys).toEqual([]);
  });

  test("prompt() never types into a blocked agent, where Enter would answer its question", async () => {
    const { world, herdr } = setup();
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", agent: "numaru", agent_status: "blocked" });
    world.notReady.push("w:p1");
    await expect(herdr.prompt("w:p1", "hello", 1000)).rejects.toThrow("agent_not_ready");
    expect(world.typed).toEqual([]);
    expect(world.keys).toEqual([]);
  });

  test("prompt() never types when the agent died and left its last status and a shell", async () => {
    const { world, herdr } = setup();
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", agent: "numaru", agent_status: "idle" });
    world.notReady.push("w:p1");
    world.shellInFront.push("w:p1");
    await expect(herdr.prompt("w:p1", "rm x; y > z", 1000)).rejects.toThrow("agent_not_ready");
    expect(world.typed).toEqual([]);
  });

  test("prompt() withholds Enter when a question opens after typing", async () => {
    const { world, herdr } = setup();
    const pane = { pane_id: "w:p1", workspace_id: "w", agent: "numaru", agent_status: "working" };
    world.panes.push(pane);
    world.notReady.push("w:p1");
    world.onTyped = () => {
      pane.agent_status = "blocked";
    };
    await expect(herdr.prompt("w:p1", "hello", 1000)).rejects.toThrow("not submitted");
    expect(world.keys).toEqual([]);
  });

  test("prompt() types several lines as one, so no line is submitted on its own", async () => {
    const { world, herdr } = setup();
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", agent: "numaru", agent_status: "idle" });
    world.notReady.push("w:p1");
    await herdr.prompt("w:p1", "one\r\ntwo\nthree", 1000);
    expect(world.typed).toEqual([{ pane: "w:p1", text: "one two three" }]);
  });

  test("prompt() types only into numaru", async () => {
    const { world, herdr } = setup();
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "idle" });
    world.notReady.push("w:p1");
    await expect(herdr.prompt("w:p1", "hello", 1000)).rejects.toThrow("agent_not_ready");
    expect(world.typed).toEqual([]);
  });

  test("prompt() does not type again when another error follows a text naming agent_not_ready", async () => {
    const { world, herdr } = setup();
    world.panes.push({ pane_id: "w:p1", workspace_id: "w", agent: "numaru", agent_status: "idle" });
    world.waitStates["w:p1"] = "error";
    await expect(herdr.prompt("w:p1", "fix agent_not_ready", 1000)).rejects.toThrow("pane not found");
    expect(world.typed).toEqual([]);
  });

  test("waitAgent() builds the until list and returns the state", async () => {
    const { world, herdr } = setup();
    world.waitStates["w:p1"] = "idle";
    expect(await herdr.waitAgent("w:p1", ["idle", "done"], 2000)).toBe("idle");
    expect(world.calls[0]).toEqual([
      "herdr",
      "agent",
      "wait",
      "w:p1",
      "--until",
      "idle",
      "--until",
      "done",
      "--timeout",
      "2000",
    ]);
  });

  test("waitAgent() returns unconfirmed on timeout", async () => {
    const { world, herdr } = setup();
    world.waitStates["w:p1"] = "timeout";
    expect(await herdr.waitAgent("w:p1", ["done"], 1000)).toBe("unconfirmed");
  });
});

describe("errors", () => {
  test("an unknown command throws HerdrError with argv and stderr", async () => {
    const world = newWorld();
    const runner = fakeRunner(world);
    const herdr = new Herdr(async (argv) => runner(["herdr", "bogus", ...argv.slice(1)]));
    expect.assertions(3);
    try {
      await herdr.panes();
    } catch (error) {
      expect(error).toBeInstanceOf(HerdrError);
      expect((error as Error).message).toContain("herdr pane list");
      expect((error as Error).message).toContain("fake herdr: unknown");
    }
  });

  test("unparsable stdout throws HerdrError", async () => {
    const herdr = new Herdr(async () => ({ code: 0, out: "not json", err: "boom" }));
    await expect(herdr.panes()).rejects.toBeInstanceOf(HerdrError);
  });
});

test("paneClose() closes that pane and leaves its neighbour in the tab", async () => {
  const { world, herdr } = setup();
  world.panes.push(
    { pane_id: "w:p1", workspace_id: "w", tab_id: "w:t1" },
    { pane_id: "w:p2", workspace_id: "w", tab_id: "w:t1" },
  );
  await herdr.paneClose("w:p2");
  expect(world.calls).toEqual([["herdr", "pane", "close", "w:p2"]]);
  expect(world.panes.map((pane) => pane.pane_id)).toEqual(["w:p1"]);
});

describe("tabClose", () => {
  test("closes the tab and removes its pane from the world", async () => {
    const { world, herdr } = setup();
    const created = await herdr.tabCreate({ cwd: "/repo", label: "lane-c", env: {} });
    expect(world.panes.some((pane) => pane.pane_id === created.paneId)).toBe(true);
    await herdr.tabClose(created.tabId);
    expect(world.tabsClosed).toEqual([created.tabId]);
    expect(world.panes.some((pane) => pane.pane_id === created.paneId)).toBe(false);
  });
});
