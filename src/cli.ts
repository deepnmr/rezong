#!/usr/bin/env bun
// rezong CLI: parses one subcommand, wires the modules, prints their lines,
// and exits with the documented code (0 ok, 2 verify fail, 3 unverified, 4 hold, 5 review or merge gate, 1 usage/unexpected).

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseCommand } from "./args.ts";
import { configPath, envVar, loadConfig } from "./config.ts";
import { distillLane, distillList } from "./distill.ts";
import { claimDone, closeLane, objectDone, watchLoop, type FlowDeps } from "./flow.ts";
import { heavyStatus, runHeavy, type HeavyDeps } from "./heavy.ts";
import { Herdr } from "./herdr.ts";
import { inboxCommand } from "./inbox.ts";
import { CheckpointConflict, Journal, onTornLine, type ReportKind } from "./journal.ts";
import { adoptLane, launchLane, reopenLane, type LaunchDeps } from "./launch.ts";
import { onlyLoop, runTicks } from "./loop.ts";
import {
  fetchCommand,
  reactCommand,
  replyCommand,
  sendCommand,
  threadCommand,
  threadDoneCommand,
  transcribeCommand,
  type MessengerDeps,
} from "./messenger/commands.ts";
import { inboundCommand } from "./messenger/inbound.ts";
import { canLaunch, deadPanesTick, freshnessTick, guardTick, realHost, type MonitorDeps, type PaneSighting } from "./monitors.ts";
import { bootLines, syncLines, type OpsDeps } from "./ops.ts";
import { claimPartial, parseProgress } from "./partial.ts";
import { pauseLane, resumeLane } from "./pause.ts";
import { Registry } from "./registry.ts";
import { reportLane } from "./relay.ts";
import { MERGE_METHODS, mergeGate, reviewReceipt, VERDICTS, type MergeMethod, type ReviewDeps, type Verdict } from "./review-gate.ts";
import { approveRunbook, listRunbooks } from "./runbooks.ts";
import { tellLane } from "./tell.ts";
import { fetchHttp, realClock, spawnRunner } from "./types.ts";
import { UsageError } from "./usage.ts";
import { Worklog } from "./worklog.ts";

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
  reopen: {
    usage: "reopen <key> [--text TEXT] [--done TEXT] [--dry-run]",
    desc: "open a closed or stopped lane again in a new tab, on its recorded session",
  },
  tell: {
    usage: "tell <key> --text TEXT [--done TEXT]",
    desc: "give an open lane an answer, or a follow-up job with its own done signals",
  },
  "claim-done": {
    usage: "claim-done [<key>] --evidence TEXT [--evidence TEXT ...] | claim-done [<key>] --partial --progress P/N --remaining TEXT [--remaining TEXT ...] [--evidence TEXT ...]",
    desc: "claim a lane done, or with --partial a part of it (key defaults to the lane owning HERDR_PANE_ID)",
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
    desc: "loop every 30 s: pass on new lane reports, announce claims, auto-close ripe lanes, flag failing ones, send partly finished ones on",
  },
  pause: { usage: "pause <key> [--note TEXT]", desc: "deliver /goal pause and verify it on screen" },
  resume: { usage: "resume <key>", desc: "deliver /goal resume and verify it on screen" },
  report: {
    usage: "report [<key>] --kind milestone|partial|blocker|question|halted|done --text TEXT",
    desc: "append a lane report, bump the lane's activity, and give the lead all waiting reports if it is free",
  },
  inbox: {
    usage: "inbox [--flush]",
    desc: "show the reports the lead has not been given; --flush gives them now if the lead is free",
  },
  checkpoint: {
    usage: "checkpoint [<key>] --step ID --result TEXT [--evidence E ...] [--remote-effect R ...]",
    desc: "record one finished step idempotently",
  },
  checkpoints: { usage: "checkpoints <key>", desc: "print the lane's checkpoints as JSON lines" },
  "review-receipt": {
    usage: "review-receipt <owner/repo#n> --sha SHA (--verdict CLEAR|BLOCK | --from FILE) [--by NAME]",
    desc: "record a reviewer's verdict on the reviewed commit of a pull request, if that is still its head",
  },
  "merge-gate": {
    usage: "merge-gate <owner/repo#n> [--merge [--method merge|squash|rebase]]",
    desc: "pass a pull request whose head has a CLEAR and green checks; --merge merges exactly that commit",
  },
  worklog: {
    usage: "worklog add <title> --source S | note <id> --text T | close <id> --result R | list [--open] | find <text>",
    desc: "event-sourced worklog; entries print as JSON lines",
  },
  distill: {
    usage: "distill | distill <key> [--write | --drop]",
    desc: "list closed lanes nobody has learned from yet; with a key, print or write its runbook candidate",
  },
  runbook: {
    usage: "runbook list [<key>] | approve --from KEY [--from KEY ...] --file FILE --by NAME [--name N] [--days D]",
    desc: "approve a runbook the lead wrote from proven lanes, or list the approved ones (of a lane name's family)",
  },
  sync: {
    usage: "sync [--all] [--write]",
    desc: "print the lane table and registry/herdr drift; --all adds closed lanes, --write records session ids",
  },
  boot: { usage: "boot", desc: "read-only state summary after a restart" },
  freshness: { usage: "freshness [--loop MIN]", desc: "nudge quiet lanes, name stuck and silent ones, and post lane reports" },
  "dead-panes": { usage: "dead-panes [--loop MIN]", desc: "report panes that look dead twice in a row, and panes nobody can identify" },
  guard: { usage: "guard [--loop MIN]", desc: "watch host load, memory, disk and pane count" },
  "can-launch": { usage: "can-launch", desc: "exit 0 CAN_LAUNCH or 4 HOLD per the guard thresholds" },
  heavy: {
    usage: "heavy --status | heavy <label> -- <cmd...>",
    desc: "run a command under the heavy slot/load gate",
  },
  send: {
    usage: "send <slack|telegram|discord> --to TARGET --text T [--thread REF] [--edit ID] [--literal] [--file PATH (slack)]",
    desc: "send or edit a messenger message, or upload a file to Slack; prints SENT <id>",
  },
  reply: {
    usage: "reply --thread REF --text T [--quote ID (telegram, discord)] [--literal]",
    desc: "answer where a thread ref points, on any platform; prints SENT <id>",
  },
  "thread-done": {
    usage: "thread-done --thread REF --text T [--literal]",
    desc: "post the last text of a job and mark its thread as finished; prints SENT <id>, then THREAD_DONE or MARK_FAIL",
  },
  react: {
    usage: "react <slack|telegram|discord> --to TARGET --message ID [--thread REF] [--remove]",
    desc: "put the eyes reaction on a message to show it was seen, or take it off; prints REACTED or UNREACTED <id>",
  },
  thread: {
    usage: "thread <telegram|discord> <create|rename|close|reopen> --to TARGET [--thread REF] [--name N]",
    desc: "open, rename, close or reopen a job's thread; prints THREAD <action> <ref>",
  },
  inbound: {
    usage: "inbound <telegram|slack|discord> [--loop]",
    desc: "print what the owners write, one line per message; the position is kept in <stateDir>",
  },
  transcribe: {
    usage: "transcribe <file> | transcribe --telegram FILE_ID",
    desc: "run hooks.transcribe on a file or a Telegram voice message and print its text",
  },
  fetch: {
    usage: "fetch --telegram FILE_ID",
    desc: "save a photo, document or video of a Telegram message (file=) and print FETCHED <path>",
  },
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
  if (value.trim() === "") throw new UsageError(`${cmd}: --${name} is blank\n${usageOf(cmd)}`);
  return value;
};

