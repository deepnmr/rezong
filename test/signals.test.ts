import { describe, expect, test } from "bun:test";

import { parseDone, verify, type Signal } from "../src/signals.ts";
import { fakeRunner, newWorld } from "./fakes.ts";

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

const never = async (): Promise<boolean> => {
  throw new Error("exists must not be called");
};

describe("parseDone", () => {
  test("parses all five kinds joined by ' and '", () => {
    const signals = signalsOf(
      "merged acme/tool#12 and closed acme/tool#7 and published left-pad@1.3.0 and file /tmp/out.txt and cmd bun test",
    );
    expect(signals).toEqual([
      { kind: "merged", raw: "merged acme/tool#12", repo: "acme/tool", number: 12 },
      { kind: "closed", raw: "closed acme/tool#7", repo: "acme/tool", number: 7 },
      { kind: "published", raw: "published left-pad@1.3.0", pkg: "left-pad", version: "1.3.0" },
      { kind: "file", raw: "file /tmp/out.txt", path: "/tmp/out.txt" },
      { kind: "cmd", raw: "cmd bun test", command: "bun test" },
    ]);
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

  test("refuses a relative file path", () => {
    const errors = errorsOf("file out.txt");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('"file out.txt"');
  });

  test("refuses malformed repo refs", () => {
    for (const bad of ["merged acme#12", "merged acme/tool#", "closed acme/tool#x", "merged acme/to ol#1"]) {
      const errors = errorsOf(bad);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`"${bad}"`);
    }
  });

  test("refuses published without exactly one @ between name and nonempty version", () => {
    for (const bad of ["published left-pad", "published left-pad@", "published @1.0.0", "published a@b@c"]) {
      const errors = errorsOf(bad);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`"${bad}"`);
    }
  });

  test("collects one error per bad segment", () => {
    const errors = errorsOf("merged acme#1 and file rel.txt");
    expect(errors).toHaveLength(2);
  });
});

describe("verify", () => {
  test("merged: ok when the pr is MERGED", async () => {
    const world = newWorld();
    world.refs["acme/tool#12"] = "MERGED";
    const results = await verify(signalsOf("merged acme/tool#12"), fakeRunner(world), never);
    expect(results).toEqual([{ signal: "merged acme/tool#12", ok: true, detail: "MERGED" }]);
    expect(world.calls).toEqual([
      ["gh", "pr", "view", "12", "--repo", "acme/tool", "--json", "state,mergedAt"],
    ]);
  });

  test("merged: an OPEN pr fails", async () => {
    const world = newWorld();
    world.refs["acme/tool#12"] = "OPEN";
    const results = await verify(signalsOf("merged acme/tool#12"), fakeRunner(world), never);
    expect(results).toEqual([{ signal: "merged acme/tool#12", ok: false, detail: "state OPEN" }]);
  });

  test("merged: a missing pr fails with the error detail", async () => {
    const world = newWorld();
    const results = await verify(signalsOf("merged acme/tool#99"), fakeRunner(world), never);
    expect(results).toEqual([{ signal: "merged acme/tool#99", ok: false, detail: "not found" }]);
  });

  test("closed: ok when the issue is CLOSED, fails when OPEN", async () => {
    const world = newWorld();
    world.refs["acme/tool#7"] = "CLOSED";
    world.refs["acme/tool#8"] = "OPEN";
    const results = await verify(
      signalsOf("closed acme/tool#7 and closed acme/tool#8"),
      fakeRunner(world),
      never,
    );
    expect(results).toEqual([
      { signal: "closed acme/tool#7", ok: true, detail: "CLOSED" },
      { signal: "closed acme/tool#8", ok: false, detail: "state OPEN" },
    ]);
    expect(world.calls[0]).toEqual(["gh", "issue", "view", "7", "--repo", "acme/tool", "--json", "state"]);
  });

  test("published: ok when npm prints the version", async () => {
    const world = newWorld();
    world.published["left-pad@1.3.0"] = "1.3.0";
    const results = await verify(signalsOf("published left-pad@1.3.0"), fakeRunner(world), never);
    expect(results).toEqual([{ signal: "published left-pad@1.3.0", ok: true, detail: "1.3.0" }]);
    expect(world.calls).toEqual([["npm", "view", "left-pad@1.3.0", "version"]]);
  });

  test("published: a 404 fails with the npm error", async () => {
    const world = newWorld();
    const results = await verify(signalsOf("published left-pad@9.9.9"), fakeRunner(world), never);
    expect(results).toEqual([{ signal: "published left-pad@9.9.9", ok: false, detail: "E404" }]);
  });

  test("file: present and missing via an injected exists fake", async () => {
    const world = newWorld();
    const asked: string[] = [];
    const exists = async (path: string): Promise<boolean> => {
      asked.push(path);
      return path === "/tmp/here.txt";
    };
    const results = await verify(
      signalsOf("file /tmp/here.txt and file /tmp/gone.txt"),
      fakeRunner(world),
      exists,
    );
    expect(results).toEqual([
      { signal: "file /tmp/here.txt", ok: true, detail: "present" },
      { signal: "file /tmp/gone.txt", ok: false, detail: "missing" },
    ]);
    expect(asked).toEqual(["/tmp/here.txt", "/tmp/gone.txt"]);
    expect(world.calls).toEqual([]);
  });

  test("cmd: exit 0 passes, nonzero fails with the exit code", async () => {
    const world = newWorld();
    world.commands["true"] = 0;
    world.commands["false"] = 2;
    const results = await verify(signalsOf("cmd true and cmd false"), fakeRunner(world), never);
    expect(results).toEqual([
      { signal: "cmd true", ok: true, detail: "exit 0" },
      { signal: "cmd false", ok: false, detail: "exit 2" },
    ]);
    expect(world.calls).toEqual([
      ["sh", "-c", "true"],
      ["sh", "-c", "false"],
    ]);
  });
});
