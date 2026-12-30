#!/usr/bin/env bun
// rezong CLI: parses one subcommand, wires the modules, prints their lines,
// and exits with the documented code (0 ok, 2 verify fail, 3 unverified, 4 hold, 1 usage/unexpected).

import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { configPath, envVar, fill, loadConfig } from "./config.ts";
import { claimDone, closeLane, objectDone, watchLoop, type FlowDeps } from "./flow.ts";
import { heavyStatus, runHeavy, type HeavyDeps } from "./heavy.ts";
import { Herdr } from "./herdr.ts";
import { CheckpointConflict, Journal, type ReportKind } from "./journal.ts";
import { adoptLane, launchLane, type LaunchDeps } from "./launch.ts";
import { runTicks } from "./loop.ts";
import { Discord } from "./messenger/discord.ts";
import { Slack } from "./messenger/slack.ts";
import { inboundLoop, Telegram, telegramTarget, type TgGate } from "./messenger/telegram.ts";
import { canLaunch, deadPanesTick, freshnessTick, guardTick, realHost, type MonitorDeps, type PaneSighting } from "./monitors.ts";
import { bootLines, syncLines, type OpsDeps } from "./ops.ts";
import { pauseLane, resumeLane } from "./pause.ts";
import { Registry } from "./registry.ts";
import { reportLane } from "./relay.ts";
import { fetchHttp, realClock, spawnRunner } from "./types.ts";
import { Worklog } from "./worklog.ts";

class UsageError extends Error {}

/** One-line usage and description per command; `catalog` renders this table. */
const USAGE: Record<string, { usage: string; desc: string }> = {
  launch: {
    usage: "launch <key> --title T --brief FILE --done TEXT [--thread REF] [--model M] [--cwd DIR] [--dry-run]",
    desc: "start a new lane in its own herdr tab and wait for a verified startup",
  },
  adopt: {
    usage: "adopt <key> --pane ID --title T --brief FILE --done TEXT [--thread REF]",
    desc: "register an existing agent pane as a lane without starting anything",
  },
  "claim-done": {
    usage: "claim-done [<key>] --evidence TEXT",
    desc: "claim a lane done (key defaults to the lane owning HERDR_PANE_ID)",
  },
  "object-done": {
    usage: "object-done <key> --reason TEXT [--reason TEXT ...]",
    desc: "object to a done claim within the close window and send the lane back to work",
  },
  close: {
    usage: "close <key> [--note TEXT]",
    desc: "re-verify every done signal live and close the lane when all hold",
  },
  watch: {
    usage: "watch",
    desc: "loop every 30 s: print new lane reports, announce claims, auto-close ripe lanes, flag failing ones",
  },
  pause: { usage: "pause <key> [--note TEXT]", desc: "deliver /goal pause and verify it on screen" },
  resume: { usage: "resume <key>", desc: "deliver /goal resume and verify it on screen" },
  report: {
    usage: "report <key> --kind milestone|blocker|question|halted|done --text TEXT",
    desc: "append a lane report and bump its activity; a question or blocker is prompted to the lead",
  },
  checkpoint: {
    usage: "checkpoint <key> --step ID --result TEXT [--evidence E ...] [--remote-effect R ...]",
    desc: "record one finished step idempotently",
  },
  checkpoints: { usage: "checkpoints <key>", desc: "print the lane's checkpoints as JSON lines" },
  worklog: {
    usage: "worklog add <title> --source S | note <id> --text T | close <id> --result R | list [--open] | find <text>",
    desc: "event-sourced worklog; entries print as JSON lines",
  },
  sync: { usage: "sync", desc: "print the lane table and registry/herdr drift" },
  boot: { usage: "boot", desc: "read-only state summary after a restart" },
  freshness: { usage: "freshness [--loop MIN]", desc: "nudge quiet lanes and post their reports" },
  "dead-panes": { usage: "dead-panes [--loop MIN]", desc: "report panes that look dead twice in a row, and panes nobody can identify" },
  guard: { usage: "guard [--loop MIN]", desc: "watch host load, memory, disk and pane count" },
  "can-launch": { usage: "can-launch", desc: "exit 0 CAN_LAUNCH or 4 HOLD per the guard thresholds" },
  heavy: {
    usage: "heavy --status | heavy <label> -- <cmd...>",
    desc: "run a command under the heavy slot/load gate",
  },
  send: {
    usage: "send <slack|telegram|discord> --to TARGET --text T [--thread REF] [--edit ID]",
    desc: "send or edit a messenger message; prints SENT <id>",
  },
  inbound: {
    usage: "inbound telegram [--loop]",
    desc: "long-poll owner messages; offset persists at <stateDir>/telegram-offset",
  },
  transcribe: { usage: "transcribe <file>", desc: "run hooks.transcribe on a file and print its stdout" },
  catalog: { usage: "catalog [cmd]", desc: "list all commands, or print one usage block" },
};