const needPos = (cmd: string, positionals: readonly string[], at: number, name: string): string => {
  const value = positionals[at];
  if (value === undefined || value.trim() === "") throw new UsageError(`${cmd}: <${name}> is required\n${usageOf(cmd)}`);
  return value;
};

const numeric = (cmd: string, name: string, raw: string): number => {
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new UsageError(`${cmd}: --${name} must be numeric, got "${raw}"`);
  return value;
};

/** Every value of an option that may be given several times; a blank one is mostly a shell mistake. */
const filled = (cmd: string, values: readonly string[] | undefined, name: string): string[] => {
  if (values === undefined) throw new UsageError(`${cmd}: --${name} is required\n${usageOf(cmd)}`);
  if (values.some((value) => value.trim() === "")) throw new UsageError(`${cmd}: --${name} is blank\n${usageOf(cmd)}`);
  return values.map((value) => value.trim());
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

const REPORT_KINDS: readonly string[] = ["milestone", "partial", "blocker", "question", "halted", "done"];

const main = async (argv: string[]): Promise<number> => {
  const cmd = argv[0];
  const rest = argv.slice(1);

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
  const launchDeps: LaunchDeps = { config, herdr, registry, run: spawnRunner, clock, cliPath };
  const flowDeps: FlowDeps = { config, herdr, registry, journal, clock, run: spawnRunner, host };
  const monitorDeps: MonitorDeps = { config, herdr, registry, journal, clock, run: spawnRunner, host };
  const reviewDeps: ReviewDeps = { stateDir: config.stateDir, defaultCwd: config.defaultCwd, registry, run: spawnRunner, clock };
  const heavyDeps: HeavyDeps = { config, clock, host };
  const opsDeps: OpsDeps = {
    config,
    herdr,
    registry,
    journal,
    run: spawnRunner,
    clock,
    configPath: resolve(configPath()),
  };

  const callerPane = process.env["HERDR_PANE_ID"];

  const outputIsForTheLead = cmd === "watch" || cmd === "freshness" || cmd === "boot";
  onTornLine((line) => (outputIsForTheLead ? console.log(line) : console.error(line)));

  const messengerDeps: MessengerDeps = {
    http: fetchHttp,
    clock,
    run: spawnRunner,
    env: envVar,
    print: (line) => console.log(line),
    usage: usageOf(cmd),
    stateDir: config.stateDir,
  };

  const loopMinutes = async (loop: string | undefined, tick: () => Promise<string[]>): Promise<void> => {
    if (loop === undefined) {
      print(await tick());
      return;
    }
    const minutes = Number(loop);
    if (!Number.isFinite(minutes) || minutes <= 0) throw new UsageError(`${cmd}: --loop takes minutes > 0`);
    onlyLoop(config.stateDir, cmd);
    await runTicks(clock, minutes * 60_000, cmd, tick, (line) => console.log(line));
  };

  switch (cmd) {
    case "launch": {
      const { values, positionals } = parseCommand({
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
      const { values, positionals } = parseCommand({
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

    case "reopen": {
      const { values, positionals } = parseCommand({
        args: rest,
        options: { text: { type: "string" }, done: { type: "string" }, "dry-run": { type: "boolean" } },
        allowPositionals: true,
      });
      const result = await reopenLane(launchDeps, {
        key: needPos(cmd, positionals, 0, "key"),
        ...(values.text !== undefined ? { text: need(cmd, values.text, "text") } : {}),
        ...(values.done !== undefined ? { done: values.done } : {}),
        ...(values["dry-run"] === true ? { dryRun: true } : {}),
      });
      return emit(result);
    }

    case "tell": {
      const { values, positionals } = parseCommand({
        args: rest,
        options: { text: { type: "string" }, done: { type: "string" } },
        allowPositionals: true,
      });
      const key = needPos(cmd, positionals, 0, "key");
      return emit(await tellLane(flowDeps, key, need(cmd, values.text, "text"), values.done));
    }

    case "claim-done": {
      const { values, positionals } = parseCommand({
        args: rest,
        options: {
          evidence: { type: "string", multiple: true },
          partial: { type: "boolean" },
          progress: { type: "string" },
          remaining: { type: "string", multiple: true },
        },
        allowPositionals: true,
      });
      if (values.partial === true) {
        const progress = parseProgress(need(cmd, values.progress, "progress"));
        if (typeof progress === "string") throw new UsageError(`${cmd}: --progress ${progress}`);
        const remaining = filled(cmd, values.remaining, "remaining");
        const evidence = values.evidence && filled(cmd, values.evidence, "evidence").join("; ");
        const given = { progress, remaining, ...(evidence !== undefined ? { evidence } : {}) };
        return emit(await claimPartial(flowDeps, positionals[0], given, callerPane));
      }
      if (values.progress !== undefined || values.remaining !== undefined)
        throw new UsageError(`${cmd}: --progress and --remaining belong to --partial\n${usageOf(cmd)}`);
      const evidence = filled(cmd, values.evidence, "evidence").join("; ");
      const result = await claimDone(flowDeps, positionals[0], evidence, callerPane);
      return emit(result);
    }

    case "object-done": {
      const { values, positionals } = parseCommand({
        args: rest,
        options: { reason: { type: "string", multiple: true } },
        allowPositionals: true,
      });
      const key = needPos(cmd, positionals, 0, "key");
      const result = await objectDone(flowDeps, key, filled(cmd, values.reason, "reason").join("; "));
      return emit(result);
    }

    case "close": {
      const { values, positionals } = parseCommand({
        args: rest,
        options: { note: { type: "string" } },
        allowPositionals: true,
      });
      const result = await closeLane(flowDeps, needPos(cmd, positionals, 0, "key"), values.note);
      return emit(result);
    }

    case "watch":
      onlyLoop(config.stateDir, cmd);
      return watchLoop(flowDeps);

    case "pause": {
      const { values, positionals } = parseCommand({
        args: rest,
        options: { note: { type: "string" } },
        allowPositionals: true,
      });
      const result = await pauseLane(flowDeps, needPos(cmd, positionals, 0, "key"), values.note);
      return emit(result);
    }

    case "resume": {
      const { positionals } = parseCommand({ args: rest, options: {}, allowPositionals: true });
      const result = await resumeLane(flowDeps, needPos(cmd, positionals, 0, "key"));
      return emit(result);
    }

    case "report": {
      const { values, positionals } = parseCommand({
        args: rest,
        options: { kind: { type: "string" }, text: { type: "string" } },
        allowPositionals: true,
      });
      const kind = need(cmd, values.kind, "kind");
      if (!REPORT_KINDS.includes(kind))
        throw new UsageError(`${cmd}: --kind must be one of ${REPORT_KINDS.join("|")}`);
      const text = need(cmd, values.text, "text");
      const lane = await registry.find(positionals[0], callerPane);
      if (typeof lane === "string") return emit({ lines: [`REPORT_REFUSED ${lane}`], code: 1 });
      print(await reportLane(flowDeps, lane.key, kind as ReportKind, text));
      return 0;
    }

    case "inbox": {
      const { values } = parseCommand({ args: rest, options: { flush: { type: "boolean" } } });
      const callerPane = process.env["HERDR_PANE_ID"];
      return await inboxCommand(flowDeps, (line) => console.log(line), { flush: values.flush === true, callerPane });
    }

    case "checkpoint": {
      const { values, positionals } = parseCommand({
        args: rest,
        options: {
          step: { type: "string" },
          result: { type: "string" },
          evidence: { type: "string", multiple: true },
          "remote-effect": { type: "string", multiple: true },
        },
        allowPositionals: true,
      });
      if (positionals.length > 1)
        throw new UsageError(
          `${cmd}: unexpected "${positionals[1]}": give --evidence and --remote-effect once for each entry\n${usageOf(cmd)}`,
        );
      const step = need(cmd, values.step, "step");
      const lane = await registry.find(positionals[0], callerPane);
      if (typeof lane === "string") return emit({ lines: [`CHECKPOINT_REFUSED ${lane}`], code: 1 });
      try {
        const outcome = await journal.checkpoint(
          lane.key,
          {
            step,
            result: need(cmd, values.result, "result"),
            evidence: values.evidence ? filled(cmd, values.evidence, "evidence") : [],
            remoteEffects: values["remote-effect"] ? filled(cmd, values["remote-effect"], "remote-effect") : [],
          },
          clock.now(),
        );
        console.log(`CHECKPOINT ${lane.key} ${step} ${outcome}`);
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
      const { positionals } = parseCommand({ args: rest, options: {}, allowPositionals: true });
      const key = needPos(cmd, positionals, 0, "key");
      for (const item of await journal.checkpoints(key)) console.log(JSON.stringify(item));
      return 0;
    }

    case "review-receipt": {
      const { values, positionals } = parseCommand({
        args: rest,
        options: {
          sha: { type: "string" },
          verdict: { type: "string" },
          from: { type: "string" },
          by: { type: "string" },
        },
        allowPositionals: true,
      });
      const { from } = values;
      const verdict = values.verdict as Verdict | undefined;
      if ((verdict === undefined) === (from === undefined))
        throw new UsageError(`${cmd}: give either --verdict or --from\n${usageOf(cmd)}`);
      if (verdict !== undefined && !VERDICTS.includes(verdict))
        throw new UsageError(`${cmd}: --verdict must be CLEAR or BLOCK`);
      const input = {
        pull: needPos(cmd, positionals, 0, "owner/repo#n"),
        sha: need(cmd, values.sha, "sha"),
        ...(values.by !== undefined ? { by: values.by } : {}),
        ...(verdict !== undefined ? { verdict } : { from: need(cmd, from, "from") }),
      };
      return emit(await reviewReceipt(reviewDeps, input, process.env["HERDR_PANE_ID"]));
    }

    case "merge-gate": {
      const { values, positionals } = parseCommand({
        args: rest,
        options: { merge: { type: "boolean" }, method: { type: "string" } },
        allowPositionals: true,
      });
      const method = (values.method ?? "allowed") as MergeMethod | "allowed";
      if (values.method !== undefined && !MERGE_METHODS.includes(values.method as MergeMethod))
        throw new UsageError(`${cmd}: --method must be one of ${MERGE_METHODS.join("|")}`);
      if (values.method !== undefined && values.merge !== true)
        throw new UsageError(`${cmd}: --method goes with --merge`);
      const pull = needPos(cmd, positionals, 0, "owner/repo#n");
      return emit(await mergeGate(reviewDeps, { pull, ...(values.merge === true ? { method } : {}) }));
    }

    case "worklog": {
      const sub = rest[0];
      const subRest = rest.slice(1);
      if (sub === "add") {
        const { values, positionals } = parseCommand({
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
        const { values, positionals } = parseCommand({ args: subRest, options, allowPositionals: true });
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
        const { values } = parseCommand({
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

    case "distill": {
      const { values, positionals } = parseCommand({
        args: rest,
        options: { write: { type: "boolean" }, drop: { type: "boolean" } },
        allowPositionals: true,
      });
      const [key] = positionals;
      if (values.write === true && values.drop === true) throw new UsageError("distill: --write or --drop, not both");
      if (key !== undefined) return emit(await distillLane(flowDeps, key, values));
      if (values.write === true || values.drop === true) needPos(cmd, positionals, 0, "key");
      return emit(await distillList(flowDeps));
    }

    case "runbook": {
      const [sub, ...subRest] = rest;
      if (sub === "list") {
        const { positionals } = parseCommand({ args: subRest, options: {}, allowPositionals: true });
        print(await listRunbooks(flowDeps, positionals[0]));
        return 0;
      }
      if (sub !== "approve") throw new UsageError(`runbook: unknown subcommand "${sub ?? ""}"\n${usageOf(cmd)}`);
      const { values } = parseCommand({
        args: subRest,
        options: {
          from: { type: "string", multiple: true },
          file: { type: "string" },
          by: { type: "string" },
          name: { type: "string" },
          days: { type: "string" },
        },
      });
      const from = values.from?.filter(Boolean) ?? [];
      need(cmd, from[0], "from");
      const callerPane = process.env["HERDR_PANE_ID"];
      const result = await approveRunbook(flowDeps, {
        from,
        file: need(cmd, values.file, "file"),
        by: need(cmd, values.by, "by"),
        ...(values.name !== undefined ? { name: values.name } : {}),
        ...(values.days !== undefined ? { days: numeric(cmd, "days", values.days) } : {}),
        ...(callerPane !== undefined ? { callerPane } : {}),
      });
      return emit(result);
    }

    case "sync": {
      const { values } = parseCommand({ args: rest, options: { all: { type: "boolean" }, write: { type: "boolean" } } });
      print(await syncLines(opsDeps, { all: values.all === true, write: values.write === true }));
      return 0;
    }

    case "boot": {
      const { lines, code } = await bootLines(opsDeps);
      print(lines);
      return code;
    }

    case "freshness": {
      const { values } = parseCommand({ args: rest, options: { loop: { type: "string" } }, allowPositionals: true });
      await loopMinutes(values.loop, () => freshnessTick(monitorDeps));
      return 0;
    }

    case "dead-panes": {
      const { values } = parseCommand({ args: rest, options: { loop: { type: "string" } }, allowPositionals: true });
      const sightings = new Map<string, PaneSighting>();
      await loopMinutes(values.loop, () => deadPanesTick(monitorDeps, sightings));
      return 0;
    }

    case "guard": {
      const { values } = parseCommand({ args: rest, options: { loop: { type: "string" } }, allowPositionals: true });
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

    case "send":
      return await sendCommand(messengerDeps, rest);

    case "reply":
      return await replyCommand(messengerDeps, rest);

    case "thread-done":
      return await threadDoneCommand(messengerDeps, rest);

    case "react":
      return await reactCommand(messengerDeps, rest);

    case "thread":
      return await threadCommand(messengerDeps, rest);

    case "inbound":
      return await inboundCommand(messengerDeps, rest, config.inbound);

    case "transcribe":
      return await transcribeCommand(messengerDeps, rest, config.hooks.transcribe);

    case "fetch":
      return await fetchCommand(messengerDeps, rest);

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
