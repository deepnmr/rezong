import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");

let dir: string;
let env: Record<string, string>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rezong-cli-"));
  const configFile = join(dir, "config.json");
  writeFileSync(
    configFile,
    JSON.stringify({
      stateDir: join(dir, "state"),
      sessionsDir: join(dir, "sessions"),
      defaultCwd: dir,
    }),
  );
  env = { PATH: process.env["PATH"] ?? "", HOME: dir, REZONG_CONFIG: configFile };
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const run = async (...args: string[]): Promise<{ out: string; err: string; code: number }> => {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
};

/** Puts a lane on record as another command would have left it. */
const register = (key: string, extra: Record<string, unknown> = {}): string => {
  const file = join(dir, "state", "lanes", `${key}.json`);
  mkdirSync(join(dir, "state", "lanes"), { recursive: true });
  writeFileSync(file, JSON.stringify({ key, pane: "w:p1", status: "working", lastActivityAt: 0, history: [], ...extra }));
  return file;
};

test("catalog lists the commands one per line", async () => {
  const { out, code } = await run("catalog");
  expect(code).toBe(0);
  const names = out.trim().split("\n");
  for (const name of ["launch", "close", "watch", "sync", "boot", "send"]) expect(names).toContain(name);
});

test("catalog launch prints its usage block", async () => {
  const { out, code } = await run("catalog", "launch");
  expect(code).toBe(0);
  expect(out).toContain("launch <key>");
  expect(out).toContain("--brief");
});

test("the SKILL.md command table lists exactly the catalog", async () => {
  const { out } = await run("catalog");
  const skill = await Bun.file(join(ROOT, "skills", "rezong-mode", "SKILL.md")).text();
  const table = [...skill.matchAll(/^\| `([a-z-]+)` \|/gm)].map((row) => row[1]);
  expect(table).toEqual(out.trim().split("\n"));
});

test("report, checkpoint and checkpoints round-trip on the state dir", async () => {
  register("k1");
  const report = await run("report", "k1", "--kind", "milestone", "--text", "halfway there");
  expect(report.code).toBe(0);
  expect(report.out.trim()).toBe("[REPORT] k1 | milestone | halfway there");

  expect((await run("report", "k1", "--kind", "partial", "--text", "3 of 5")).out.trim()).toBe("[REPORT] k1 | partial | 3 of 5");

  const first = await run("checkpoint", "k1", "--step", "s1", "--result", "ok", "--evidence", "e1");
  expect(first.code).toBe(0);
  expect(first.out).toContain("CHECKPOINT k1 s1 recorded");

  const again = await run("checkpoint", "k1", "--step", "s1", "--result", "ok", "--evidence", "e1");
  expect(again.code).toBe(0);
  expect(again.out).toContain("CHECKPOINT k1 s1 already");

  const conflict = await run("checkpoint", "k1", "--step", "s1", "--result", "different", "--evidence", "e1");
  expect(conflict.code).not.toBe(0);
  expect(conflict.err).toContain("ERROR");

  const list = await run("checkpoints", "k1");
  expect(list.code).toBe(0);
  const lines = list.out.trim().split("\n");
  expect(lines.length).toBe(1);
  const parsed = JSON.parse(lines[0] as string) as { step: string; result: string; evidence: string[] };
  expect(parsed.step).toBe("s1");
  expect(parsed.result).toBe("ok");
  expect(parsed.evidence).toEqual(["e1"]);
});

test("checkpoint refuses a second value behind --remote-effect instead of dropping it", async () => {
  register("k1");
  const extra = await run("checkpoint", "k1", "--step", "s", "--result", "ok", "--remote-effect", "push a", "mail b");
  expect(extra.code).toBe(1);
  expect(extra.err).toContain('unexpected "mail b"');
  const blank = await run("checkpoint", "k1", "--step", "s", "--result", "ok", "--remote-effect", " ");
  expect(blank.err).toContain("--remote-effect is blank");
  expect((await run("checkpoints", "k1")).out).toBe("");
});

