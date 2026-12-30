import { parseArgs, type ParseArgsConfig } from "node:util";

/**
 * Joins `--name value` into `--name=value` for every option that takes a value, up to a bare `--`: parseArgs
 * refuses a separate value that starts with a dash, and Telegram group ids and texts that are lists do. A
 * value that is itself an option of the command is left alone, so a forgotten value is still an error.
 */
const bindValues = (args: readonly string[], options: NonNullable<ParseArgsConfig["options"]>): string[] => {
  const nameOf = (arg: string): string | undefined => {
    const name = /^--([^=]+)/.exec(arg)?.[1];
    return name !== undefined && Object.hasOwn(options, name) ? name : undefined;
  };
  const bound: string[] = [];
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] as string;
    if (arg === "--") return [...bound, ...args.slice(at)];
    const name = arg.includes("=") ? undefined : nameOf(arg);
    const value = args[at + 1];
    const takesValue = name !== undefined && options[name]?.type === "string";
    if (takesValue && value !== undefined && value !== "--" && nameOf(value) === undefined) {
      bound.push(`${arg}=${value}`);
      at++;
    } else bound.push(arg);
  }
  return bound;
};

/** `parseArgs` for the commands of the CLI; the only difference is that a value may start with a dash. */
export const parseCommand = <T extends ParseArgsConfig>(config: T): ReturnType<typeof parseArgs<T>> =>
  parseArgs({ ...config, args: bindValues(config.args ?? [], config.options ?? {}) } as T);
