import { describe, expect, test } from "bun:test";
import { totalmem } from "node:os";

import { realHost } from "../src/monitors.ts";
import type { ExecResult, Runner } from "../src/types.ts";

const PRESSURE = [
  "The system has 38654705664 (2359296 pages with a page size of 16384).",
  "System-wide memory free percentage: 92%",
  "",
].join("\n");
const PAGE = 16_384;
/** Free and inactive pages that make up half of this computer's memory. */
const VM_STAT = [
  `Mach Virtual Memory Statistics: (page size of ${PAGE} bytes)`,
  `Pages free:                    ${Math.round(totalmem() / PAGE / 4)}.`,
  `Pages active:                  1.`,
  `Pages inactive:                ${Math.round(totalmem() / PAGE / 4)}.`,
].join("\n");

const said = (out: string, code = 0): ExecResult => ({ code, out, err: "" });

const sampleOn = async (platform: NodeJS.Platform, answers: Record<string, ExecResult>) => {
  const calls: string[] = [];
  const run: Runner = async (argv) => {
    calls.push(argv.join(" "));
    return answers[argv[0] ?? ""] ?? said("", 127);
  };
  return { sample: await realHost(run, "/state", platform)(), calls };
};

describe("free memory on macOS", () => {
  test("is the system's own memory pressure figure, not the free and inactive pages", async () => {
    const { sample, calls } = await sampleOn("darwin", { memory_pressure: said(PRESSURE), vm_stat: said(VM_STAT) });
    expect(sample.memFreePct).toBe(92);
    expect(calls).toContain("memory_pressure -Q");
    expect(calls).not.toContain("vm_stat");
  });

  test("falls back to vm_stat when memory_pressure is missing, fails or says something else", async () => {
    for (const answer of [said("", 127), said(PRESSURE, 1), said("no figure here"), said("System-wide memory free percentage: 920%")]) {
      const { sample } = await sampleOn("darwin", { memory_pressure: answer, vm_stat: said(VM_STAT) });
      expect(sample.memFreePct).toBeCloseTo(50, 1);
    }
  });

  test("without either there is still a figure", async () => {
    const { sample } = await sampleOn("darwin", {});
    expect(sample.memFreePct).toBeGreaterThan(0);
    expect(sample.memFreePct).toBeLessThanOrEqual(100);
  });
});

test("other systems never ask the macOS programs", async () => {
  const { calls } = await sampleOn("linux", {});
  expect(calls).toEqual(["df -k /state"]);
});
