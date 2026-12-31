import { expect, test } from "bun:test";

import { inputLine } from "../src/input-line.ts";

const RULE = "─".repeat(40);

test("numaru's input between two rules, with status lines below it", () => {
  const screen = (...input: string[]): string => ["answer", RULE, ...input, RULE, "~/project (main)", "12% used"].join("\n");
  expect(inputLine(screen(""))).toBe("empty");
  expect(inputLine(screen("please wait with"))).toBe("text");
  expect(inputLine(screen("", "second line"))).toBe("text");
  expect(inputLine(screen("> quoted"))).toBe("text");
  expect(inputLine(["─── ↑ 3 more ─────", "", RULE].join("\n"))).toBe("text");
});

test("an input behind a prompt sign, bare or framed", () => {
  for (const sign of [">", "❯", "›"]) {
    expect(inputLine(`answer\n${sign}`)).toBe("empty");
    expect(inputLine(`answer\n${sign} half a sent`)).toBe("text");
  }
  expect(inputLine("╭───╮\n│ >       │\n╰───╯")).toBe("empty");
  expect(inputLine("╭───╮\n│ > hold  │\n╰───╯")).toBe("text");
});

test("a screen without a recognisable input is unknown", () => {
  for (const screen of ["", "still typing", `${RULE}\ntext`, `${RULE}\n${RULE}`, `>\n${"output\n".repeat(20)}`])
    expect(inputLine(screen)).toBe("unknown");
});