const usageOf = (cmd: string): string => `usage: rezong ${USAGE[cmd]?.usage ?? cmd}`;

const printUsage = (write: (line: string) => void): void => {
  write("usage: rezong <command> [...]");
  for (const entry of Object.values(USAGE)) {
    write(`  rezong ${entry.usage}`);
    write(`    ${entry.desc}`);
  }
};

const need = (cmd: string, value: string | undefined, name: string): string => {
  if (value === undefined || value === "") throw new UsageError(`${cmd}: --${name} is required\n${usageOf(cmd)}`);
  return value;
};

const needPos = (cmd: string, positionals: readonly string[], at: number, name: string): string => {
  const value = positionals[at];
  if (value === undefined) throw new UsageError(`${cmd}: <${name}> is required\n${usageOf(cmd)}`);
  return value;
};

const numeric = (cmd: string, name: string, raw: string): number => {
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new UsageError(`${cmd}: --${name} must be numeric, got "${raw}"`);
  return value;
};

/**
 * Joins `--name -value` into `--name=-value`, up to a bare `--`: parseArgs refuses a separate value that
 * starts with a dash, and Telegram group ids and bulleted texts do. No command has one-letter options.
 */
const joinDashValues = (args: readonly string[]): string[] => {
  const joined: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] as string;
    if (arg === "--") return [...joined, ...args.slice(at)];
    const next = args[at + 1];
    if (/^--[a-z-]+$/.test(arg) && next !== undefined && /^-(?!-)/.test(next)) {
      joined.push(`${arg}=${next}`);
      at += 1;
    } else joined.push(arg);
  }
  return joined;
};

const print = (lines: readonly string[]): void => {
  for (const line of lines) console.log(line);
};

/** Module results with code 1 are refusals: they go to stderr as ERROR lines. */
const emit = (result: { lines: string[]; code: number }): number => {
  if (result.code === 1) for (const line of result.lines) console.error(`ERROR ${line}`);
  else print(result.lines);
  return result.code;
};

const REPORT_KINDS: readonly string[] = ["milestone", "blocker", "question", "halted", "done"];

