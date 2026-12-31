// What distilling needs from a lane's report file and from the lead's lane reviews, per docs/SPEC.md "Distill".

import { join } from "node:path";

import { readJsonl } from "./journal.ts";
import { readLaneReport, type LaneReport } from "./lane-report.ts";
import type { Lane } from "./registry.ts";

export type LaneReview = {
  at: string;
  /** `claim.at` of the claim that was reviewed, or `receipt.at` of a lane closed without one. */
  basis: string;
  reviewer: string;
  items: { item: string; verdict: string; evidence?: string }[];
};

/** The lane's report on the work it was closed for: one from before a `reopen` or `tell --done` is about another job. */
export const readFinalReport = async (lane: Lane, stateDir: string): Promise<LaneReport | { problem: string }> => {
  const found = await readLaneReport(lane, stateDir);
  if ("problem" in found) return found;
  return found.writtenAt < Date.parse(lane.workSince ?? lane.openedAt)
    ? { problem: `its report ${found.path} is older than its last job` }
    : found.report;
};

export const readLaneReviews = (stateDir: string, key: string): Promise<LaneReview[]> =>
  readJsonl<LaneReview>(join(stateDir, "lanes", `${key}.reviews.jsonl`));
