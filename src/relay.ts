// How a lane's reports reach the lead, per docs/SPEC.md "Lead inbox".

import { homedir } from "node:os";

import { flushInbox, type InboxDeps } from "./inbox.ts";
import type { ReportKind } from "./journal.ts";

/** Records a report and gives the lead all that waits, if it is free. What goes wrong there is a line, not an error. */
export const reportLane = async (
  deps: InboxDeps,
  key: string,
  kind: ReportKind,
  text: string,
): Promise<string[]> => {
  const { config, registry, journal, clock } = deps;
  const line = await journal.report(key, kind, text, clock.now());
  const lead = config.leadPane;
  if (lead === "" || (await registry.read(key))?.pane === lead) return [line];
  try {
    return [line, ...(await flushInbox(deps, key)).lines];
  } catch (error) {
    return [line, `PROMPT_FAIL ${lead} ${error instanceof Error ? error.message : String(error)}`];
  }
};

const PATH_TAIL = "[^\\s\"'`<>|()\\[\\]{},;]*";
const LOCAL_ROOTS = "home|Users|root|tmp|private|var|opt|etc|usr|srv|mnt|media|run|data|scratch|workspace|Volumes";
// A root in the middle of a web address or a relative path has a word character before it.
const LOCAL_PATH = new RegExp(
  `(?<![\\w.~/%-])(?:file://)?(?:(?:~|\\$HOME)/|/(?:${LOCAL_ROOTS})/|[A-Za-z]:\\\\)${PATH_TAIL}`,
  "g",
);
const HERDR_ID = /\bw[0-9A-Za-z]*:[pt][0-9][0-9A-Za-z]*\b/g;

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const asPath = (match: string): string => `[path]${/[.:!?]*$/.exec(match)?.[0] ?? ""}`;

/**
 * Takes this computer out of a text that goes to a messenger: the home folder and other absolute local
 * paths become `[path]`, herdr pane and tab ids (`ids`, and anything of the form `w6:p3`) `[pane]`.
 */
export const redact = (text: string, { home = homedir(), ids = [] }: { home?: string; ids?: string[] }): string => {
  let out = text;
  if (home.split("/").length > 2) out = out.replace(new RegExp(`${literal(home)}(?![\\w-])${PATH_TAIL}`, "g"), asPath);
  out = out.replace(LOCAL_PATH, asPath);
  for (const id of ids)
    if (id.length > 2 && /\D/.test(id)) out = out.replace(new RegExp(`(?<![\\w:-])${literal(id)}(?![\\w-])`, "g"), "[pane]");
  return out.replace(HERDR_ID, "[pane]");
};
