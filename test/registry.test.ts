import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

import { Registry, validKey, withStatus, type Lane } from "../src/registry.ts";
import { withState } from "./fakes.ts";

const lane = (key: string, extra: Partial<Lane> = {}): Lane => ({
  key,
  title: `Lane ${key}`,
  brief: `/state/lanes/${key}.brief.md`,
  done: "file /tmp/done.txt",
  cwd: "/repo",
  model: "anthropic/claude-fable-5",
  pane: "w:p1",
  tab: "w:t1",
  openedAt: "2026-01-01T00:00:00.000Z",
  status: "working",
  lastActivityAt: 1_700_000_000_000,
  history: [{ at: "2026-01-01T00:00:00.000Z", status: "working" }],
  ...extra,
});

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => {
  state.done();
});

describe("Registry", () => {
  test("write and read round trip, atomically (no tmp file left)", async () => {
    const registry = new Registry(state.config.stateDir);
    const original = lane("alpha", { thread: "slack:T1", claim: { at: "2026-01-02T00:00:00Z", evidence: "pr merged" } });
    await registry.write(original);
    const files = readdirSync(join(state.config.stateDir, "lanes"));
    expect(files).toEqual(["alpha.json"]);
    expect(await registry.read("alpha")).toEqual(original);
  });

  test("read of a missing lane returns null", async () => {
    const registry = new Registry(state.config.stateDir);
    expect(await registry.read("ghost")).toBeNull();
  });

  test("a lane file that holds no lane is an error by name, not a missing lane", async () => {
    const registry = new Registry(state.config.stateDir);
    await registry.write(lane("alpha"));
    for (const content of ['{"key":"al', "", "null", "{}"]) {
      writeFileSync(join(state.config.stateDir, "lanes", "alpha.json"), content);
      await expect(registry.read("alpha")).rejects.toThrow("lane alpha is unreadable");
      await expect(registry.update("alpha", (fresh) => fresh)).rejects.toThrow("lane alpha is unreadable");
    }
  });

  test("list sorts by key and skips corrupt files, which scan names", async () => {
    const registry = new Registry(state.config.stateDir);
    await registry.write(lane("zeta"));
    await registry.write(lane("alpha"));
    await registry.write(lane("mid"));
    writeFileSync(join(state.config.stateDir, "lanes", "broken.json"), "{not json");
    const keys = (await registry.list()).map((item) => item.key);
    expect(keys).toEqual(["alpha", "mid", "zeta"]);
    expect((await registry.scan()).unreadable.map(({ key }) => key)).toEqual(["broken"]);
  });

  test("list on a missing state dir is empty", async () => {
    const registry = new Registry(join(state.dir, "nowhere"));
    expect(await registry.list()).toEqual([]);
  });

  test("remove deletes the lane", async () => {
    const registry = new Registry(state.config.stateDir);
    await registry.write(lane("gone"));
    await registry.remove("gone");
    expect(await registry.read("gone")).toBeNull();
    await registry.remove("gone");
  });
});

describe("Registry.update", () => {
  const instant = { sleep: async () => {}, alive: () => true };

  test("changes the lane as it is on disk now, and leaves no lock behind", async () => {
    const registry = new Registry(state.config.stateDir);
    await registry.write(lane("alpha"));
    const written = await registry.update("alpha", (fresh) => ({ ...fresh, lastNudgeAt: 5 }));
    expect(written?.lastNudgeAt).toBe(5);
    expect((await registry.read("alpha"))?.lastNudgeAt).toBe(5);
    expect(readdirSync(join(state.config.stateDir, "lanes"))).toEqual(["alpha.json"]);
  });

  test("returns null for an unknown lane and when the change declines", async () => {
    const registry = new Registry(state.config.stateDir);
    await registry.write(lane("alpha"));
    expect(await registry.update("ghost", (fresh) => fresh)).toBeNull();
    expect(await registry.update("alpha", () => null)).toBeNull();
    expect(await registry.read("alpha")).toEqual(lane("alpha"));
  });

  test("updates from several registries at once are all kept", async () => {
    await new Registry(state.config.stateDir).write(lane("alpha", { lastActivityAt: 0 }));
    await Promise.all(
      Array.from({ length: 20 }, () =>
        new Registry(state.config.stateDir).update("alpha", (fresh) => ({
          ...fresh,
          lastActivityAt: fresh.lastActivityAt + 1,
        })),
      ),
    );
    expect((await new Registry(state.config.stateDir).read("alpha"))?.lastActivityAt).toBe(20);
  });

  test("a lock left by a dead process is taken over", async () => {
    const registry = new Registry(state.config.stateDir, { ...instant, alive: () => false });
    await registry.write(lane("alpha"));
    writeFileSync(join(state.config.stateDir, "lanes", "alpha.lock"), `${hostname()} 4242 x`);
    expect((await registry.update("alpha", (fresh) => ({ ...fresh, title: "new" })))?.title).toBe("new");
  });

  test("a lock that stays held is an error, not an unlocked write", async () => {
    const registry = new Registry(state.config.stateDir, instant);
    await registry.write(lane("alpha"));
    writeFileSync(join(state.config.stateDir, "lanes", "alpha.lock"), `${hostname()} 4242 x`);
    await expect(registry.update("alpha", (fresh) => ({ ...fresh, title: "new" }))).rejects.toThrow("locked");
    expect((await registry.read("alpha"))?.title).toBe("Lane alpha");
  });
});

describe("validKey", () => {
  test("accepts lowercase alnum with dashes", () => {
    expect(validKey("a")).toBe(true);
    expect(validKey("fix-bug-7")).toBe(true);
    expect(validKey("9lives")).toBe(true);
  });

  test("refuses uppercase, leading dash, empty and 'lead'", () => {
    expect(validKey("Alpha")).toBe(false);
    expect(validKey("-alpha")).toBe(false);
    expect(validKey("")).toBe(false);
    expect(validKey("lead")).toBe(false);
    expect(validKey("leader")).toBe(true);
  });

  test("accepts 64 chars and refuses 65", () => {
    expect(validKey("a".repeat(64))).toBe(true);
    expect(validKey("a".repeat(65))).toBe(false);
  });
});

describe("withStatus", () => {
  test("sets status and appends to history", () => {
    const before = lane("alpha");
    const after = withStatus(before, "done-claimed", "claimed by lane", "2026-01-03T00:00:00.000Z");
    expect(after.status).toBe("done-claimed");
    expect(after.history).toHaveLength(2);
    expect(after.history[1]).toEqual({
      at: "2026-01-03T00:00:00.000Z",
      status: "done-claimed",
      note: "claimed by lane",
    });
    expect(before.status).toBe("working");
    expect(before.history).toHaveLength(1);
  });

  test("omits the note key when no note is given", () => {
    const after = withStatus(lane("alpha"), "paused", undefined, "2026-01-03T00:00:00.000Z");
    expect(after.history[1]).toEqual({ at: "2026-01-03T00:00:00.000Z", status: "paused" });
  });
});