const main = async (argv: string[]): Promise<number> => {
  const cmd = argv[0];
  const rest = joinDashValues(argv.slice(1));

  if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printUsage((line) => console.error(line));
    return 1;
  }

  if (cmd === "catalog") {
    const target = rest[0];
    if (target === undefined) {
      for (const name of Object.keys(USAGE)) console.log(name);
      return 0;
    }
    const entry = USAGE[target];
    if (entry === undefined) {
      console.error(`ERROR unknown command "${target}"`);
      return 1;
    }
    console.log(`rezong ${entry.usage}`);
    console.log(`  ${entry.desc}`);
    return 0;
  }

  if (!(cmd in USAGE)) throw new UsageError(`unknown command "${cmd}"`);

  const config = await loadConfig();
  const herdr = new Herdr(spawnRunner);
  const registry = new Registry(config.stateDir);
  const journal = new Journal(config.stateDir);
  const worklog = new Worklog(config.stateDir);
  const clock = realClock;
  const cliPath = fileURLToPath(import.meta.url);
  const host = realHost(spawnRunner, config.stateDir);
  const launchDeps: LaunchDeps = { config, herdr, registry, clock, cliPath };
  const flowDeps: FlowDeps = { config, herdr, registry, journal, clock, run: spawnRunner };
  const monitorDeps: MonitorDeps = { config, herdr, registry, journal, clock, run: spawnRunner, host };
  const heavyDeps: HeavyDeps = { config, clock, host };
  const opsDeps: OpsDeps = { config, herdr, registry, journal, clock, configPath: resolve(configPath()) };

  const loopMinutes = async (loop: string | undefined, tick: () => Promise<string[]>): Promise<void> => {
    if (loop === undefined) {
      print(await tick());
      return;
    }
    const minutes = Number(loop);
    if (!Number.isFinite(minutes) || minutes <= 0) throw new UsageError(`${cmd}: --loop takes minutes > 0`);
    await runTicks(clock, minutes * 60_000, cmd, tick, (line) => console.log(line));
  };

  switch (cmd) {
    case "launch": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          title: { type: "string" },
          brief: { type: "string" },
          done: { type: "string" },
          thread: { type: "string" },
          model: { type: "string" },
          cwd: { type: "string" },
          "dry-run": { type: "boolean" },
        },
        allowPositionals: true,
      });
      const result = await launchLane(launchDeps, {
        key: needPos(cmd, positionals, 0, "key"),
        title: need(cmd, values.title, "title"),
        brief: need(cmd, values.brief, "brief"),
        done: need(cmd, values.done, "done"),
        ...(values.thread !== undefined ? { thread: values.thread } : {}),
        ...(values.model !== undefined ? { model: values.model } : {}),
        ...(values.cwd !== undefined ? { cwd: values.cwd } : {}),
        ...(values["dry-run"] === true ? { dryRun: true } : {}),
      });
      return emit(result);
    }

    case "adopt": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          pane: { type: "string" },
          title: { type: "string" },
          brief: { type: "string" },
          done: { type: "string" },
          thread: { type: "string" },
        },
        allowPositionals: true,
      });
      const result = await adoptLane(launchDeps, {
        key: needPos(cmd, positionals, 0, "key"),
        pane: need(cmd, values.pane, "pane"),
        title: need(cmd, values.title, "title"),
        brief: need(cmd, values.brief, "brief"),
        done: need(cmd, values.done, "done"),
        ...(values.thread !== undefined ? { thread: values.thread } : {}),
      });
      return emit(result);
    }

    case "claim-done": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { evidence: { type: "string" } },
        allowPositionals: true,
      });
      const evidence = need(cmd, values.evidence, "evidence");
      const result = await claimDone(flowDeps, positionals[0], evidence, process.env["HERDR_PANE_ID"]);
      return emit(result);
    }

    case "object-done": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { reason: { type: "string", multiple: true } },
        allowPositionals: true,
      });
      const key = needPos(cmd, positionals, 0, "key");
      const result = await objectDone(flowDeps, key, need(cmd, values.reason?.filter(Boolean).join("; "), "reason"));
      return emit(result);
    }

    case "close": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { note: { type: "string" } },
        allowPositionals: true,
      });
      const result = await closeLane(flowDeps, needPos(cmd, positionals, 0, "key"), values.note);
      return emit(result);
    }

    case "watch":
      return watchLoop(flowDeps);

    case "pause": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { note: { type: "string" } },
        allowPositionals: true,
      });
      const result = await pauseLane(flowDeps, needPos(cmd, positionals, 0, "key"), values.note);
      return emit(result);
    }

    case "resume": {
      const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true });
      const result = await resumeLane(flowDeps, needPos(cmd, positionals, 0, "key"));
      return emit(result);
    }

    case "report": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { kind: { type: "string" }, text: { type: "string" } },
        allowPositionals: true,
      });
      const key = needPos(cmd, positionals, 0, "key");
      const kind = need(cmd, values.kind, "kind");
      if (!REPORT_KINDS.includes(kind))
        throw new UsageError(`${cmd}: --kind must be one of ${REPORT_KINDS.join("|")}`);
      print(await reportLane(flowDeps, key, kind as ReportKind, need(cmd, values.text, "text")));
      return 0;
    }

    case "checkpoint": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          step: { type: "string" },
          result: { type: "string" },
          evidence: { type: "string", multiple: true },
          "remote-effect": { type: "string", multiple: true },
        },
        allowPositionals: true,
      });
      const key = needPos(cmd, positionals, 0, "key");
      const step = need(cmd, values.step, "step");
      try {
        const outcome = await journal.checkpoint(
          key,
          {
            step,
            result: need(cmd, values.result, "result"),
            evidence: values.evidence ?? [],
            remoteEffects: values["remote-effect"] ?? [],
          },
          clock.now(),
        );
        console.log(`CHECKPOINT ${key} ${step} ${outcome}`);
        return 0;
      } catch (error) {
        if (error instanceof CheckpointConflict) {
          console.error(`ERROR ${error.message}`);
          return 1;
        }
        throw error;
      }
    }

    case "checkpoints": {
      const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true });
      const key = needPos(cmd, positionals, 0, "key");
      for (const item of await journal.checkpoints(key)) console.log(JSON.stringify(item));
      return 0;
    }

    case "worklog": {
      const sub = rest[0];
      const subRest = rest.slice(1);
      if (sub === "add") {
        const { values, positionals } = parseArgs({
          args: subRest,
          options: { source: { type: "string" } },
          allowPositionals: true,
        });
        const title = needPos(cmd, positionals, 0, "title");
        const entry = await worklog.add(title, need(cmd, values.source, "source"), clock.now());
        console.log(JSON.stringify(entry));
        return 0;
      }
      if (sub === "note" || sub === "close") {
        const options =
          sub === "note" ? ({ text: { type: "string" } } as const) : ({ result: { type: "string" } } as const);
        const { values, positionals } = parseArgs({ args: subRest, options, allowPositionals: true });
        const id = needPos(cmd, positionals, 0, "id");
        if (sub === "note") {
          await worklog.note(id, need(cmd, (values as { text?: string }).text, "text"), clock.now());
        } else {
          await worklog.close(id, need(cmd, (values as { result?: string }).result, "result"), clock.now());
        }
        const entry = (await worklog.list(false)).find((item) => item.id === id);
        if (entry !== undefined) console.log(JSON.stringify(entry));
        return 0;
      }
      if (sub === "list") {
        const { values } = parseArgs({
          args: subRest,
          options: { open: { type: "boolean" } },
          allowPositionals: true,
        });
        for (const entry of await worklog.list(values.open === true)) console.log(JSON.stringify(entry));
        return 0;
      }
      if (sub === "find") {
        const text = needPos(cmd, subRest, 0, "text");
        for (const entry of await worklog.find(text)) console.log(JSON.stringify(entry));
        return 0;
      }
      throw new UsageError(`worklog: unknown subcommand "${sub ?? ""}"\n${usageOf(cmd)}`);
    }

    case "sync":
      print(await syncLines(opsDeps));
      return 0;

    case "boot": {
      const { lines, code } = await bootLines(opsDeps);
      print(lines);
      return code;
    }

    case "freshness": {
      const { values } = parseArgs({ args: rest, options: { loop: { type: "string" } }, allowPositionals: true });
      await loopMinutes(values.loop, () => freshnessTick(monitorDeps));
      return 0;
    }

    case "dead-panes": {
      const { values } = parseArgs({ args: rest, options: { loop: { type: "string" } }, allowPositionals: true });
      const sightings = new Map<string, PaneSighting>();
      await loopMinutes(values.loop, () => deadPanesTick(monitorDeps, sightings));
      return 0;
    }

    case "guard": {
      const { values } = parseArgs({ args: rest, options: { loop: { type: "string" } }, allowPositionals: true });
      let last = { alert: false, busy: false };
      await loopMinutes(values.loop, async () => {
        const tick = await guardTick(monitorDeps, last);
        last = tick.next;
        return tick.lines;
      });
      return 0;
    }

    case "can-launch":
      return emit(await canLaunch(monitorDeps));

    case "heavy": {
      if (rest[0] === "--status") {
        console.log(heavyStatus(heavyDeps, config.stateDir).line);
        return 0;
      }
      const label = needPos(cmd, rest, 0, "label");
      const separator = rest.indexOf("--");
      const command = separator >= 0 ? rest.slice(separator + 1) : [];
      if (separator < 0 || command.length === 0)
        throw new UsageError(`heavy: a command after -- is required\n${usageOf(cmd)}`);
      const spawn = async (spawnArgv: string[]): Promise<number> => {
        const proc = Bun.spawn(spawnArgv, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
        return await proc.exited;
      };
      return await runHeavy({ ...heavyDeps, spawn }, label, command);
    }

    case "send": {
      const platform = needPos(cmd, rest, 0, "platform");
      const { values } = parseArgs({
        args: rest.slice(1),
        options: {
          to: { type: "string" },
          text: { type: "string" },
          thread: { type: "string" },
          edit: { type: "string" },
        },
        allowPositionals: true,
      });
      const to = need(cmd, values.to, "to");
      const text = need(cmd, values.text, "text");
      const thread = values.thread || undefined;
      const token = (name: string): string => {
        const value = envVar(name);
        if (value === undefined || value === "")
          throw new UsageError(`send: REZONG_${name} is not set`);
        return value;
      };
      if (platform === "slack") {
        const slack = new Slack(fetchHttp, clock, token("SLACK_TOKEN"), envVar("SLACK_COOKIE"));
        const id = await slack.send(to, text, {
          ...(thread !== undefined ? { thread } : {}),
          ...(values.edit !== undefined ? { edit: values.edit } : {}),
        });
        console.log(`SENT ${id}`);
        return 0;
      }
      if (platform === "telegram") {
        const telegram = new Telegram(fetchHttp, clock, token("TELEGRAM_TOKEN"));
        const { chat, topic } = telegramTarget(to, thread);
        const id = await telegram.send(chat, text, {
          ...(topic !== undefined ? { topic } : {}),
          ...(values.edit !== undefined ? { edit: numeric(cmd, "edit", values.edit) } : {}),
        });
        console.log(`SENT ${id}`);
        return 0;
      }
      if (platform === "discord") {
        const discord = new Discord(fetchHttp, clock, token("DISCORD_TOKEN"));
        const id = await discord.send(to, text, {
          ...(values.edit !== undefined ? { edit: values.edit } : {}),
        });
        console.log(`SENT ${id}`);
        return 0;
      }
      throw new UsageError(`send: unknown platform "${platform}"\n${usageOf(cmd)}`);
    }

    case "inbound": {
      const platform = needPos(cmd, rest, 0, "platform");
      if (platform !== "telegram") throw new UsageError(`inbound: only telegram is supported`);
      const { values } = parseArgs({
        args: rest.slice(1),
        options: { loop: { type: "boolean" } },
        allowPositionals: true,
      });
      const token = envVar("TELEGRAM_TOKEN");
      if (token === undefined || token === "") throw new UsageError("inbound: REZONG_TELEGRAM_TOKEN is not set");
      const ownerRaw = envVar("TELEGRAM_OWNER_ID");
      const ownerId = Number(ownerRaw);
      if (ownerRaw === undefined || !Number.isInteger(ownerId))
        throw new UsageError("inbound: REZONG_TELEGRAM_OWNER_ID must be a numeric id");
      const groupRaw = envVar("TELEGRAM_GROUP_ID");
      const topicRaw = envVar("TELEGRAM_TOPIC_ID");
      const gate: TgGate = {
        ownerId,
        ...(groupRaw !== undefined ? { groupChatId: numeric(cmd, "TELEGRAM_GROUP_ID", groupRaw) } : {}),
        ...(topicRaw !== undefined ? { topicId: numeric(cmd, "TELEGRAM_TOPIC_ID", topicRaw) } : {}),
      };
      await mkdir(config.stateDir, { recursive: true });
      await inboundLoop(
        fetchHttp,
        clock,
        token,
        gate,
        join(config.stateDir, "telegram-offset"),
        (line) => console.log(line),
        { once: values.loop !== true },
      );
      return 0;
    }

    case "transcribe": {
      const file = needPos(cmd, rest, 0, "file");
      const template = config.hooks.transcribe;
      if (template === undefined) throw new UsageError("transcribe: hooks.transcribe is not configured");
      const result = await spawnRunner(fill(template, { file }));
      if (result.code !== 0) {
        console.error(`ERROR transcribe failed: ${result.err.trim() || `exit ${result.code}`}`);
        return 1;
      }
      process.stdout.write(result.out);
      return 0;
    }

    default:
      throw new UsageError(`unknown command "${cmd}"`);
  }
};

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`ERROR ${error instanceof Error ? error.message : String(error)}`);
    const parseArgsCode = (error as { code?: unknown }).code;
    if (error instanceof UsageError || (typeof parseArgsCode === "string" && parseArgsCode.startsWith("ERR_PARSE_ARGS")))
      printUsage((line) => console.error(line));
    process.exit(1);
  },
);