test("a torn line is told of on stderr where the output is data", async () => {
  register("k1");
  writeFileSync(join(dir, "state", "lanes", "k1.checkpoints.jsonl"), '{"step":"s1"}\n{"step":');
  const list = await run("checkpoints", "k1");
  expect(list.out).toBe('{"step":"s1"}\n');
  expect(list.err).toMatch(/^TORN_LINE \S+k1\.checkpoints\.jsonl:2\n$/);
});

test("claim-done keeps every --evidence and refuses a blank one", async () => {
  const file = register("k1");
  for (const blank of [["--evidence", "  "], ["--evidence", "sha abc", "--evidence", ""]]) {
    const refused = await run("claim-done", "k1", ...blank);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("ERROR claim-done: --evidence is blank");
  }
  expect(JSON.parse(readFileSync(file, "utf8")).status).toBe("working");

  expect((await run("claim-done", "k1", "--evidence", "sha abc", "--evidence", "PR 12")).code).toBe(0);
  expect(JSON.parse(readFileSync(file, "utf8")).claim.evidence).toBe("sha abc; PR 12");
});

test("claim-done --partial needs progress and what is left; its options need --partial", async () => {
  const file = register("k1");
  for (const [args, said] of [
    [["--partial", "--remaining", "footer"], "--progress is required"],
    [["--partial", "--progress", "3/5"], "--remaining is required"],
    [["--partial", "--progress", "3/5", "--remaining", " "], "--remaining is blank"],
    [["--partial", "--progress", "5/5", "--remaining", "footer"], "leaves nothing open"],
    [["--progress", "3/5", "--evidence", "e"], "belong to --partial"],
  ] as const) {
    const refused = await run("claim-done", "k1", ...args);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(said);
  }
  const claimed = await run(
    "claim-done", "k1", "--partial", "--progress", "3/5", "--remaining", "footer", "--remaining", "index", "--evidence", "sha abc",
  );
  expect(claimed.code).toBe(0);
  expect(claimed.out).toStartWith("PARTIAL_CLAIMED k1 ");
  const lane = JSON.parse(readFileSync(file, "utf8"));
  expect(lane.status).toBe("partial-claimed");
  expect(lane.partial).toMatchObject({ progress: { done: 3, total: 5 }, remaining: ["footer", "index"], evidence: "sha abc" });
});

test("report and checkpoint refuse an unknown key and write nothing", async () => {
  const report = await run("report", "typo", "--kind", "milestone", "--text", "hi");
  expect(report.code).toBe(1);
  expect(report.err).toContain("ERROR REPORT_REFUSED typo unknown lane");
  const checkpoint = await run("checkpoint", "typo", "--step", "s", "--result", "ok");
  expect(checkpoint.code).toBe(1);
  expect(checkpoint.err).toContain("ERROR CHECKPOINT_REFUSED typo unknown lane");
  expect(existsSync(join(dir, "state", "lanes", "typo.reports.jsonl"))).toBe(false);
  expect(existsSync(join(dir, "state", "lanes", "typo.checkpoints.jsonl"))).toBe(false);
});

test("report and checkpoint without a key mean the open lane of the caller's pane", async () => {
  register("a-old", { status: "closed" });
  register("b-new");
  const nowhere = await run("report", "--kind", "milestone", "--text", "hi");
  expect(nowhere.err).toContain("ERROR REPORT_REFUSED no key and no caller pane");
  env["HERDR_PANE_ID"] = "w:p1";
  expect((await run("report", "--kind", "milestone", "--text", "hi")).out.trim()).toBe("[REPORT] b-new | milestone | hi");
  expect((await run("checkpoint", "--step", "s", "--result", "ok")).out.trim()).toBe("CHECKPOINT b-new s recorded");
  env["HERDR_PANE_ID"] = "w:p2";
  expect((await run("checkpoint", "--step", "s", "--result", "ok")).err).toContain("no open lane for pane w:p2");
});

