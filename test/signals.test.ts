import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { parseDone, verify, type Signal, type VerifyTools } from "../src/signals.ts";
import type { Http } from "../src/types.ts";
import { fakeFetch, fakeRunner, HEAD_SHA, MERGE_SHA, newWorld, withState, type World } from "./fakes.ts";

const signalsOf = (text: string): Signal[] => {
  const parsed = parseDone(text);
  if ("errors" in parsed) throw new Error(parsed.errors.join("; "));
  return parsed.signals;
};

const errorsOf = (text: string): string[] => {
  const parsed = parseDone(text);
  if ("signals" in parsed) throw new Error("expected errors");
  return parsed.errors;
};

const noHttp: Http = async () => {
  throw new Error("http must not be called");
};

const tools = (world: World, over: Partial<VerifyTools> = {}): VerifyTools => ({
  run: fakeRunner(world),
  cwd: "/lane",
  home: "/home/test",
  exists: async () => {
    throw new Error("exists must not be called");
  },
  http: noHttp,
  ...over,
});

describe("parseDone", () => {
  test("parses every kind joined by ' and '", () => {
    const signals = signalsOf(
      "merged acme/tool#12 and closed acme/tool#7 and published left-pad@1.3.0 and file /tmp/out.txt and url https://x.dev and cmd bun test",
    );
    expect(signals).toEqual([
      { kind: "merged", raw: "merged acme/tool#12", repo: "acme/tool", number: 12 },
      { kind: "closed", raw: "closed acme/tool#7", repo: "acme/tool", number: 7 },
      { kind: "published", raw: "published left-pad@1.3.0", pkg: "left-pad", version: "1.3.0" },
      { kind: "file", raw: "file /tmp/out.txt", path: "/tmp/out.txt", json: [] },
      { kind: "url", raw: "url https://x.dev", url: "https://x.dev", status: 200 },
      { kind: "cmd", raw: "cmd bun test", argv: ["bun", "test"] },
    ]);
  });

  test("splits only at an ' and ' outside quotes and brackets", () => {
    const argvs = (text: string) => signalsOf(text).map((signal) => signal.kind === "cmd" && signal.argv);
    expect(argvs('cmd grep -q "ready and ok" f')).toEqual([["grep", "-q", "ready and ok", "f"]]);
    expect(argvs("cmd grep -q 'a and b' f and cmd true")).toEqual([["grep", "-q", "a and b", "f"], ["true"]]);
    expect(argvs('cmd echo "a and cmd true"')).toEqual([["echo", "a and cmd true"]]);
    expect(argvs("cmd check [a and b]")).toEqual([["check", "[a", "and", "b]"]]);
    expect(argvs('cmd echo "say \\" and \\" twice"')).toEqual([["echo", 'say " and " twice']]);
  });

  test("refuses an unclosed quote or bracket", () => {
    expect(errorsOf('cmd grep "ready and cmd true')[0]).toContain('unclosed "');
    expect(errorsOf("cmd check [a and cmd true")[0]).toContain("unclosed [");
  });

  test("refuses an empty list", () => {
    expect(errorsOf("")).toEqual(["empty done text"]);
    expect(errorsOf("   ")).toEqual(["empty done text"]);
  });

  test("refuses an unknown head word, naming the segment", () => {
    const errors = errorsOf("shipped acme/tool#1");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('"shipped acme/tool#1"');
  });

  test("refuses malformed repo refs", () => {
    for (const bad of ["merged acme#12", "merged acme/tool#", "closed acme/tool#x", "merged acme/to ol#1"]) {
      const errors = errorsOf(bad);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`"${bad}"`);
    }
  });

  test("takes pull request and issue addresses, each for its own signal", () => {
    expect(
      signalsOf(
        "merged https://github.com/acme/tool/pull/12/files and closed https://github.com/acme/tool/issues/7#c1",
      ),
    ).toMatchObject([
      { kind: "merged", repo: "acme/tool", number: 12 },
      { kind: "closed", repo: "acme/tool", number: 7 },
    ]);
    expect(errorsOf("merged https://github.com/acme/tool/issues/7")).toHaveLength(1);
    expect(errorsOf("closed https://github.com/acme/tool/pull/12")).toHaveLength(1);
    expect(errorsOf("merged https://example.com/acme/tool/pull/12")).toHaveLength(1);
  });

  test("published takes scoped names and refuses what is not <name>@<version>", () => {
    expect(signalsOf("published @acme/tool@1.2.3")).toEqual([
      { kind: "published", raw: "published @acme/tool@1.2.3", pkg: "@acme/tool", version: "1.2.3" },
    ]);
    for (const bad of [
      "published left-pad",
      "published left-pad@",
      "published @1.0.0",
      "published a@b@c",
      "published @acme/tool",
      "published @acme@1.0.0",
    ]) {
      const errors = errorsOf(bad);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`"${bad}"`);
    }
  });

  test("cmd refuses what only a shell would understand, and takes it quoted", () => {
    for (const bad of [
      "cmd a | b",
      "cmd a && b",
      "cmd a > out",
      "cmd ls *.js",
      "cmd echo $HOME",
      'cmd echo "$HOME"',
      "cmd echo `id`",
      "cmd cat ~/x",
      "cmd CI=1 bun test",
    ]) {
      expect(errorsOf(bad)[0]).toContain("sh -c");
    }
    expect(signalsOf("cmd sh -c 'a | b > $HOME/x'")).toMatchObject([{ argv: ["sh", "-c", "a | b > $HOME/x"] }]);
    expect(signalsOf('cmd grep "^ok$" f')).toMatchObject([{ argv: ["grep", "^ok$", "f"] }]);
    expect(errorsOf("cmd")).toHaveLength(1);
  });

  test("file takes a checksum, JSON fields and a path with spaces", () => {
    const sha = "0".repeat(64);
    expect(signalsOf(`file out/my report.json sha256=${sha} json:a.b=1 json:name="x y"`)).toMatchObject([
      {
        path: "out/my report.json",
        sha256: sha,
        json: [
          { field: "a.b", value: "1" },
          { field: "name", value: "x y" },
        ],
      },
    ]);
    for (const bad of ["file", "file sha256=ff", "file a sha256=ff", "file a json:=1", "file a json:b"])
      expect(errorsOf(bad)).toHaveLength(1);
  });

  test("url takes a status and a body pattern, and refuses the rest", () => {
    expect(signalsOf('url https://x.dev/health 204 "ok and \\d+"')).toMatchObject([
      { url: "https://x.dev/health", status: 204, body: "ok and \\d+" },
    ]);
    expect(signalsOf("url http://x.dev ready")).toMatchObject([{ status: 200, body: "ready" }]);
    for (const bad of ["url", "url ftp://x.dev", "url x.dev", 'url https://x.dev 200 "("', "url https://x.dev 200 a b"])
      expect(errorsOf(bad)).toHaveLength(1);
  });

  test("collects one error per bad segment", () => {
    expect(errorsOf("merged acme#1 and file")).toHaveLength(2);
  });
});

