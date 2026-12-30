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
  const report = await run("report", "k1", "--kind", "milestone", "--text", "halfway there");
  expect(report.code).toBe(0);
  expect(report.out.trim()).toBe("[REPORT] k1 | milestone | halfway there");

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