test("worklog add, list and find print JSON lines", async () => {
  const added = await run("worklog", "add", "Fix the gate", "--source", "slack");
  expect(added.code).toBe(0);
  const entry = JSON.parse(added.out.trim()) as { id: string; title: string };
  expect(entry.id).toMatch(/^[0-9a-f]{8}$/);
  expect(entry.title).toBe("Fix the gate");

  const listed = await run("worklog", "list", "--open");
  expect(listed.code).toBe(0);
  expect(listed.out.trim().split("\n").length).toBe(1);

  const found = await run("worklog", "find", "gate");
  expect(found.code).toBe(0);
  expect((JSON.parse(found.out.trim().split("\n")[0] as string) as { id: string }).id).toBe(entry.id);

  const missed = await run("worklog", "find", "zzz-not-there");
  expect(missed.code).toBe(0);
  expect(missed.out.trim()).toBe("");
});

test("launch --dry-run prints the assembled brief and argv without touching herdr", async () => {
  const briefFile = join(dir, "brief.md");
  writeFileSync(briefFile, "Do the thing.\nCarefully.");
  const done = `file ${join(dir, "out.txt")}`;

  const { out, code } = await run(
    "launch",
    "lane1",
    "--title",
    "T",
    "--brief",
    briefFile,
    "--done",
    done,
    "--dry-run",
  );
  expect(code).toBe(0);
  expect(out).toContain("Do the thing.");
  expect(out).toContain("You are the lane1 lane");
  expect(out).toContain(`Done signals: ${done}`);
  expect(out).toContain("ARGV ");
  expect(out).not.toContain("LAUNCHED");
  // Dry-run stops before tabCreate: the brief is assembled but no lane is registered.
  expect(existsSync(join(dir, "state", "lanes", "lane1.brief.md"))).toBe(true);
  expect(existsSync(join(dir, "state", "lanes", "lane1.json"))).toBe(false);
});

