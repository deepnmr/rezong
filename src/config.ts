// Every setting is one row of SETTINGS: its standard value and how a raw JSON value is accepted.
// The config type, the defaults and the loader are all read off that table (docs/SPEC.md "Config").

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export class ConfigError extends Error {
  override name = "ConfigError";
}

type Row<T> = { standard: (home: string) => T; accept: (raw: unknown, standard: T) => T };

const isObject = (raw: unknown): raw is Record<string, unknown> =>
  raw !== null && typeof raw === "object" && !Array.isArray(raw);
const isTextList = (raw: unknown): raw is string[] =>
  Array.isArray(raw) && raw.every((entry) => typeof entry === "string");
const isAmount = (raw: unknown): raw is number => typeof raw === "number" && raw >= 0 && raw < Infinity;

const text = (standard: string): Row<string> => ({
  standard: () => standard,
  accept: (raw, otherwise) => (typeof raw === "string" ? raw : otherwise),
});
const folder = (...below: string[]): Row<string> => ({ ...text(""), standard: (home) => join(home, ...below) });
const amount = (standard: number): Row<number> => ({
  standard: () => standard,
  accept: (raw, otherwise) => (isAmount(raw) ? raw : otherwise),
});
const textList = (...standard: string[]): Row<readonly string[]> => ({
  standard: () => standard,
  accept: (raw, otherwise) => (isTextList(raw) ? raw : otherwise),
});
const command = (...standard: string[]): Row<readonly string[]> => ({
  standard: () => standard,
  accept: (raw, otherwise) => (isTextList(raw) && raw.length > 0 ? raw : otherwise),
});
const amounts = <K extends string>(standard: Record<K, number>): Row<Record<K, number>> => ({
  standard: () => ({ ...standard }),
  accept: (raw, otherwise) => {
    const result = { ...otherwise };
    if (!isObject(raw)) return result;
    for (const name of Object.keys(otherwise) as K[]) {
      const given = raw[name];
      if (isAmount(given)) result[name] = given;
    }
    return result;
  },
});
const commands = <K extends string>(...names: K[]): Row<Partial<Record<K, readonly string[]>>> => ({
  standard: () => ({}),
  accept: (raw) => {
    const result: Partial<Record<K, readonly string[]>> = {};
    if (!isObject(raw)) return result;
    for (const name of names) {
      const given = raw[name];
      if (isTextList(given) && given.length > 0) result[name] = given;
    }
    return result;
  },
});
const objectOf = (raw: unknown): Record<string, unknown> => (isObject(raw) ? raw : {});

/** Who gives orders on a platform, and where they are listened to; ids as text. */
export type InboundSource = { owners: readonly string[]; channels: readonly string[] };

const idList = (raw: unknown): readonly string[] => {
  const ids: unknown[] = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  // A number beyond the safe range was rounded when the file was read: that would be somebody else's id.
  return ids.every((id) => typeof id === "string" || Number.isSafeInteger(id)) ? ids.map(String) : [];
};
const sources = <K extends string>(...names: K[]): Row<Record<K, InboundSource>> => {
  const read = (raw: unknown): Record<K, InboundSource> => {
    const entries = names.map((name) => {
      const source = objectOf(objectOf(raw)[name]);
      return [name, { owners: idList(source["owners"]), channels: idList(source["channels"]) }];
    });
    return Object.fromEntries(entries) as Record<K, InboundSource>;
  };
  return { standard: () => read({}), accept: read };
};

