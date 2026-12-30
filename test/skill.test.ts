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

describe("the monitors the lead starts", () => {
  const cases: Record<string, { wakes: string[]; silent: string[] }> = {
    watch: {
      wakes: ["REPORT a | question | q", "LANE_DONE_CLAIMED a", "LANE_CLOSED a", "LANE_NOT_DONE a s", "PROMPT_FAIL w:p1 e"],
      silent: ["SIGNAL OK cmd true -> exit 0", "CLOSED a {}"],
    },
    freshness: { wakes: ["LOST a", "NO-REPORT a", "PROMPT_FAIL w:p1 e", "POST_FAIL a e", "NUDGED a"], silent: [] },
    "dead-panes": { wakes: ["DEAD_PANE w:p1", "UNKNOWN_PANE w:p1"], silent: [] },
    guard: { wakes: ["HOST_GUARD ALERT load1 200>150", "HOST_GUARD CLEAR"], silent: ["COMPUTE_BUSY", "COMPUTE_READY"] },
    inbound: {
      wakes: ["INBOUND_REPLY telegram mid=2 reply=1 from=7 | \"a\"", 'INBOUND telegram mid=2 thread=1 reply=1 | "hi"', "INBOUND_ERROR telegram: x"],
      silent: ["INBOUND_SKIP from 1 is not owner"],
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
    const section = (await read("references", "setup.md")).split("## 6.")[1] ?? "";
    expect(section).not.toContain("# pane");
    for (const pattern of Object.values(await patterns())) expect(section).toContain(`pattern="${pattern}"`);
  });
});