test("object-done keeps every --reason", async () => {
  env["PATH"] = join(dir, "no-programs"); // no herdr: the delivery fails, the objection stands
  const file = join(dir, "state", "lanes", "k1.json");
  mkdirSync(join(dir, "state", "lanes"), { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(
    file,
    JSON.stringify({ key: "k1", pane: "w:p1", status: "done-claimed", claim: { at, evidence: "e" }, history: [] }),
  );
  const { out, code } = await run("object-done", "k1", "--reason", "tests are red", "--reason", "no changelog");
  expect(code).toBe(0);
  expect(out).toContain("OBJECTED k1 delivery=failed");
  const lane = JSON.parse(readFileSync(file, "utf8")) as { objection: { reason: string } };
  expect(lane.objection.reason).toBe("tests are red; no changelog");
});

test("distill: an empty queue prints nothing, --write needs a key, an unknown lane is refused", async () => {
  expect(await run("distill")).toEqual({ out: "", err: "", code: 0 });
  expect((await run("distill", "--write")).err).toContain("ERROR distill: <key> is required");
  const unknown = await run("distill", "nope", "--drop");
  expect(unknown.code).toBe(1);
  expect(unknown.err).toContain("ERROR DISTILL_REFUSED nope unknown lane");
});

test("runbook: list shows the family, approve says what is missing and refuses on stderr", async () => {
  expect((await run("runbook", "list", "blog-2026-12-31")).out).toBe("FAMILY blog-2026-12-31 -> blog\n");
  expect((await run("runbook", "approve", "--file", "x.md", "--by", "me")).err).toContain("ERROR runbook: --from is required");
  const refused = await run("runbook", "approve", "--from", "a-1", "--file", "x.md", "--by", "me", "--days", "500");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("ERROR RUNBOOK_REFUSED unknown lane a-1");
  expect(refused.err).toContain("ERROR RUNBOOK_REFUSED --days must be 1 to 180");
  expect((await run("runbook", "burn")).err).toContain('ERROR runbook: unknown subcommand "burn"');
});

test("blank texts are refused and change nothing", async () => {
  const file = register("k1");
  const before = readFileSync(file, "utf8");
  for (const [args, said] of [
    [["report", "k1", "--kind", "done", "--text", "   "], "report: --text is blank"],
    [["tell", "k1", "--text", "\n"], "tell: --text is blank"],
    [["object-done", "k1", "--reason", "red", "--reason", " "], "object-done: --reason is blank"],
    [["reopen", "k1", "--text", " "], "reopen: --text is blank"],
    [["worklog", "add", " ", "--source", "s"], "worklog: <title> is required"],
  ] as const) {
    const refused = await run(...args);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(`ERROR ${said}`);
  }
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(existsSync(join(dir, "state", "lanes", "k1.reports.jsonl"))).toBe(false);
});

test("a second loop of a command is refused while the first one runs, and only then", async () => {
  env["PATH"] = join(dir, "no-programs");
  const start = () => Bun.spawn([process.execPath, CLI, "dead-panes", "--loop", "5"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
  const first = start();
  const reader = first.stdout.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toStartWith("TICK_FAIL dead-panes");
    const second = await run("dead-panes", "--loop", "5");
    expect(second.code).toBe(1);
    expect(second.err).toBe(`ERROR LOOP_REFUSED dead-panes is already running on ${join(dir, "state")}\n`);
    expect((await run("dead-panes")).err).not.toContain("LOOP_REFUSED");
  } finally {
    first.kill("SIGKILL");
    await first.exited;
  }
  const next = start();
  try {
    expect(new TextDecoder().decode((await next.stdout.getReader().read()).value)).toStartWith("TICK_FAIL dead-panes");
  } finally {
    next.kill("SIGKILL");
    await next.exited;
  }
});

test("an unknown command exits 1 with usage on stderr", async () => {
  const { err, code } = await run("frobnicate");
  expect(code).toBe(1);
  expect(err).toContain('ERROR unknown command "frobnicate"');
  expect(err).toContain("usage: rezong");
});

test("missing required flags exit 1 with an ERROR line", async () => {
  const { err, code } = await run("report", "k1", "--text", "hi");
  expect(code).toBe(1);
  expect(err).toContain("ERROR report: --kind is required");
});

test("a group chat ref, which starts with a dash, is taken as the value of --thread", async () => {
  const briefFile = join(dir, "brief.md");
  writeFileSync(briefFile, "Do the thing.");
  const { out, code } = await run(
    "launch", "lane1", "--title", "T", "--brief", briefFile, "--done", "file /x", "--thread", "-1001:7", "--dry-run",
  );
  expect(code).toBe(0);
  expect(out).toContain("Thread: -1001:7.");
});

test("send telegram checks the thread ref before it sends", async () => {
  env["REZONG_TELEGRAM_TOKEN"] = "T";
  const { err, code } = await run("send", "telegram", "--to", "-1001", "--text", "- one", "--thread", "-1001:x");
  expect(code).toBe(1);
  expect(err).toContain('ERROR telegram: --thread takes <topic>, <chat> or <chat>:<topic>, got "-1001:x"');
});

test("review-receipt takes one source for the verdict, merge-gate a method only with --merge", async () => {
  const receipt = ["review-receipt", "acme/site#42", "--sha", "b".repeat(40)];
  for (const [args, problem] of [
    [receipt, "either --verdict or --from"],
    [[...receipt, "--verdict", "CLEAR", "--from", "x"], "either --verdict or --from"],
    [[...receipt, "--verdict", "clear"], "--verdict must be CLEAR or BLOCK"],
    [["merge-gate", "acme/site#42", "--method", "squash"], "--method goes with --merge"],
    [["merge-gate", "acme/site#42", "--merge", "--method", "force"], "--method must be one of"],
  ] as const) {
    const { err, code } = await run(...args);
    expect(code).toBe(1);
    expect(err).toContain(problem);
  }
});
