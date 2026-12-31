import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const SKILL = join(resolve(import.meta.dir, ".."), "skills", "rezong-mode");
const read = (...path: string[]): Promise<string> => Bun.file(join(SKILL, ...path)).text();

/** The `| \`rezong ...\` | \`pattern\` |` rows of the Monitors section, by the command's first word. */
const patterns = async (): Promise<Record<string, string>> => {
  const section = (await read("SKILL.md")).split("## Monitors")[1]?.split("\n## ")[0] ?? "";
  const rows = [...section.matchAll(/^\| `rezong ([a-z-]+)[^`]*` \| `([^`]+)` \|/gm)];
  return Object.fromEntries(rows.map((row) => [row[1] as string, row[2] as string]));
};

test("the done protocol has the lead hold each claim against the owner's own words", async () => {
  const section = ((await read("SKILL.md")).split("## The done protocol")[1]?.split("\n## ")[0] ?? "").replace(/\s+/g, " ");
  expect(section).toContain("original message");
  expect(section).toContain("item by item");
  expect(section).toContain("Signals that hold are not enough");
  expect(section).toContain("one `--reason` per item");
  const lanes = (await read("references", "lanes.md")).replace(/\s+/g, " ");
  expect(lanes).toContain("**Request**");
  expect(lanes).toContain("item by item");
});

describe("the monitors the lead starts", () => {
  const cases: Record<string, { wakes: string[]; silent: string[] }> = {
    watch: {
      wakes: ["REPORT a | question | q", "LANE_DONE_CLAIMED a", "LANE_CLOSED a", "LANE_NOT_DONE a s", "LANE_PARTIAL_CLAIMED a", "LANE_PARTIAL_HELD a w", "LANE_CONTINUED a 1/2", "LANE_CONTINUE_WAITS a mem", "PROMPT_FAIL w:p1 e",
        "HOOK_FAIL a threadDone exit 1", "HOOK_NOTE a threadDone MARK_FAIL telegram:-1/7 e", "LANE_CHECK_FAIL a e", "LANE_UNREADABLE a e", "TORN_LINE /s/a.jsonl:2", "TICK_FAIL watch e", "WORKTREE_KEPT a /w -> e"],
      silent: ["SIGNAL OK cmd true -> exit 0", "CLOSED a {}", "INBOX_SENT w:p0 reports=2 delivery=delivered"],
    },
    freshness: { wakes: ["LOST a", "NO-REPORT a", "PROMPT_FAIL w:p1 e", "POST_FAIL a e", "NUDGED a", "STUCK a pane=w:p1 blocked=10m", "SILENT a pane=w:p1 quiet=40m nudges=2", "TORN_LINE /s/a.jsonl:2", "PAUSED_BUT_WORKING a pane=w:p1", "TICK_FAIL freshness e"], silent: [] },
    "dead-panes": { wakes: ["DEAD_PANE w:p1", "UNKNOWN_PANE w:p1", "TICK_FAIL dead-panes e"], silent: [] },
    guard: { wakes: ["HOST_GUARD ALERT load1 200>150", "HOST_GUARD CLEAR", "TICK_FAIL guard e"], silent: ["COMPUTE_BUSY", "COMPUTE_READY"] },
    inbound: {
      wakes: ["INBOUND_REPLY telegram mid=2 reply=1 from=7 | \"a\"", 'INBOUND telegram mid=2 thread=1 reply=1 | "hi"', "INBOUND_ERROR telegram: x",
        'INBOUND discord mid=2 thread=discord:1 | "hi"', 'INBOUND slack mid=1.2 thread=slack:C1/1.2 | "hi"', "INBOUND_REPLY discord mid=2 reply=1 from=7 | \"a\""],
      silent: ["INBOUND_SKIP from 1 is not owner", "INBOUND_START discord:1 after=5"],
    },
  };

  test("each has a pattern that lets through what the lead must see and nothing else", async () => {
    const found = await patterns();
    expect(Object.keys(found).sort()).toEqual(Object.keys(cases).sort());
    for (const [name, { wakes, silent }] of Object.entries(cases)) {
      const pattern = new RegExp(found[name] ?? "");
      expect(wakes.filter((line) => !pattern.test(line))).toEqual([]);
      expect(silent.filter((line) => pattern.test(line))).toEqual([]);
    }
  });

  test("the patterns keep to what numaru's monitor tool accepts", async () => {
    for (const pattern of Object.values(await patterns())) expect(pattern).not.toMatch(/[(){}+*\\|]/);
  });

  test("setup starts them inside the lead session with the same patterns", async () => {
    const section = (await read("references", "setup.md")).split("## 7.")[1] ?? "";
    expect(section).not.toContain("# pane");
    for (const pattern of Object.values(await patterns())) expect(section).toContain(`pattern="${pattern}"`);
  });
});

test("the example config posts and ends threads with one hook each, whatever the platform", async () => {
  const { hooks } = JSON.parse(await read("references", "config.example.json")) as { hooks: Record<string, string[]> };
  expect(hooks["threadReply"]).toEqual(["rezong", "reply", "--thread={thread}", "--text={text}", "--literal"]);
  expect(hooks["threadDone"]).toEqual(["rezong", "thread-done", "--thread={thread}", "--text={text}", "--literal"]);
});
