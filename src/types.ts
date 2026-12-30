export type ExecResult = { code: number; out: string; err: string };

/** Runs an argv (argv[0] is the program), never a shell string. */
export type Runner = (argv: readonly string[], options?: { timeoutMs?: number }) => Promise<ExecResult>;

export type Clock = { now(): number; sleep(ms: number): Promise<void> };

export type Http = (
  url: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string },
) => Promise<{ status: number; headers: Record<string, string>; text: string }>;

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export const spawnRunner: Runner = async (argv, options) => {
  const proc = Bun.spawn([...argv], {
    stdout: "pipe",
    stderr: "pipe",
    ...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
};

export const fetchHttp: Http = async (url, init) => {
  const response = await fetch(url, init);
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  return { status: response.status, headers, text: await response.text() };
};