const SETTINGS = {
  // where things live
  stateDir: folder(".rezong", "state"),
  sessionsDir: folder(".numaru", "agent", "sessions"),
  defaultCwd: folder(),
  runbooksDir: text(""),
  // herdr
  leadPane: text(""),
  laneWorkspace: text(""),
  workspaces: textList(),
  ignorePanes: textList(),
  deadPanePatterns: textList("has stopped", "no suitable jobs"),
  // starting a lane
  agentCommand: command("nmr", "--model", "{model}", "{prompt}"),
  reopenCommand: command("nmr", "--session", "{session}", "{prompt}"),
  defaultModel: text("anthropic/claude-fable-5"),
  launchKeywords: text("ulw set goal and work"),
  startupWaitSeconds: amount(180),
  // following a lane
  nudgeAfterMin: amount(15),
  postAfterMin: amount(20),
  closeAfterMin: amount(5),
  continueMax: amount(2),
  continueMaxHours: amount(3),
  hooks: commands("threadReply", "threadDone", "transcribe"),
  // the messengers
  inbound: sources("telegram", "slack", "discord"),
  // the host
  heavySlots: amount(2),
  heavyMaxLoad: amount(80),
  guard: amounts({ loadAlert: 150, loadOk: 80, memFreeMinPct: 20, diskFreeMinGb: 50, panesMax: 20 }),
};

export type RezongConfig = {
  [Name in keyof typeof SETTINGS]: (typeof SETTINGS)[Name] extends Row<infer Value> ? Value : never;
};

const readSettings = (raw: Record<string, unknown>, home: string): RezongConfig => {
  const rows = Object.entries(SETTINGS) as [string, Row<unknown>][];
  return Object.fromEntries(
    rows.map(([name, row]) => [name, row.accept(raw[name], row.standard(home))]),
  ) as RezongConfig;
};

export const defaultConfig = (home = homedir()): RezongConfig => readSettings({}, home);

/** A `REZONG_*` variable; installs from before the rename still export it as `DORI_*`. */
export const envVar = (name: string, env: NodeJS.ProcessEnv = process.env): string | undefined => {
  for (const prefix of ["REZONG", "DORI"]) {
    const value = env[`${prefix}_${name}`];
    if (value !== undefined) return value;
  }
  return undefined;
};

const oldConfigPath = (home: string): string => join(home, ".dori", "config.json");

/** Installs from before the rename keep `~/.dori` for as long as `~/.rezong` holds neither config nor state. */
export const configPath = (home = homedir()): string => {
  const given = envVar("CONFIG");
  if (given !== undefined) return given;
  const own = join(home, ".rezong", "config.json");
  const inUse = existsSync(own) || existsSync(join(home, ".rezong", "state"));
  return !inUse && existsSync(oldConfigPath(home)) ? oldConfigPath(home) : own;
};

export const underHome = (path: string, home: string): string => {
  const [first, ...rest] = path.split("/");
  if (first !== "~") return path;
  return rest.length === 0 ? home : join(home, ...rest);
};

const readObject = async (path: string): Promise<Record<string, unknown>> => {
  const file = Bun.file(path);
  if (!(await file.exists())) return {};
  const content: unknown = await file.json().catch((cause: unknown) => {
    throw new ConfigError(`unreadable config at ${path}: ${String(cause)}`);
  });
  if (!isObject(content)) throw new ConfigError(`config at ${path} is not a JSON object`);
  return content;
};

export const loadConfig = async (path = configPath(), home = homedir()): Promise<RezongConfig> => {
  const raw = await readObject(path);
  const config = readSettings(raw, home);
  if (path === oldConfigPath(home) && typeof raw["stateDir"] !== "string") config.stateDir = join(home, ".dori", "state");
  config.stateDir = envVar("STATE_DIR") ?? config.stateDir;
  config.leadPane = envVar("LEAD_PANE") ?? config.leadPane;
  for (const name of ["stateDir", "sessionsDir", "defaultCwd", "runbooksDir"] as const) config[name] = underHome(config[name], home);
  return config;
};

/** Puts values into the `{name}` places of an argv; each argument stays one argument, whatever the value holds. */
export const fill = (argv: readonly string[], values: Readonly<Record<string, string>>): string[] =>
  argv.map((argument) => {
    const pieces = argument.split(/(\{[A-Za-z]+\})/);
    return pieces.map((piece, at) => (at % 2 === 1 ? (Object.hasOwn(values, piece.slice(1, -1)) ? (values[piece.slice(1, -1)] as string) : piece) : piece)).join("");
  });
