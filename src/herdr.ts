import type { Runner } from "./types.ts";

/** Raised when a herdr call exits nonzero (outside the documented timeout cases) or prints unparsable JSON. */
/** Quotes one word for a POSIX shell: safe characters pass through, everything else is single-quoted. */
export const shellQuote = (arg: string): string =>
  arg === "" ? "''" : /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;

const errorCode = (stderr: string): string | undefined => {
  try {
    const parsed = JSON.parse(stderr) as { error?: { code?: unknown } } | null;
    return typeof parsed?.error?.code === "string" ? parsed.error.code : undefined;
  } catch {
    return undefined;
  }
};

export class HerdrError extends Error {
  /** The error code herdr reported, never read from the argv, which carries free prompt text. */
  readonly code: string | undefined;

  constructor(
    argv: readonly string[],
    readonly stderr: string,
  ) {
    super(`herdr failed: ${argv.join(" ")}: ${stderr}`);
    this.code = errorCode(stderr);
  }
}

export type Pane = {
  paneId: string;
  workspaceId: string;
  tabId?: string;
  agent?: string;
  agentStatus?: string;
  cwd?: string;
  title?: string;
};

type RawPane = {
  pane_id?: unknown;
  workspace_id?: unknown;
  tab_id?: unknown;
  agent?: unknown;
  agent_status?: unknown;
  cwd?: unknown;
  terminal_title?: unknown;
};

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const toPane = (raw: RawPane): Pane => ({
  paneId: asString(raw.pane_id) ?? "",
  workspaceId: asString(raw.workspace_id) ?? "",
  ...(asString(raw.tab_id) !== undefined ? { tabId: asString(raw.tab_id) as string } : {}),
  ...(asString(raw.agent) !== undefined ? { agent: asString(raw.agent) as string } : {}),
  ...(asString(raw.agent_status) !== undefined ? { agentStatus: asString(raw.agent_status) as string } : {}),
  ...(asString(raw.cwd) !== undefined ? { cwd: asString(raw.cwd) as string } : {}),
  ...(asString(raw.terminal_title) !== undefined ? { title: asString(raw.terminal_title) as string } : {}),
});

/** States in which typed text reaches the agent's input, not a shell and not an open question. */
const TYPEABLE = new Set(["idle", "working", "done"]);
const TYPE_SETTLE_MS = 400;
/** How long after Enter the agent is watched for going to work. */
const START_READS = 10;
const START_GAP_MS = 500;

