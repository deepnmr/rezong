import { expect, test } from "bun:test";

import { parseCommand } from "../src/args.ts";

const parse = (...args: string[]) =>
  parseCommand({
    args,
    options: { to: { type: "string" }, text: { type: "string", multiple: true }, literal: { type: "boolean" } },
    allowPositionals: true,
  });

test("a value may start with a dash, joined or separate, also with two", () => {
  expect(parse("x", "--to", "-1001", "--text", "- one\n- two", "--text=-b").values).toEqual({
    to: "-1001",
    text: ["- one\n- two", "-b"],
  });
  expect(parse("--text", "--- rule").values.text).toEqual(["--- rule"]);
});

test("another option of the command is never taken as a value", () => {
  for (const next of ["--text", "--text=hi", "--literal"]) expect(() => parse("--to", next)).toThrow("--to");
});

test("a flag takes no value, and a bare -- ends the options", () => {
  const { values, positionals } = parse("--literal", "a", "--", "--to", "-1");
  expect(values).toEqual({ literal: true });
  expect(positionals).toEqual(["a", "--to", "-1"]);
});