describe("verify", () => {
  test("merged: ok with the merge commit when the pr is MERGED", async () => {
    const world = newWorld();
    world.refs["acme/tool#12"] = "MERGED";
    const results = await verify(signalsOf("merged acme/tool#12"), tools(world));
    expect(results).toEqual([
      { signal: "merged acme/tool#12", ok: true, detail: `MERGED ${MERGE_SHA}`, head: HEAD_SHA },
    ]);
    expect(world.calls).toEqual([
      ["gh", "pr", "view", "12", "--repo", "acme/tool", "--json", "state,mergeCommit,headRefOid"],
    ]);
    expect(world.options[0]?.timeoutMs).toBeGreaterThan(0);
  });

  test("merged: MERGED without a merge commit fails", async () => {
    const world = newWorld();
    world.refs["acme/tool#12"] = "MERGED";
    world.mergeCommit = null;
    const results = await verify(signalsOf("merged acme/tool#12"), tools(world));
    expect(results).toEqual([{ signal: "merged acme/tool#12", ok: false, detail: "MERGED without a merge commit" }]);
  });

  test("merged: an OPEN pr fails", async () => {
    const world = newWorld();
    world.refs["acme/tool#12"] = "OPEN";
    const results = await verify(signalsOf("merged acme/tool#12"), tools(world));
    expect(results).toEqual([{ signal: "merged acme/tool#12", ok: false, detail: "state OPEN" }]);
  });

  test("merged: a missing pr fails with the error detail", async () => {
    const results = await verify(signalsOf("merged acme/tool#99"), tools(newWorld()));
    expect(results).toEqual([{ signal: "merged acme/tool#99", ok: false, detail: "not found" }]);
  });

  test("closed: ok when the issue is CLOSED, fails when OPEN", async () => {
    const world = newWorld();
    world.refs["acme/tool#7"] = "CLOSED";
    world.refs["acme/tool#8"] = "OPEN";
    const results = await verify(signalsOf("closed acme/tool#7 and closed acme/tool#8"), tools(world));
    expect(results).toEqual([
      { signal: "closed acme/tool#7", ok: true, detail: "CLOSED" },
      { signal: "closed acme/tool#8", ok: false, detail: "state OPEN" },
    ]);
    expect(world.calls[0]).toEqual(["gh", "issue", "view", "7", "--repo", "acme/tool", "--json", "state"]);
  });

  test("published: ok when npm prints the version, scoped names included", async () => {
    const world = newWorld();
    world.published["@acme/tool@1.3.0"] = "1.3.0";
    const results = await verify(signalsOf("published @acme/tool@1.3.0"), tools(world));
    expect(results).toEqual([{ signal: "published @acme/tool@1.3.0", ok: true, detail: "1.3.0" }]);
    expect(world.calls).toEqual([["npm", "view", "@acme/tool@1.3.0", "version"]]);
  });

  test("published: a 404 fails with the npm error", async () => {
    const results = await verify(signalsOf("published left-pad@9.9.9"), tools(newWorld()));
    expect(results).toEqual([{ signal: "published left-pad@9.9.9", ok: false, detail: "E404" }]);
  });

  test("file: absolute, relative to the lane folder, and below home", async () => {
    const world = newWorld();
    const asked: string[] = [];
    const exists = async (path: string): Promise<boolean> => {
      asked.push(path);
      return path !== "/tmp/gone.txt";
    };
    const results = await verify(
      signalsOf("file /tmp/here.txt and file /tmp/gone.txt and file out/a.txt and file ~/b.txt"),
      tools(world, { exists }),
    );
    expect(results.map((result) => result.detail)).toEqual(["present", "missing", "present", "present"]);
    expect(asked).toEqual(["/tmp/here.txt", "/tmp/gone.txt", "/lane/out/a.txt", "/home/test/b.txt"]);
    expect(world.calls).toEqual([]);
  });

  test("cmd: runs the argv in the lane folder with a two minute limit", async () => {
    const world = newWorld();
    world.commands["true"] = 0;
    world.commands["false"] = 2;
    const results = await verify(signalsOf("cmd true and cmd false"), tools(world));
    expect(results).toEqual([
      { signal: "cmd true", ok: true, detail: "exit 0" },
      { signal: "cmd false", ok: false, detail: "exit 2" },
    ]);
    expect(world.calls).toEqual([["true"], ["false"]]);
    expect(world.options).toEqual([
      { cwd: "/lane", timeoutMs: 120_000 },
      { cwd: "/lane", timeoutMs: 120_000 },
    ]);
  });

  test("cmd: a failure shows the end of the output on one line", async () => {
    const world = newWorld();
    world.commands["bun test"] = { code: 1, out: `${"x".repeat(2000)}\n3 pass\n1 fail\n`, err: "boom\n" };
    const [result] = await verify(signalsOf("cmd bun test"), tools(world));
    expect(result?.detail).toStartWith("exit 1: ");
    expect(result?.detail).toEndWith("3 pass 1 fail boom");
    expect(result?.detail.length).toBeLessThan(400);
  });

  test("a check that throws is a failed check", async () => {
    const run = async (): Promise<never> => {
      throw new Error("spawn broke");
    };
    const results = await verify(signalsOf("cmd true and merged a/b#1"), tools(newWorld(), { run }));
    expect(results.map((result) => [result.ok, result.detail])).toEqual([
      [false, "spawn broke"],
      [false, "spawn broke"],
    ]);
  });

  test("url: status and body must match, and no connection is a failed check", async () => {
    const http = fakeFetch((url) => {
      if (url.includes("down")) throw new Error("connection refused");
      return url.includes("sick") ? { status: 503, body: "no" } : { body: "version 12 ready" };
    });
    const results = await verify(
      signalsOf(
        'url https://ok.dev and url https://ok.dev 200 "version \\d+" and url https://ok.dev 200 failed and url https://sick.dev and url https://sick.dev 503 and url https://down.dev',
      ),
      tools(newWorld(), { http }),
    );
    expect(results.map((result) => [result.ok, result.detail])).toEqual([
      [true, "status 200"],
      [true, "status 200, body matches"],
      [false, "status 200, body does not match failed"],
      [false, "status 503, expected 200"],
      [true, "status 503"],
      [false, "connection refused"],
    ]);
    expect(http.requests[0]).toEqual({ url: "https://ok.dev", method: "GET" });
  });
});