/** Adapter over the `herdr` CLI; every call goes through the injected runner and parses `{id, result}` JSON. */
export class Herdr {
  constructor(
    private readonly runner: Runner,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms),
  ) {}

  private async call(argv: readonly string[]): Promise<Record<string, unknown>> {
    const full = ["herdr", ...argv];
    const { code, out, err } = await this.runner(full);
    if (code !== 0) throw new HerdrError(full, err);
    // Some herdr commands (pane run, pane send-keys) answer with no output at all on success.
    if (out.trim() === "") return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(out);
    } catch {
      throw new HerdrError(full, err);
    }
    if (typeof parsed !== "object" || parsed === null) throw new HerdrError(full, err);
    const result = (parsed as Record<string, unknown>)["result"];
    if (typeof result !== "object" || result === null) throw new HerdrError(full, err);
    return result as Record<string, unknown>;
  }

  async panes(): Promise<Pane[]> {
    const result = await this.call(["pane", "list"]);
    const list = Array.isArray(result["panes"]) ? (result["panes"] as RawPane[]) : [];
    return list.map(toPane);
  }

  async agents(): Promise<Pane[]> {
    const result = await this.call(["agent", "list"]);
    const list = Array.isArray(result["agents"]) ? (result["agents"] as RawPane[]) : [];
    return list.map(toPane);
  }

  /**
   * Returns the last `lines` lines of the pane screen, right-trimmed, with trailing empty lines dropped.
   * `unwrapped` joins the rows of a line that was cut at the width of the pane.
   */
  async read(paneId: string, lines: number, options: { unwrapped?: boolean } = {}): Promise<string> {
    // `pane read` answers with the raw screen text, not with the JSON envelope the other commands use.
    const full = ["herdr", "pane", "read", paneId, "--lines", String(lines + 10)];
    if (options.unwrapped === true) full.push("--source", "recent-unwrapped");
    const { code, out, err } = await this.runner(full);
    if (code !== 0) throw new HerdrError(full, err);
    const trimmed = out.split("\n").map((line) => line.replace(/\s+$/, ""));
    while (trimmed.length > 0 && trimmed[trimmed.length - 1] === "") trimmed.pop();
    return trimmed.slice(Math.max(0, trimmed.length - lines)).join("\n");
  }

  async tabCreate(input: {
    workspaceId?: string;
    cwd: string;
    label: string;
    env: Record<string, string>;
  }): Promise<{ tabId: string; paneId: string }> {
    const argv = ["tab", "create", "--no-focus", "--cwd", input.cwd, "--label", input.label];
    if (input.workspaceId !== undefined) argv.push("--workspace", input.workspaceId);
    for (const [name, value] of Object.entries(input.env)) argv.push("--env", `${name}=${value}`);
    const result = await this.call(argv);
    const record = (value: unknown): Record<string, unknown> =>
      typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
    const root = record(result["root_pane"]);
    const tab = record(result["tab"]);
    const tabId = asString(root["tab_id"]) ?? asString(tab["tab_id"]) ?? asString(result["tab_id"]) ?? "";
    return { tabId, paneId: asString(root["pane_id"]) ?? "" };
  }

  async run(paneId: string, argv: readonly string[]): Promise<void> {
    // `pane run` joins its arguments with spaces and types the line into the pane's shell, so argument
    // boundaries survive only through shell quoting; the whole command travels as one pre-quoted string.
    await this.call(["pane", "run", paneId, argv.map(shellQuote).join(" ")]);
  }

  /** Waits for a herdr call that may report a timeout: returns the agent state, or "unconfirmed" on timeout. */
  private async waitCall(argv: readonly string[]): Promise<string> {
    const full = ["herdr", ...argv];
    const { code, out, err } = await this.runner(full);
    if (code !== 0) {
      if (err.toLowerCase().includes("timeout")) return "unconfirmed";
      throw new HerdrError(full, err);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(out);
    } catch {
      throw new HerdrError(full, err);
    }
    const result =
      typeof parsed === "object" && parsed !== null
        ? ((parsed as Record<string, unknown>)["result"] as Record<string, unknown> | undefined)
        : undefined;
    if (typeof result !== "object" || result === null) throw new HerdrError(full, err);
    return asString(result["agent_status"]) ?? "unconfirmed";
  }

  /**
   * Sends text to a pane's agent and returns the state seen after it, or "unconfirmed" when nothing shows
   * that the agent took it. Text that had to be typed is confirmed only by the agent going to work.
   */
  async prompt(paneId: string, text: string, timeoutMs: number): Promise<string> {
    const until = ["idle", "working", "blocked", "done"].flatMap((state) => ["--until", state]);
    try {
      return await this.waitCall(["agent", "prompt", paneId, text, "--wait", ...until, "--timeout", String(timeoutMs)]);
    } catch (error) {
      if (!(error instanceof HerdrError) || error.code !== "agent_not_ready") throw error;
      if ((await this.typeableStatus(paneId)) === undefined) throw error;
      await this.call(["pane", "send-text", paneId, text.replace(/[\x00-\x1f\x7f]+/g, " ")]);
      await this.sleep(TYPE_SETTLE_MS);
      const before = await this.typeableStatus(paneId);
      if (before === undefined)
        throw new Error(`text typed into ${paneId} but not submitted: its agent stopped or opened a question`);
      await this.sendKeys(paneId, "Enter");
      return before !== "working" && (await this.goesToWork(paneId)) ? "working" : "unconfirmed";
    }
  }

  /** Whether the agent is seen working within the next seconds. The text is out, so a failing look is only a no. */
  private async goesToWork(paneId: string): Promise<boolean> {
    for (let attempt = 0; attempt < START_READS; attempt++) {
      await this.sleep(START_GAP_MS);
      if ((await this.agentStatus(paneId).catch(() => undefined)) === "working") return true;
    }
    return false;
  }

  /** The agent's status when typed text would reach its input, else undefined. */
  private async typeableStatus(paneId: string): Promise<string | undefined> {
    const agent = (await this.agents()).find((pane) => pane.paneId === paneId);
    if (agent?.agentStatus === undefined || !TYPEABLE.has(agent.agentStatus)) return undefined;
    // A crashed agent leaves its last status behind, so the shell underneath must be ruled out by process.
    const info = (await this.call(["pane", "process-info", "--pane", paneId]))["process_info"] as
      | { shell_pid?: unknown; foreground_process_group_id?: unknown; foreground_processes?: { argv0?: unknown }[] }
      | undefined;
    const group = info?.foreground_process_group_id;
    if (typeof group !== "number" || typeof info?.shell_pid !== "number" || group === info.shell_pid) return undefined;
    const names = (info.foreground_processes ?? []).map((item) => asString(item.argv0)?.split("/").pop());
    if (agent.agent !== "numaru" || !names.includes("nmr")) return undefined;
    return agent.agentStatus;
  }

  /** The pid of the nmr process in the pane's foreground, undefined when none runs there. */
  async agentPid(paneId: string): Promise<number | undefined> {
    const info = (await this.call(["pane", "process-info", "--pane", paneId]))["process_info"] as
      | { foreground_processes?: { argv0?: unknown; name?: unknown; pid?: unknown }[] }
      | undefined;
    const nmr = (info?.foreground_processes ?? []).find((item) =>
      [item.argv0, item.name].some((name) => asString(name)?.trim().split("/").pop() === "nmr"),
    );
    return typeof nmr?.pid === "number" ? nmr.pid : undefined;
  }

  waitAgent(paneId: string, states: readonly string[], timeoutMs: number): Promise<string> {
    const argv = ["agent", "wait", paneId];
    for (const state of states) argv.push("--until", state);
    argv.push("--timeout", String(timeoutMs));
    return this.waitCall(argv);
  }

  async sendKeys(paneId: string, keys: string): Promise<void> {
    await this.call(["pane", "send-keys", paneId, keys]);
  }

  async tabClose(tabId: string): Promise<void> {
    await this.call(["tab", "close", tabId]);
  }

  async paneClose(paneId: string): Promise<void> {
    await this.call(["pane", "close", paneId]);
  }

  /** The agent status of a pane, or undefined when the pane has no agent entry. */
  async agentStatus(paneId: string): Promise<string | undefined> {
    const agent = (await this.agents()).find((pane) => pane.paneId === paneId);
    return agent?.agentStatus;
  }
}
