import { existsSync } from "node:fs";

export type ExecResult = { code: number; out: string; err: string };

/**
 * Runs an argv (argv[0] is the program), never a shell string. What a shell reports as an exit code is one
 * here too: 127 for a missing program, 126 for one that cannot be run, 124 for one stopped after `timeoutMs`.
 */
export type Runner = (
  argv: readonly string[],
  options?: { timeoutMs?: number; cwd?: string },
) => Promise<ExecResult>;

export type Clock = { now(): number; sleep(ms: number): Promise<void> };

export type Http = (
  url: string,
  init: {
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    headers?: Record<string, string>;
    body?: string | Uint8Array<ArrayBuffer>;
    /** Asks for the body of a 2xx as `bytes`; `text` is then empty. */
    binary?: boolean;
    timeoutMs?: number;
  },
) => Promise<{ status: number; headers: Record<string, string>; text: string; bytes?: Uint8Array }>;

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Reads a stream to its end, with what has arrived so far at hand at any time. */
const collect = (stream: ReadableStream<Uint8Array>): { ended: Promise<void>; text(): string } => {
  const decoder = new TextDecoder();
  let text = "";
  const read = async (): Promise<void> => {
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  };
  return { ended: read(), text: () => text };
};

export const spawnRunner: Runner = async (argv, options = {}) => {
  const { cwd, timeoutMs } = options;
  // Spawning reports a missing folder with the same ENOENT as a missing program.
  if (cwd !== undefined && !existsSync(cwd)) return { code: 1, out: "", err: `no such folder: ${cwd}` };
  let proc;
  try {
    proc = Bun.spawn([...argv], {
      stdout: "pipe",
      stderr: "pipe",
      ...(cwd !== undefined ? { cwd } : {}),
      // Its own process group, so that a timeout also ends what the program started.
      detached: timeoutMs !== undefined,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 126;
    return { code, out: "", err: `cannot run ${argv[0]}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const out = collect(proc.stdout);
  const err = collect(proc.stderr);
  const finished = Promise.all([proc.exited, out.ended, err.ended]).then(([code]) => code);
  if (timeoutMs === undefined) return { code: await finished, out: out.text(), err: err.text() };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  const code = await Promise.race([finished, late]);
  clearTimeout(timer);
  if (code !== undefined) return { code, out: out.text(), err: err.text() };
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    proc.kill("SIGKILL");
  }
  return { code: 124, out: out.text(), err: `${err.text()}\ntimed out after ${timeoutMs / 1000} s` };
};

export const fetchHttp: Http = async (url, { timeoutMs, binary, ...init }) => {
  const response = await fetch(url, {
    ...init,
    ...(timeoutMs !== undefined ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  if (binary === true && response.ok)
    return { status: response.status, headers, text: "", bytes: new Uint8Array(await response.arrayBuffer()) };
  return { status: response.status, headers, text: await response.text() };
};