describe("verify file contents", () => {
  let state: ReturnType<typeof withState>;
  beforeEach(() => {
    state = withState();
  });
  afterEach(() => {
    state.done();
  });

  const details = async (text: string): Promise<[boolean, string][]> => {
    const over = { cwd: state.dir, exists: async (path: string) => Bun.file(path).exists() };
    return (await verify(signalsOf(text), tools(newWorld(), over))).map(({ ok, detail }) => [ok, detail]);
  };

  test("sha256 is compared with the file's", async () => {
    writeFileSync(join(state.dir, "a.txt"), "abc");
    const right = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    const results = await details(`file a.txt sha256=${right.toUpperCase()} and file a.txt sha256=${"0".repeat(64)}`);
    expect(results).toEqual([
      [true, "present, sha256 matches"],
      [false, `sha256 is ${right}`],
    ]);
  });

  test("JSON fields are compared by value", async () => {
    writeFileSync(join(state.dir, "r.json"), JSON.stringify({ ok: true, n: { fail: 0 }, list: ["x y"], v: "3" }));
    expect(
      await details('file r.json json:ok=true json:n.fail=0 json:list.0="x y" json:v=3 and file r.json json:n.fail=1'),
    ).toEqual([
      [true, "present, 4 JSON fields match"],
      [false, "n.fail is 0, expected 1"],
    ]);
    expect(await details("file r.json json:n.none=1 and file r.json json:constructor=1")).toEqual([
      [false, "n.none is missing, expected 1"],
      [false, "constructor is missing, expected 1"],
    ]);
    writeFileSync(join(state.dir, "bad.json"), "{");
    expect(await details("file bad.json json:a=1")).toEqual([[false, "not valid JSON"]]);
  });
});
