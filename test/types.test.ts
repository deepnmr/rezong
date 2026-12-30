import { expect, test } from "bun:test";

import { spawnRunner } from "../src/types.ts";

// Neither case gets as far as starting a process.
test("a program that does not exist is exit code 127, not an exception", async () => {
  const result = await spawnRunner(["/no/such/program", "x"]);
  expect(result.code).toBe(127);
  expect(result.err).toContain("/no/such/program");
});

test("a working folder that does not exist is named as the reason", async () => {
  const result = await spawnRunner(["true"], { cwd: "/no/such/folder" });
  expect(result.code).toBe(1);
  expect(result.err).toContain("/no/such/folder");
});
