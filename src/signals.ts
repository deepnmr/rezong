import type { Runner } from "./types.ts";

export type Signal = {
  kind: "merged" | "closed" | "published" | "file" | "cmd";
  raw: string;
  repo?: string;
  number?: number;
  pkg?: string;
  version?: string;
  path?: string;
  command?: string;
};

const REF = /^([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#(\d+)$/;

/** Parse a done text (signals joined by " and ") into signals or syntax errors. */
export const parseDone = (text: string): { signals: Signal[] } | { errors: string[] } => {
  const segments = text
    .split(" and ")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return { errors: ["empty done text"] };

  const signals: Signal[] = [];
  const errors: string[] = [];
  for (const raw of segments) {
    const space = raw.indexOf(" ");
    const head = space < 0 ? raw : raw.slice(0, space);
    const rest = space < 0 ? "" : raw.slice(space + 1).trim();
    if (head === "merged" || head === "closed") {
      const match = REF.exec(rest);
      if (!match) {
        errors.push(`malformed repo ref in "${raw}" (expected <owner>/<repo>#<n>)`);
        continue;
      }
      signals.push({ kind: head, raw, repo: match[1] as string, number: Number(match[2]) });
    } else if (head === "published") {
      const parts = rest.split("@");
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        errors.push(`malformed published signal "${raw}" (expected <name>@<version>)`);
        continue;
      }
      signals.push({ kind: "published", raw, pkg: parts[0], version: parts[1] });
    } else if (head === "file") {
      if (!rest.startsWith("/")) {
        errors.push(`file path must be absolute in "${raw}"`);
        continue;
      }
      signals.push({ kind: "file", raw, path: rest });
    } else if (head === "cmd") {
      if (!rest) {
        errors.push(`empty command in "${raw}"`);
        continue;
      }
      signals.push({ kind: "cmd", raw, command: rest });
    } else {
      errors.push(`unknown signal "${raw}" (expected merged|closed|published|file|cmd)`);
    }
  }
  return errors.length > 0 ? { errors } : { signals };
};

export const realExists = (path: string): Promise<boolean> => Bun.file(path).exists();

/** Verify every signal live, in order, never caching. */
export const verify = async (
  signals: readonly Signal[],
  run: Runner,
  exists: (path: string) => Promise<boolean>,
): Promise<{ signal: string; ok: boolean; detail: string }[]> => {
  const results: { signal: string; ok: boolean; detail: string }[] = [];
  for (const signal of signals) {
    results.push({ signal: signal.raw, ...(await check(signal, run, exists)) });
  }
  return results;
};

const check = async (
  signal: Signal,
  run: Runner,
  exists: (path: string) => Promise<boolean>,
): Promise<{ ok: boolean; detail: string }> => {
  if (signal.kind === "merged" || signal.kind === "closed") {
    const issue = signal.kind === "closed";
    const result = await run([
      "gh",
      issue ? "issue" : "pr",
      "view",
      String(signal.number),
      "--repo",
      signal.repo ?? "",
      "--json",
      issue ? "state" : "state,mergedAt",
    ]);
    if (result.code !== 0) return { ok: false, detail: result.err.trim() || `exit ${result.code}` };
    let state = "";
    try {
      state = String((JSON.parse(result.out) as { state?: string }).state ?? "");
    } catch {
      return { ok: false, detail: "unparseable gh output" };
    }
    const want = issue ? "CLOSED" : "MERGED";
    return state === want ? { ok: true, detail: state } : { ok: false, detail: `state ${state}` };
  }
  if (signal.kind === "published") {
    const result = await run(["npm", "view", `${signal.pkg}@${signal.version}`, "version"]);
    if (result.code !== 0) return { ok: false, detail: result.err.trim() || `exit ${result.code}` };
    const printed = result.out.trim();
    return printed === signal.version
      ? { ok: true, detail: printed }
      : { ok: false, detail: `version ${printed}` };
  }
  if (signal.kind === "file") {
    const present = await exists(signal.path ?? "");
    return present ? { ok: true, detail: "present" } : { ok: false, detail: "missing" };
  }
  const result = await run(["sh", "-c", signal.command ?? ""]);
  return result.code === 0 ? { ok: true, detail: "exit 0" } : { ok: false, detail: `exit ${result.code}` };
};
