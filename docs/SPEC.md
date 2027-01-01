# Rezong specification

Rezong turns one coding-agent session (the lead) into an always-on messenger agent. The owner talks to one
bot on Slack, Telegram or Discord. The lead does small things itself and hands longer jobs to a lane: a numaru (`nmr`)
session in its own herdr tab. Rezong tracks every lane in a registry and closes a lane only after its done signals read back
live. This document is the complete behavioral contract; the code and tests follow it.

This is an original implementation (MIT). It is feature-inspired by the dori concept but written from
scratch against the herdr CLI and numaru session formats documented below.

## Platform

- Bun >= 1.5, TypeScript, no runtime dependencies.
- External programs: `herdr` (sessions live in it), `gh` (merged/closed signals, review and merge gate), `npm` (published signal),
  `git` (unpushed work and worktrees at closing),
  `nmr` (the default agent). All invoked as argv arrays, never shell strings.
- The runner never throws for a program it cannot start: 127 = missing, 126 = not runnable, 124 = stopped after
  its time limit together with everything it started.
- Every module takes its process runner, clock and HTTP as arguments so tests run without processes,
  time or network (see `test/fakes.ts`).

## Config

`~/.rezong/config.json`, overridden by `REZONG_CONFIG`. Every field optional; unknown fields are ignored
(forward/backward compatibility). `REZONG_STATE_DIR` and `REZONG_LEAD_PANE` override the file. Each
`REZONG_*` variable falls back to the same name with the `DORI_*` prefix. When `~/.dori/config.json` exists
and `~/.rezong` holds neither `config.json` nor `state`, that file is used and `stateDir` defaults to
`~/.dori/state`.

| key | default | meaning |
|---|---|---|
| stateDir | `~/.rezong/state` | registry and journals |
| laneWorkspace | `""` | herdr workspace id for new lane tabs ("" = herdr's default placement) |
| workspaces | `[]` | restrict sweeps (`sync`, `freshness`, `dead-panes`) to these workspace ids; empty = all |
| ignorePanes | `[]` | pane ids sweeps never touch |
| leadPane | `""` | the lead's own pane id; lanes are told to report here |
| defaultCwd | home | where lanes start when `--cwd` is not given |
| runbooksDir | `""` | folder of the approved runbooks ("" = `<stateDir>/runbooks`) |
| agentCommand | `["nmr","--model","{model}","{prompt}"]` | argv template; `{model}` and `{prompt}` are replaced as whole arguments |
| reopenCommand | `["nmr","--session","{session}","{prompt}"]` | argv template of `reopen`; also takes `{model}`. Flags added to `agentCommand` belong here too |
| defaultModel | `"anthropic/claude-fable-5"` | used when `launch --model` is absent |
| launchKeywords | `"ulw set goal and work"` | prepended to the lane prompt |
| startupWaitSeconds | `180` | how long `launch` waits for a ready agent and an active goal |
| sessionsDir | `~/.numaru/agent/sessions` | numaru session store, for the goal check and session ids |
| nudgeAfterMin / postAfterMin | `10` / `20` | freshness thresholds; the second nudge and `SILENT` come after 2 and 4 times nudgeAfterMin |
| closeAfterMin | `5` | minutes between a done claim and the automatic close in `watch` |
| continueMax | `2` | how often `watch` sends a lane on after a partial claim, per piece of work |
| continueMaxHours | `3` | no automatic continuation later than this after the work began |
| heavySlots | `2` | concurrent `heavy` jobs |
| heavyMaxLoad | `80` | no new heavy job above this 1-minute load |
| deadPanePatterns | `["has stopped","no suitable jobs"]` | screen substrings that mark a dead agent pane, in any letter case |
| guard | `{loadAlert:150, loadOk:80, memFreeMinPct:20, diskFreeMinGb:50, panesMax:20}` | host thresholds |
| inbound | no owners | per platform (`telegram`, `slack`, `discord`) `{owners: [...], channels: [...]}`: whose messages `inbound` prints, and from where |
| hooks | `{}` | `threadReply`, `threadDone`, `transcribe`: argv templates: `{thread}`, `{text}`, `{key}` in the first two, `{file}` in `transcribe` |

`~` and `~/` expand to the home directory in `stateDir`, `defaultCwd`, `sessionsDir`, `runbooksDir`.
A malformed config file is a hard error (`ConfigError`), a missing one uses the defaults.
Values of the wrong type fall back to the default for that key.

`inbound` ids are strings or whole numbers, a single one or a list. A list with anything else in it, or a number too
large for JSON to carry exactly (Discord ids: write them as strings), counts as not given. `inbound <platform>` refuses
to start (exit 1, no request) without an owner, with an owner that is not a user id of the platform, or with a channel
that is not an id or full ref of it. For Telegram no channels means every chat of the owners, and a channel may be a
topic, `<chat>/<topic>`. `REZONG_TELEGRAM_OWNER_ID` wins over the owners of the file, `REZONG_TELEGRAM_GROUP_ID` and
`REZONG_TELEGRAM_TOPIC_ID` over its channels.

## herdr adapter (`src/herdr.ts`)

All calls are `herdr <args>` through the runner; stdout is JSON `{"id":..., "result":{...}}`.
A nonzero exit or unparsable output throws `HerdrError` with the argv and stderr.

- `panes()` -> `herdr pane list` -> `result.panes[]`: `{pane_id, workspace_id, agent?, agent_status?}`.
- `agents()` -> `herdr agent list` -> `result.agents[]`: `{pane_id, tab_id, workspace_id, agent, agent_status, cwd, terminal_title}`.
- `read(paneId, lines, {unwrapped?})` -> `herdr pane read <id> --lines <n>` -> the plain screen text; return the last `lines` non-empty-trimmed-right lines joined. `unwrapped` adds `--source recent-unwrapped`, which joins the rows of a line cut at the width of the pane.
- `tabCreate({workspaceId?, cwd, label, env})` -> `herdr tab create --no-focus --cwd <cwd> --label <label> [--workspace <id>] [--env K=V ...]` -> `{tabId: result.tab_id, paneId: result.root_pane.pane_id}`.
- `run(paneId, argv)` -> `herdr pane run <id> <argv...>`: starts the agent in the tab's pane.
- `prompt(paneId, text, timeoutMs)` -> `herdr agent prompt <id> <text> --wait --until idle --until working --until blocked --until done --timeout <ms>`; returns the observed state string, or `"unconfirmed"` on timeout (exit nonzero whose stderr mentions timeout), rethrows otherwise. This is the ONE delivery path for text to an agent. herdr refuses `agent prompt` with the error code `agent_not_ready`, before any input is sent, for agents it does not recognise as ready, which includes every numaru lane. Only on that code, and only while `agent list` shows a numaru agent as `idle`, `working` or `done` and `pane process-info` shows a foreground process group other than the shell's that holds `nmr`, the text (control characters and newlines turned into spaces) is typed with `herdr pane send-text`, followed after 400 ms and a repeat of both checks by `send-keys Enter`. The status is then read again, up to 10 times 500 ms apart: `working` is returned when the agent was not `working` right before Enter and is now, else `"unconfirmed"`. An agent that was already working therefore always gives `"unconfirmed"`: its status cannot show that the text arrived. In any other state (a shell would run the text, a `blocked` agent would take it as an answer) nothing is typed and the error is rethrown; if that state appears after typing, only `Enter` is withheld and a "not submitted" error is thrown.
- `agentPid(paneId)` -> the pid of `nmr` among the foreground processes of `herdr pane process-info --pane <id>`.
- `waitAgent(paneId, states, timeoutMs)` -> `herdr agent wait <id> --until s... --timeout ms` -> state or `"unconfirmed"`.
- `sendKeys(paneId, keys)` -> `herdr pane send-keys <id> <keys>` (used for `escape` to stop a running turn after a verified pause, and for `Enter` in the fallback of `prompt`).
- `tabClose(tabId)` -> `herdr tab close <id>`; `paneClose(paneId)` -> `herdr pane close <id>`.
- `agentStatus(paneId)`: from `agents()`; `undefined` when the pane has no agent entry.

Statuses herdr reports: `idle | working | blocked | done | unknown`. numaru reports idle/working/blocked
itself over the herdr socket; `done` and `unknown` come from herdr's own lifecycle view.

## Registry (`src/registry.ts`)

One JSON file per lane: `<stateDir>/lanes/<key>.json`, written atomically (tmp + rename). Keys match
`/^[a-z0-9][a-z0-9-]{0,63}$/` and must not be `lead`.

```ts
type Receipt = {
  at: string; checks: { signal: string; ok: boolean; detail: string }[];
  tab: "closed" | "gone" | "open"; tabCloseError?: string;   // open: closing it failed
  note?: string; hookError?: string;
};
type Lane = {
  key: string; title: string; thread?: string;      // messenger thread ref (see Messengers)
  brief: string; done: string;                      // brief path and done-signal text
  cwd: string; model: string;
  pane: string; tab: string;                        // herdr ids
  session?: string;                                 // numaru session id
  openedAt: string;                                 // ISO
  status: "working" | "paused" | "done-claimed" | "partial-claimed" | "not-done" | "closed";
  pausedFrom?: "working" | "not-done" | "partial-claimed";
  claim?: { at: string; evidence: string };
  partial?: {                                       // the last partial claim
    at: string; progress: { done: number; total: number }; remaining: string[]; evidence?: string;
    announced?: boolean; waiting?: boolean;         // watch has printed it; ... that the host is full
    held?: string;                                  // why watch left it to the lead
  };
  continued?: {                                     // what watch sent for the present work
    claimAt: string; at: string; progress: { done: number; total: number }; remaining: string[]; text: string;
    delivery?: "delivered" | "unconfirmed" | "failed"; // absent: being sent, or its sender died
  }[];
  workSince?: string;                               // when the present work began, if later than openedAt
  pauseAsked?: string;                              // a pause that is not confirmed yet
  receipt?: Receipt;                                // of the last close
  objection?: { at: string; reason: string };
  lastActivityAt: number;                           // ms; set by launch, report, resume, an agent seen working
  lastNudgeAt?: number; lastPostedReportAt?: number; lastNoReportAt?: number;
  claimAnnounced?: boolean;                         // watch has announced the current claim
  nudges?: number;                                  // since the last sign of life before lastNudgeAt
  silentToldAt?: number;                            // when freshness gave it to the lead
  blocked?: { since: number; told: boolean };       // the agent stands at a prompt; the lead was told
  toldAt?: number;                                  // when tell last sent it something
  pausedWork?: number;                              // freshness ticks in a row that saw it work while paused
  history: { at: string; status: Lane["status"]; note?: string }[];
};
```

API: `write(lane)` (whole lane, for a new one), `update(key, change) -> Lane | null`,
`read(key) -> Lane | null`, `list() -> Lane[]` (sorted by key), `scan() -> {lanes, unreadable}`, `remove(key)`.
Null means that there is no such lane. A lane file that is there but holds no lane is an error naming it
(`lane <key> is unreadable: <path>: <why>`) in every command about that lane; `launch` and `adopt` never write over it.
`list` leaves it out; `sync`, `boot` (exit 1) and `watch` (once) print `LANE_UNREADABLE <key> <why>`.
Status changes always append to `history`.

Several processes change lanes at once (the lane itself, `watch`, `freshness`, the lead). Every change to a
registered lane goes through `update`: it takes `<stateDir>/lanes/<key>.lock` (created exclusively, holding
host, pid and a counter), reads the lane again, applies the synchronous `change`, writes and unlocks; `change`
returns null to leave the lane alone. A lock whose process is dead, or older than 10 s, is taken over; one
that stays held for 15 s is an error. Nothing slow (prompts, signal checks, hooks) happens under the lock, so
callers decide inside `change` on the fresh lane, never on a copy read earlier.
`session` is recorded by `launch` at `STARTUP_OK`, by `adopt` when it can be found, by `sync --write`, and by
`close` together with status `closed`, before the tab goes. `receipt` follows once the tab is dealt with.

## Journals (`src/journal.ts`)

- Every `.jsonl` file: a new entry begins on a line of its own, also after a line whose writer died in the middle.
  A line that cannot be read is left out and told of as `TORN_LINE <file>:<line>`, once per process: in the output of
  `watch`, `freshness` and `boot`, on stderr of the other commands. (`reviews.jsonl` is stricter, see Review.)
- Reports: `<stateDir>/lanes/<key>.reports.jsonl`, lines `{at, kind, text}` with
  `kind: milestone|partial|blocker|question|halted|done`. `report(key, kind, text)` appends (fsync) and returns
  the display line `[REPORT] <key> | <kind> | <text>`; it also bumps the lane's `lastActivityAt` when
  the lane exists.
- The commands `report [<key>]` and `checkpoint [<key>]` refuse a key that is not registered (`REPORT_REFUSED` /
  `CHECKPOINT_REFUSED <key> unknown lane`, exit 1), because nobody would ever read what they wrote. Without a key
  they mean the open lane of the caller's pane, like `claim-done`.
- Lead inbox (`src/inbox.ts`): the reports the lead has not been given. They stay in the journals;
  `<stateDir>/watch-reports.json` counts per lane how many the lead has, whichever way they went, so no report comes
  both as a text and as a `REPORT` line. Lanes that were closed before anyone looked are skipped, except for a report
  made after that. One process at a time gives reports out (an exclusive SQLite transaction on `<stateDir>/inbox.lock`,
  gone with its process; another one tries for 2 s and then leaves it to the holder).
  - Every kind is treated alike, `question` and `blocker` too. The `report` command, after recording, and `watch`, on every
    tick, look at the agent status of `leadPane`. `idle` or `done`, with an empty input (below): all that waits goes
    into the pane as one line, oldest first, `[REPORT] <key> | <kind> | <text>` one after the other (up to about 20,000
    characters, the rest next time), and `INBOX_SENT <pane> reports=<n> delivery=<outcome>` is printed. `working` or
    `blocked`: it waits, and `report` prints `INBOX_WAITING <pane> reports=<n> lead=busy`.
  - A free lead's screen is read first (`src/input-line.ts`): the input is what stands between the last two `─` rules
    (numaru) or behind the last prompt sign (`>`, `❯`, `›`, `»`) near the end of the screen. When it holds text
    (`lead=typing`), or no input can be made out (`lead=unclear`), nothing is typed, since the report would be joined to
    what the owner is writing, and the reports wait.
  - `delivery=unconfirmed` (the lead was not seen going to work) counts as given, unless the screen read after it shows
    text in the input: then Enter did not take, `PROMPT_FAIL <pane> <why>` is printed and the reports still wait.
  - The count is written after the text is out, so what fails (`PROMPT_FAIL <pane> <error>`) or dies on the way is
    still first in line. A crash between the two repeats a text, never loses one. Before the text the file is
    written once unchanged: if that fails, nothing is sent. `report` keeps exit 0 in every case: the report is recorded.
  - `watch` prints `REPORT <key> | <kind> | <text>`, one line each, instead of sending: when `leadPane` is empty, for a lane
    whose pane is the lead's own, and once the delivery failed, the pane showed no agent (`lead=away`) or its
    input was not empty (`typing`, `unclear`) on three ticks in a row; until a delivery works
    again, later reports are then printed on the first such tick.
  - `inbox` prints `INBOX <key> | <kind> | <at> | <text>` for each waiting report and `INBOX_WAITING <pane|-> reports=<n>
    lead=<free|busy|typing|unclear|away|none>`, or `INBOX_EMPTY`, and changes nothing. `inbox --flush` gives them out now: called from
    `leadPane` it prints them as `REPORT` lines, as the lead is at work while it runs a command; from elsewhere as `report`
    does. Exit 3 when reports still wait after it.
- `redact(text, {home, ids})` (`src/relay.ts`) runs over the `{text}` of `hooks.threadReply` and
  `hooks.threadDone`: the home folder and absolute local paths (`/home/...`, `/tmp/...`, `~/...`,
  `file://...`, `C:\...`) become `[path]`, herdr pane and tab ids `[pane]`. Web addresses, repository names
  and relative paths stay. The files under `stateDir` and the lines for the lead keep the full text.
- Line filter (`src/secret-scan.ts`): a line that holds a secret (known token forms, `password=...`, a generated
  value, a whole private key block), an email address, a phone number, a long number used as an id (12 digits or
  more, a payment card, a Slack message id), or that reads like an order to an agent ("ignore previous
  instructions", a role mark) is dropped whole. Only the number of dropped lines per kind (`secret`, `email`,
  `phone`, `id`, `instruction`) is kept, never what they said. Commit ids, checksums, versions, `git@host:repo` and
  `password=$NAME` pass. It is a net, not a proof. It runs over the `{text}` of `hooks.threadReply` before `redact`,
  which then ends with a line `[2 lines left out: 1 secret, 1 email]`, and over everything "Runbooks" writes.
- Checkpoints: `<stateDir>/lanes/<key>.checkpoints.jsonl`, lines
  `{at, step, result, evidence: string[], remoteEffects: string[]}`. `checkpoint(...)` is idempotent:
  a line whose `step` already exists is accepted silently when `result`, `evidence` and `remoteEffects` are identical
  and refused (`CheckpointConflict`, exit 1, nothing written) otherwise. So is a remote effect that another step of the
  lane has recorded in the same words: each is named so that it is told apart (commit, address, id). The command
  also refuses a blank entry and arguments left over after the key, as in `--remote-effect A B`.
  `checkpoints(key)` lists them.
- Worklog: `<stateDir>/worklog.jsonl`, lines are events
  `{at, op: "add"|"note"|"close", id, title?, source?, text?, result?}`; the current view folds the
  events. Ids are 8 hex chars from a counter+time hash. `worklogAdd(title, source)`,
  `worklogNote(id, text)`, `worklogClose(id, result)`, `worklogList(openOnly)`,
  `worklogFind(substr)`.

## The lane's report file (`src/lane-report.ts`)

Before each claim a lane writes what it did as one JSON object to `<stateDir>/reports/<key>.json`; the footer of
its brief names the path and the shape. `report.json` beside a `file` signal of the lane's done text is read too
(or the signal's own file when that is its name); of several valid ones the newest counts.

| field | |
|---|---|
| `lane` | the lane's key; a report of another lane, in a folder both use, is not taken |
| `status` | `done`, `partial` or `blocked` |
| `summary` | what was done |
| `notDone` | list of texts, empty when nothing is left |
| `externalEffects` | `true` when anything outside the lane's own files was changed (pushed, sent, published, paid, deleted) |
| `risks`, `pitfalls`, `ownerDecisions` | lists of texts, may be missing |
| `runbook` | optional list of steps worth keeping for the next job of this kind |

`readLaneReport(lane, stateDir)` returns `{path, writtenAt, report}` or `{problem}`. A missing or wrong required
field makes the whole report unusable; nothing is guessed. The done signals stay the only proof for a close.

## Done signals (`src/signals.ts`)

The lane's `done` text is a list of signals separated by `" and "`, counted only outside quotes (`'…'`, `"…"`,
`\x`) and brackets (`()`, `[]`, `{}`); an unclosed one is a syntax error (`src/words.ts`). Quotes group words as
in a shell and are not part of them. Each signal is one of:

| form | verified by |
|---|---|
| `merged <owner>/<repo>#<n>` or `merged https://github.com/<owner>/<repo>/pull/<n>` | `gh pr view <n> --repo <owner>/<repo> --json state,mergeCommit,headRefOid` -> state MERGED with a merge commit; the detail is `MERGED <sha>` |
| `closed <owner>/<repo>#<n>` or `closed https://github.com/<owner>/<repo>/issues/<n>` | `gh issue view <n> --repo <owner>/<repo> --json state` -> state CLOSED |
| `published <name>@<version>`, name also `@scope/name` | `npm view <name>@<version> version` -> prints exactly the version |
| `file <path> [sha256=<hex>] [json:<field>=<value> ...]` | the file exists, has that checksum, and each JSON field (dots for depth, numbers for list places) has that value; a relative path starts from the lane's `cwd`, `~` is the home folder |
| `url <http(s) address> [status] ["body pattern"]` | GET answers with the status (default 200) and the body matches the regular expression; no connection is a failed check |
| `cmd <program> [argument ...]` | the argv, run without a shell in the lane's `cwd`, exits 0 within 120 s |

What only a shell acts on in an unquoted `cmd` (pipes, redirections, `&&`, variables, globs, `~`, `A=1` in front)
is a syntax error that points to `cmd sh -c '<command line>'`. A failed `cmd` shows its exit code and the last
300 characters of its output. `gh`, `npm` and `url` have 60 s.

`parseDone(text)` returns the signals or the list of syntax errors. `verify(signals, {run, cwd, exists?, http?,
home?})` runs every check live and returns `{signal, ok, detail, head?}[]` (`head`: the last commit of a merged
pull request); nothing is cached, and a check that throws is a failed check.

## Launch (`src/launch.ts`)

`launch <key> --title T --brief FILE --done TEXT [--thread REF] [--model M] [--cwd DIR] [--dry-run]`

1. Refuse, before anything is written or opened, a registered key or an unreadable lane file of that name, a missing
   brief file, done-syntax errors, and a `--cwd` (or `defaultCwd`) that is no folder; with `--dry-run` too.
2. Assemble the lane brief at `<stateDir>/lanes/<key>.brief.md`: the owner's brief verbatim, then a
   footer block that tells the lane its key, thread, done signals, how to report
   (`rezong report <key> --kind ... --text ...`), how to checkpoint, how to claim
   (`rezong claim-done <key> --evidence ...`), where its report file goes and what is in it, how a claim is settled
   (check the signals yourself first, write the evidence item by item against the owner's request and name what is
   missing or different, rest
   `closeAfterMin` minutes after it, fix and claim again after an objection or a failed check, unpushed work is
   turned back, a git worktree carries the lane's name), the paths of the approved runbooks for its kind of job
   ("Runbooks"; nothing when there are none), and that the lead pane is `leadPane`. The footer names the
   absolute CLI (`bun <abs cli.ts>`), and the env already carries `REZONG_CONFIG`/`REZONG_STATE_DIR`.
   The lane's `cwd` is `--cwd` (or `defaultCwd`) made absolute, with `~` and links resolved: numaru names the
   session folder after that path.
3. Prompt text: `<launchKeywords>. You are the <key> lane. Your job is written in
   <absolute assembled brief path>: read all of it, then carry it out.`
4. `--dry-run` prints the assembled brief and the argv and stops.
5. `tabCreate({workspaceId: laneWorkspace || undefined, cwd, label: key, env: {REZONG_CONFIG, REZONG_STATE_DIR}})`
   (plus `REZONG_LEAD_PANE` when the lead has it in its own environment),
   register the lane (`status working`), then `run(pane, fill(agentCommand))` with the prompt as the
   `{prompt}` argument. When that fails, `STARTUP_ERROR <key>: the agent command could not be run: <reason>` (exit 3) is
   all that is printed: the new tab is closed and the lane taken off the registry, so the same `launch` can be given
   again (after a `reopen` the lane is as it was before). `TAB_LEFT <key> pane=<p> tab=<t> <reason>` names a tab that
   could not be closed.
6. Startup check, polling every 10 s until `startupWaitSeconds` from the start (first poll after 15 s):
   - the lane claimed done (registry `claim` set) -> `STARTUP_DONE <key>` (exit 0);
   - the lane claimed a part (registry `partial` set) -> `STARTUP_OK <key> <pane>` (exit 0);
   - pane vanished and no claim -> `STARTUP_ERROR <key>: pane gone` (exit 3);
   - agent status `idle|working|blocked` AND the numaru goal for this lane is active -> `STARTUP_OK <key> <pane>` (exit 0);
   - the agent is not `working` and one of the last 20 screen lines, read unwrapped, names a known start failure
     (`src/start-failure.ts`: missing module or command, no or bad key, usage or rate limit, 429, quota or credit used
     up, unknown model) -> `STARTUP_ERROR <key>: <that line>` (exit 3) at once. The typed prompt, paths, names of three or
     more words joined by dashes (lane keys), lines of source code and a skipped extension do not count;
   - timeout with ready status but no goal -> `STARTUP_NO_GOAL ... last lines: <screen tail>` (exit 3);
   - timeout otherwise -> `STARTUP_UNCONFIRMED (<status>) ... last lines: ...` (exit 3).
   Every outcome of this check is also printed as `LAUNCHED <key> pane=<p> tab=<t>` first.

`adopt <key> --pane ID --title T --brief FILE --done TEXT [--thread REF]` registers an existing agent
pane as a lane (status working, tab from the agent list when known) without starting anything. The path of the
brief is stored absolute, since `watch` reads it from another folder.

`reopen <key> [--text TEXT] [--done TEXT] [--dry-run]` opens a closed or stopped lane again on its recorded
session (else the one with the lane marker), in a new tab:

1. Refused (exit 1): an unknown lane; status `done-claimed`; a closed lane without `--text` or `--done` (its old
   signals already hold, so a claim would close it unproven); done-syntax errors; a lane whose pane still runs
   `nmr` (two agents would write one session file; a pane id that another open lane now owns does not count);
   no session on record, or no file for it; the lane's folder is gone (`close` removes a clean worktree of its name).
2. `<stateDir>/lanes/<key>.reopen.md` gets the text (for a stopped lane by default: compare the checkpoints with
   the real state, then go on), the path of the first brief and the footer of `launch`. `lane.brief` stays.
3. The lane gets the new pane and tab, the new done text, status `working` with the note `reopened`; `claim`,
   `claimAnnounced`, `pausedFrom`, `pausedWork`, `lastNudgeAt`, `partial`, `continued` and `pauseAsked` go, and
   `workSince` is now (`openedAt` stays). From now on it owns its tab, adopted or not. `reopenCommand` runs in the tab.
4. `REOPENED <key> pane=<p> tab=<t> session=<id>`, then the startup check of `launch`. The goal counts only once
   the session file has grown, because the goal of the time before may still stand there as active,
   and a start failure only when the line is not already in that file.

`--dry-run` prints the text and the argv and changes nothing.

## numaru sessions (`src/sessions.ts`)

- Session store layout: `<sessionsDir>/--<cwd with "/" replaced by "-" and the leading "/" removed>--/`
  holding `<ISO date with ":" and "." replaced by "-">_<uuid>.jsonl` files.
- A session belongs to lane `key` when its first `{"type":"message"}` line with `message.role === "user"`
  contains `You are the <key> lane` and the file name's timestamp is at or after the launch time minus 5 s.
- The goal state is the LAST line of that file with
  `{"type":"custom","customType":"layer:numaru:numaru:goal","data":{goal,paused}}`:
  active iff `data.goal?.state === "active"` and `data.paused !== true`. No entry = no goal.
- `laneGoalActive(sessionsDir, cwd, key, sinceMs)` and `laneSessionId(...) -> uuid | undefined` (for `sync`).
- Lines that fail to parse (a file mid-write) are skipped.

Which session a pane is in (`src/live-session.ts`), for adopted lanes, for a session switched inside the
pane, and for panes without a lane. One `ps` (pid, parent, age, command with environment) and
`agentPid(paneId)` of the herdr adapter are read:

1. live: `PI_SESSION_ID` in the environment of the youngest process below the pane's `nmr`. Processes below a
   nested `nmr` are left out, and so is an id the pane's `nmr` itself inherited.
2. the id recorded for the lane.
3. for lanes: the file with the lane marker, as above.
4. a `--session`/`--session-id` argument of the `nmr` process, else the session file of the pane's cwd that
   began within 3 minutes of the process (5 s slack before it). Sessions of other lanes do not count, and with
   more than one candidate there is no answer.

A failing `ps` or `process-info` only means no answer from steps 1 and 4.

## Flow (`src/flow.ts`)

Every text sent to a lane has an outcome (`src/delivery.ts`), printed as `delivery=<outcome>` at the end of the
line it belongs to: `delivered`, `unconfirmed` (sent, but herdr saw no agent state before the timeout, or typed text was not followed by the agent going to work) or
`failed` (not sent; a `PROMPT_FAIL <pane> <error>` line says why). A failed delivery never undoes the change.
`tell`, `pause` and `resume` are about the delivery itself and say it with their own lines and exit 3.

- `claim-done [<key>] --evidence TEXT [--evidence TEXT ...]`: several pieces of evidence are joined by `; `, a blank
  one is a usage error. Sets `claim` and status `done-claimed`, prints
  `CLAIMED <key> <at> closes=<time>`, where the time is `closeAfterMin` after this claim. A claim made from another
  pane than the lane's is also sent to the lane. Without `<key>`, the open lane whose `pane` equals the caller's `HERDR_PANE_ID` is used
  (herdr gives pane ids out again, so closed lanes do not count).
  A second claim replaces the first only if the lane is not closed.
- `object-done <key> --reason TEXT [--reason TEXT ...]`: within `closeAfterMin` of the claim, records the
  objection (several reasons joined by `; `), sets status back to `working`, clears the claim, prompts the lane
  pane with the reason and prints `OBJECTED <key> delivery=<outcome>`. After the window it is refused (exit 2),
  and so is a closed lane (`OBJECT_REFUSED <key> closed`, exit 1).
- `tell <key> --text TEXT [--done TEXT]` (`src/tell.ts`): prompts an open lane, for answers and follow-up jobs.
  Refused (exit 1) for unknown, `closed`, `paused` and `done-claimed` lanes, for one that `watch` is sending on at
  this moment, and for done-syntax errors. `--done` replaces the lane's signals (status `working`) before the text
  goes out, and the text names them; it is new work, so `workSince` is now and `partial` and `continued` go. A
  `partial-claimed` lane becomes `working` before the text, so that `watch` does not speak to it as well. Delivered:
  `TOLD <key> <state>`, `lastActivityAt` set. Otherwise `TELL_UNVERIFIED <key> <reason>`, exit 3, with the new
  signals kept.
- `close <key> [--note TEXT]`: refuses a closed lane (`CLOSE_REFUSED <key> closed`, exit 1), else re-verifies
  every done signal live. All ok -> run `hooks.threadDone` (if set, with `{thread}`, `{key}`, `{text}` =
  redacted evidence, at most 60 s; left out when it uses `{thread}` and the lane has none; a failure prints
  `HOOK_FAIL <key> threadDone <exit code and output>` and does not stop the close; each `MARK_FAIL` line of a hook
  that went well is passed on as `HOOK_NOTE <key> threadDone <line>`), `tabClose` (an adopted lane:
  `paneClose` of its own pane only, since its tab may hold others, until a `reopen` gives it a tab), status `closed`, print
  `SIGNAL OK <signal> -> <detail>` lines then `CLOSED <key> <json summary>`. Any failing signal -> print
  `SIGNAL FAIL ...`, set status `not-done`, exit 2. A lane with no live pane still verifies and closes.
  The status is written `closed` before the hook and the tab. When the lane's status or claim changed while
  its signals were being checked, a failure does not touch it, and the close of `watch` gives way:
  `CLOSE_SKIPPED <key> ...`, exit 2, nothing sent to the lane.
- `watch`: loop every 30 s (fake clock in tests): pass on new lane reports (see Lead inbox), then for each `done-claimed` lane older than
  `closeAfterMin`, verify; ok -> close it and print `LANE_CLOSED <key>`, fail -> status `not-done`,
  prompt the lane with the failing signals, print `LANE_NOT_DONE <key> <signal> delivery=<outcome>`. Also prints
  `LANE_DONE_CLAIMED <key> pane=<pane> closes=<time> evidence=<JSON string>` once when a new claim appears.
  A lane whose check breaks prints `LANE_CHECK_FAIL <key> <error>`; the lanes after it are still looked at.

### Partial claims (`src/partial.ts`)

`claim-done [<key>] --partial --progress P/N --remaining TEXT [--remaining TEXT ...] [--evidence TEXT ...]` says that P
of N parts are finished (0 <= P < N) and names every item left; one that starts with `owner:` waits for the owner.
Status `partial-claimed`, a full claim is taken back, `PARTIAL_CLAIMED <key> <at> progress=P/N remaining=<count>`.
A `paused` lane stays paused (the line ends in ` paused`, `pausedFrom` becomes `partial-claimed`): the claim counts
from the resume on. A closed lane is refused. `--progress` and `--remaining` without `--partial` are a usage error.

For each `partial-claimed` lane `watch`:

1. prints `LANE_PARTIAL_CLAIMED <key> pane=<pane> progress=P/N remaining=<JSON list>[ evidence=<JSON string>]` once;
2. waits while the agent is `working` (the claim is made inside a turn) or a pause is under way;
3. leaves the lane to the lead when one of these holds, prints `LANE_PARTIAL_HELD <key> <reason>` once, and does
   nothing more about this claim: `continueMax` continuations were sent; more than `continueMaxHours` since
   `workSince`, else `openedAt` (time spent paused counts); P is 0; P is not above that of the last continuation; the
   same items are left as then (order, case and spacing aside); every item left is the owner's (`owner:`, or listed in
   the report's `ownerDecisions`); the brief, or the text of the last `reopen`, forbids another try (`do not retry`,
   `no retries`, `재시도 금지` and the like; rezong's footer does not count) or cannot be read; a checkpoint since the
   work began has `remoteEffects`; the report file is missing, unusable, older than the last continuation or the work,
   not of status `partial`, or has `externalEffects`; a pause was asked for more than a minute ago and never confirmed;
   an earlier watch died while sending, so that the text may have arrived;
4. waits for a later tick when memory or disk is below the `guard` limits or more than `panesMax` panes are open,
   printing `LANE_CONTINUE_WAITS <key> <reasons>` once. Unlike `can-launch` this asks for no free pane: the lane has one;
5. sends the lane its items without the owner's, status `working`, `LANE_CONTINUED <key> <n>/<continueMax>
   progress=P/N delivery=<outcome>`. The text and its outcome are kept in `continued`. A `failed` delivery counts, the
   status stays, and the lane is held.

The registry lock is given up after 10 s, so it is not held while a text goes out. Instead the entry in `continued`
is written first, without `delivery`, under the lock and only when the claim is still the same and no `pauseAsked` is
set. For a minute such an entry means "being continued": `pause` waits for it and `tell` is refused.

Of the commands that run on (`watch` and every `--loop`, `src/loop.ts`) one of each, for `inbound` one per platform, runs on a
state folder: a second one ends with `LOOP_REFUSED <name> is already running on <stateDir>`, exit 1. The lock
(`<stateDir>/loops/<name>.lock`, an SQLite transaction as for the lead inbox) goes with its process. They survive a failing tick: it prints
`TICK_FAIL <command> <error>`, once for the same error in a row, and the next tick comes at its time. A single
tick without `--loop` still ends with `ERROR`, exit 1.

## Worktrees (`src/worktrees.ts`)

After the done signals hold, `close` and `watch` look at the git folders the lane worked in: the linked worktrees
of the repository at the lane's `cwd` that carry its name (the folder, or the last part of the branch, is `<key>` or
`<key>-...`), or, when there is none, the worktree the `cwd` itself is in; and the linked worktrees that carry its
name in the repository at `defaultCwd`. No repository, no such folder or no git means nothing to check, and a
`defaultCwd` git cannot read is passed over.

A name belongs to the longest key of any registered lane, closed ones included, that fits it: with a lane `x-fix`,
the folders `x-fix` and `x-fix-2` are not lane `x`'s. A worktree whose folder and branch point to different lanes
belongs to neither, except to a lane whose key one of them is exactly.

- Unpushed work is a changed tracked file, or a commit of `HEAD` that no remote-tracking branch has. The head of a
  pull request that a `merged` signal just confirmed counts as pushed (its branch is often deleted), and a
  repository without remotes has no unpushed commits. A git that cannot answer counts as unpushed work.
- A repository whose every remote has pushing switched off has no unpushed commits either; changed tracked files
  still count. A remote is switched off when `git remote get-url --push --all` gives only URLs that are not among its
  fetch URLs and lead nowhere, like `DISABLED`: no `:` in them, no `/`, `~`, `./` or `../` at the start, and
  `git ls-remote ./<url>` finds no repository of that name in the worktree or the main folder. Anything else,
  an unreachable address or a question git does not answer included, is a remote to push to, and one such remote is
  enough for the commits to be checked.
- Each one prints `UNPUSHED <key> <path> -> <reason>`. `watch` then does not close: status `not-done`, the lane is
  prompted with path and reason, `LANE_NOT_DONE <key> unpushed work in <path> ...`. `close`, called by hand, goes on.
- After the tab is closed, worktrees that carry the lane's name and have no unpushed work are removed with
  `git worktree remove`, never with force (git itself refuses when untracked files are left), and never the main
  folder: `WORKTREE_REMOVED <key> <path>`. Branches stay. `WORKTREE_KEPT <key> <path> -> <reason>` when git refuses,
  the tab did not close, or another open lane or agent is in the folder.

## Review and merge (`src/review-gate.ts`)

- `review-receipt <pull request> --sha SHA (--verdict CLEAR|BLOCK | --from FILE) [--by NAME]`: records what a
  review of commit SHA (all 40 digits) came to. The pull request is named as in a `merged` signal. SHA must still be
  the head on GitHub, else `RECEIPT_REFUSED <pr> reviewed <sha>, but the head is now <sha>`, exit 5. Recorded:
  `REVIEW_RECORDED <pr> <verdict> <sha>`, and one line `{at, repo, number, sha, verdict, by?, pane?}` appended (fsync)
  to `<stateDir>/reviews.jsonl`, which is only ever added to.
  - A receipt is a new review of its commit. When the last one of the same pull request and commit was a CLEAR, that is
    taken back first (a line with `verdict: "WITHDRAWN"`), before the reviewer's text or GitHub is read. If the new one
    then comes to nothing, `REVIEW_WITHDRAWN <pr> CLEAR <sha>` follows the `RECEIPT_REFUSED` line and the gate stays
    closed until a new CLEAR. A bad reference or a SHA that is not 40 digits changes nothing.
  - `--from` takes the last verdict line of the reviewer's text, emphasis and headings left aside: `CLEAR` or `BLOCK` (`BLOCKED`) in
    capitals at the start of a line, or whatever follows `Verdict:` / `판정:`. CLEAR must stand alone on its line, BLOCK may go on. No verdict
    line, or a last one that is neither ("CLEAR once X is fixed", "CLEAR or BLOCK"), records nothing: exit 1, and an
    earlier line is not used instead. Lines in code blocks (fenced, also an unclosed one, or indented), quotes and lists are
    no verdict lines. After a last CLEAR they still count against it: a BLOCK, "not clear" or a conditional verdict
    anywhere below it records nothing.
  - A lane cannot review the pull request it made: refused with exit 5 when `HERDR_PANE_ID` is the pane of a lane (an
    open one before closed ones) and the lane's done text has a `merged` signal for it, or the last part of its
    head branch is the lane's name as in Worktrees (`<key>` or `<key>-…`), or the HEAD reflog of the lane's git folders (see Worktrees) says that one of its commits was
    made there (a mere checkout does not count). This catches mistakes, not deceit: pane and `--by` are what the
    caller says of itself. In a folder that two lanes share, the reviewer counts as the maker too; the lead then
    records the verdict from its own pane.
- `merge-gate <pull request>`: `gh pr view --json state,isDraft,headRefOid,statusCheckRollup`. `GATE_PASSED <pr> <sha> checks=<n>
  reviewed=<time>`, exit 0, only when it is open, no draft, the newest receipt for exactly this head is CLEAR, at least one
  check succeeded, none failed or is unfinished, and no `pull_request` workflow run of the head (`gh api
  repos/<repo>/actions/runs`) waits for an approval, could not start or is unfinished. Those runs have no check of their
  own; one is left out only when a later run of the same workflow succeeded. Skipped and neutral checks count for nothing, so an empty or
  all-skipped list is refused; an unknown result is a failure; a cancelled run is left out when a later run of the same check and
  workflow exists. Otherwise one `GATE_REFUSED <pr> <reason>` per reason, exit 5. When gh, the workflow runs or the receipts cannot be read (one broken
  line is enough, it may be a BLOCK): `GATE_UNKNOWN <pr> <error>`, exit 1.
- `merge-gate <pull request> --merge [--method merge|squash|rebase]` (default: the first of these the
  repository allows, asked with `gh repo view`; none allowed -> `MERGE_REFUSED`, no answer -> `GATE_UNKNOWN`, and nothing is
  merged; a branch rule that allows less than the repository is not seen, so give `--method` there): after a pass, one
  `gh pr merge --match-head-commit <the checked sha>`, so that GitHub refuses when a commit has arrived since. Then the
  pull request is read again, whatever gh said: merged at that head -> `MERGED <pr> <merge commit> head=<sha>`; gh refused ->
  `MERGE_REFUSED <pr> <error>`, exit 5; accepted or timed out but still open (a merge queue), or not readable ->
  `MERGE_UNVERIFIED <pr> ...`, exit 3. It is never tried a second time.

## Distill (`src/distill.ts`)

What a closed lane found out may help the next one of its kind. Nothing here happens by itself except the queue:
the lead reads a candidate, writes the runbook in its own words and approves it ("Runbooks").

- Family: the lane name without the numbers and dates at its end (`release-12`, `release-2026-12-31` -> `release`).
  Only parts of digits behind a dash go (`fix-http2` stays), and a name without letters is its own family.
- Queue: every close, by hand or by `watch`, appends `{at, op: "queued", key, closedAt}` to
  `<stateDir>/distill/queue.jsonl`, right after the status is `closed` and once per closing (`closedAt` is the time in
  `history`). The lane's report is kept with it in `<stateDir>/distill/reports/<key>.json`, since the lane's
  worktree may go next. A failure prints `DISTILL_QUEUE_FAIL <key> <error>` and does not stop the close.
  `op: "settled"` takes a closing off; of a lane closed several times only the last closing counts.
- Inputs (`src/distill-inputs.ts`): the lane's report file (see "The lane's report file"), where one written before the
  lane's last job began (`workSince`, else `openedAt`) counts as none; and `<stateDir>/lanes/<key>.reviews.jsonl`, lines
  `{at, basis, reviewer, items: [{item, verdict: "PASS"|"WARN"|"UNDECIDABLE", evidence?}]}`, where `basis` is the
  `claim.at` that was reviewed, or `receipt.at` of a lane closed without a claim. No command writes these reviews
  yet, so until one does no verdict gets further than `pitfalls`.
- Verdict: `none` for a lane that is not closed or left no usable report. `procedure` when no objection came at or after
  the last claim (without a claim: after the last opening), the report says `done` with an empty `notDone`, and there
  is a review of that claim by someone else than the lane, the last one of every reviewer being `PASS` with evidence in
  every item. Everything else is `pitfalls`, with the reasons.
- `distill` prints `DISTILL <key> <closedAt> family=<family> kind=<verdict>[ (<reasons>)]` per queued closing.
  `distill <key>` prints the candidate: title, summary, steps (the report's `runbook`, else the checkpoints), pitfalls, and an
  excerpt of the lane's session: the last 40 lines of what the lane itself said (`> ...`) and of the first line of each
  command it ran (`$ ...`), at most 200 characters each. Tool output, thinking, the owner's words, other tool
  arguments and anything before the lane was opened are not read into it. For `pitfalls` there are neither steps nor
  excerpt; for `none` it prints `DISTILL_NONE <key> <reasons>`. All of it passes the line filter (see Journals), and a
  last line counts what was left out.
- `distill <key> --write` writes it to `<stateDir>/distill/candidates/<key>.md`, never over a file with another text,
  and prints `CANDIDATE <key> kind=<verdict> <path>`. `distill <key> --drop` settles the closing
  (`DISTILL_DROPPED <key>`). Refusals are `DISTILL_REFUSED <key> <reason>`, exit 1.

## Runbooks (`src/runbooks.ts`)

A runbook is a short text, written by the lead from one or more closed lanes of a family, that later lanes of that
family are pointed to.

`runbook approve --from KEY [--from KEY ...] --file FILE --by NAME [--name N] [--days D]` copies FILE unchanged to
`<runbooksDir>/<name>.md` (name: the family) and appends
`{at, name, family, path, sha256, by, from: [{key, closedAt}], expiresAt}` to `<stateDir>/runbooks.jsonl`. It prints
`RUNBOOK_APPROVED <name> family=<family> expires=<time> <path>` and settles the lanes on the distill queue. The last
line of a name counts, so approving again replaces it. Refused with one `RUNBOOK_REFUSED <reason>` line per reason
(exit 1, nothing written):

- a lane that is unknown or whose verdict ("Distill", judged anew at this moment) is not `procedure`; lanes of
  different families; a name another family has;
- a text that is empty, longer than 60 lines, holds a line the line filter would drop, or still holds the raw
  material: a `<!-- rezong ` mark, a sentence of 20 characters or more the lanes said (in any letter case, with or without a
  list mark), or a `$ ...` command line as in the excerpt. Compared are the lanes' whole sessions and their written candidates;
- `--days` outside 1 to 180 (default 60);
- a lane as the approver: `--by` is the key of any lane, or the call comes from the pane (`HERDR_PANE_ID`) of a lane
  the runbook rests on or of any open lane (`leadPane` excepted). Both can be faked, so this stops mistakes, not intent.

`runbook list [<key>]` prints `RUNBOOK <name> family=<family> state=<state> expires=<time> by=<JSON string> from=<keys> <path>`
for every approved runbook, with `state` one of `ok`, `expired`, `changed` (its sha256 is not the approved one),
`missing`. With a lane name it first prints `FAMILY <key> -> <family>` and then only that family's.

`launch` and `reopen` name the paths, never the text, of at most two runbooks of the lane's family in the footer: those
in state `ok`, the last approved first. A ledger that cannot be read only means none. There is no check of tool versions; a runbook goes
out of date by its expiry.

## Pause (`src/pause.ts`)

`pause <key> [--note]` / `resume <key>`: deliver `/goal pause` (resp. `/goal resume`) via
`prompt` of the herdr adapter. Only a `working`, `not-done` or `partial-claimed` lane is paused; `done-claimed` and
`closed` are refused (`PAUSE_REFUSED <key> <status>`, exit 2), since a resume would lose the claim. The pause always
wins over an automatic continuation: `pauseAsked` is written under the lock before anything is sent, a continuation
that is on its way is waited for, and `/goal pause` goes out after it. `pauseAsked` goes with the confirmation, with
`resume` (also of a lane that is not paused), `reopen`, `tell --done`, or a `tell` to a `partial-claimed` lane; until
then the lane is not continued. Confirmation: the last 200
screen lines are read before sending, and within 8 reads after it (700 ms apart) one of the whole lines
`Goal paused.` / `Goal resumed.` (numaru) or `No active goal.` (nothing to pause -> also confirmed; such a lane
cannot wake itself) must be there once more than before; an old line proves nothing. Confirmed pause: status
`paused` (remember `pausedFrom`), then, only when the agent is `working`, `sendKeys escape` once to stop the
running turn (`ESCAPE_FAIL <key> <error>` when that fails; the pause stands). Confirmed resume: restore
`pausedFrom` (default `working`) and reset `lastActivityAt`. Unconfirmed, a pane that is gone, or a delivery
herdr refuses: keep the previous status, print `PAUSE_UNVERIFIED`/`RESUME_UNVERIFIED <key> <screen or error>`,
exit 3. Freshness neither nudges nor posts for paused lanes.

## Monitors (`src/monitors.ts`, `src/heavy.ts`)

The looping commands only print. They run inside the lead session under its tool for watching a command,
with a line pattern per command (SKILL.md "Monitors"), so that their lines wake the lead.

- `freshness [--loop MIN]` (one tick without `--loop`): for each lane with status `working` or
  `not-done`, skip panes in `ignorePanes`/foreign `workspaces`; a pane whose agent is `working` counts
  as activity (`lastActivityAt` = now). Nudging and posting run on separate clocks. With
  active = max(lastActivityAt, last report time, last status change in `history`) and quiet = now - active:
  - quiet for nudgeAfterMin, and again for twice as long, at least nudgeAfterMin apart: prompt the lane
    ("Reminder: you are the <key> lane...; report with rezong report"), print `NUDGED <key> delivery=<outcome>`,
    record (also when unconfirmed).
  - a failed prompt prints `PROMPT_FAIL <pane> <error>`, records no nudge and does not stop the sweep.
  - quiet for four times nudgeAfterMin, with both nudges unanswered for nudgeAfterMin or a nudge that cannot be
    delivered: print `SILENT <key> pane=<pane> quiet=<n>m nudges=<n>` once and send nothing more in this silence. A
    sign of life (a report, a changed status, the agent seen `working`) begins the count anew.
  - the agent is `blocked` (a question or permission prompt): nothing is sent to the pane. From the tick that first saw it,
    after 10 minutes, print `STUCK <key> pane=<pane> blocked=<n>m`, once until it is seen in another state.
  - the last report is a `question`, `blocker`, `halted` or `done`, and since then neither `tell` sent the lane anything nor
    its status changed: no nudge and no `SILENT`, it waits for the lead.
  - the last post (before the first one: the launch) is more than postAfterMin ago and there is a report newer than
    lastPostedReportAt, however fresh, whether or not the agent is working, and both `hooks.threadReply` and the lane's thread are set: run the hook with the
    filtered and redacted report text (60 s limit). Exit 0 prints `POSTED <key>` and records it; anything else prints
    `POST_FAIL <key> <reason>`, records nothing and is tried again on the next tick.
  - quiet > postAfterMin and no report at all: print `NO-REPORT <key>`, once per postAfterMin.
  - a `paused` lane whose agent is `working` on two ticks in a row prints `PAUSED_BUT_WORKING <key> pane=<pane>`,
    once per pause (counted in the lane's `pausedWork`); it stays paused and nothing is sent to it.
  - a lane whose pane is gone prints `LOST <key>` (once, and once more after a `reopen`; recorded in history).
- `dead-panes [--loop MIN]`: every pane of `panes()` except `leadPane`, `ignorePanes` and foreign
  `workspaces`, whose status (from `agents()`, else from the pane list) is `unknown` or missing. The last
  5 lines of its screen contain any of `deadPanePatterns`, in any letter case, and are the same on two
  consecutive ticks -> `DEAD_PANE <pane>`, at most once an hour per pane. No pattern on three consecutive
  ticks -> `UNKNOWN_PANE <pane>`, once until the pane gets a status. A plain shell counts as unknown too:
  put panes that shall stay quiet into `ignorePanes`. The sightings live in the process, so a call
  without `--loop` prints nothing.
- `guard [--loop MIN]`: samples load1 (`os.loadavg`), memory free % (darwin: the "System-wide memory
  free percentage" of `memory_pressure -Q`; when that is missing, fails or prints no such figure, free and
  inactive pages of `vm_stat`, which read much lower; linux: `/proc/meminfo` MemAvailable; else
  os.freemem/totalmem),
  disk free GB (`df -k <stateDir>`), agent pane count. Prints `HOST_GUARD ALERT <reasons>` when any
  threshold breaks, `HOST_GUARD CLEAR` on recovery, and `COMPUTE_READY`/`COMPUTE_BUSY` transitions
  against `loadOk`.
- `can-launch`: exit 0 `CAN_LAUNCH`, or exit 4 `HOLD <reasons>` (memory, disk, pane count >= panesMax, as
  one more would exceed it; never CPU). `panesMax` 0 switches the pane limit off here and in `guard`,
  which alerts only above it.
- `heavy <label> -- <cmd...>` / `heavy --status`: slot files `<stateDir>/heavy/<label>.<pid>.json`;
  stale slots (pid dead or a zombie) are reaped. Admit while active < heavySlots and load1 < heavyMaxLoad,
  else wait 15 s and retry (print `HEAVY WAIT <reason>` once a minute). Counting and writing the slot file
  are one step under an exclusive SQLite transaction on `<stateDir>/heavy.lock`, which the system releases
  with its process; while another process holds it, retry after 100 ms (reason `lock`,
  printed only when that lasts 5 s). Run the command inheriting stdio;
  release the slot on exit; propagate the exit code.

## Messengers (`src/messenger/`)

`http.ts`: `request(http, clock, url, init)` over injected fetch, used by all three platforms. A 429 or
5xx is tried again, 5 attempts in all. The wait is what the server asks for (`retry-after` header, or
`retry_after` / `parameters.retry_after` in the body; the longer one), else 1 s doubled per attempt;
never over 60 s. Any other non-2xx, or `{ok:false}` (Slack, Telegram), raises `MessengerError` with the
API error string. Errors never show the bot token of a Telegram address.

`REZONG_SLACK_API_URL`, `REZONG_TELEGRAM_API_URL` and `REZONG_DISCORD_API_URL` replace the addresses below (Telegram's
without `/bot<token>`), for a proxy or a stand-in server; the tokens go there. Anything but http(s) is refused.

Thread refs (`thread-ref.ts`) have one form on every platform, `<platform>:<channel>[/<thread>]`:
`telegram:<chat>/<topic>`, `slack:<channel>/<ts of the opening message>`, `discord:<channel>/<thread>`; without the last
part, the channel or chat itself. `inbound` and `thread create` print it, `launch --thread` stores it as it stands, the
hooks get it as `{thread}`, and `reply`, `thread-done`, `send`, `react` and `thread` take it. The parts are ids of the
platform's own shape; anything else is refused before a request. The refs of older Telegram lanes, `<chat>:<topic>` and
`<chat>`, are read wherever a ref stands alone. A lone Slack or Discord thread id names no channel and is not a ref; it
still works as `--thread` beside `--to`.

- `slack.ts` (`https://slack.com/api`): `send(channel, text, {thread?, edit?})` via
  `chat.postMessage`/`chat.update` -> message `ts`; token from `REZONG_SLACK_TOKEN`, optional
  `REZONG_SLACK_COOKIE` (user token's `d` cookie) sent as a Cookie header.
- `telegram.ts` (`https://api.telegram.org/bot<token>`): `send(chatId, text, {topic?, edit?})` via
  `sendMessage`/`editMessageText`; token `REZONG_TELEGRAM_TOKEN`. Inbound: `inbound telegram [--loop]`
  long-polls `getUpdates` (timeout 50 s) with the offset persisted at `<stateDir>/telegram-offset`
  after processing (at-least-once); only messages of an owner in one of the channels (see Config) print
  `INBOUND telegram mid=<id> thread=<ref>[ edited=1][ forward=<type>[:<id>]][ reply=<mid>][ voice=<file id>][ file=<file id>] |
  <text>`; others print `INBOUND_SKIP <reason>`. `<text>` is always one JSON string (`"<media>"` when
  the message has none), so a message is one line however many lines it holds. `forward=` marks a
  forwarded text with the origin's type (`user`, `hidden_user`, `chat`, `channel`) and id. A reply is
  preceded by `INBOUND_REPLY telegram mid=<id> reply=<mid> from=<sender id>[ quote=1][ voice=<file id>][ file=<file id>] | <original>`,
  the original as a JSON string, or only the part the owner marked (`quote=1`); `reply=external` means
  the original is in another chat (without a marked part its text is `"<unavailable>"`). The
  opening message of a forum topic does not count as an original. A message has a topic only when Telegram
  marks it `is_topic_message`; the thread number of a plain reply names none. Topic 1 in the config stands for the
  General topic of a group: a group message without a topic. Its ref is the chat alone, and what is sent to topic 1 goes out
  without a topic number. The edits a shared live location sends by itself are left out without a line.
- `discord.ts` (`https://discord.com/api/v10`): `send(channelId, text, {thread?, edit?, quote?})`; a
  thread is a channel of its own, so `thread` replaces `channelId` in the address. Every message
  carries `allowed_mentions: {parse: []}`: it pings nobody. Token `REZONG_DISCORD_TOKEN`, header
  `Authorization: Bot <token>`.
- `inbound discord [--loop]` (`inbound-discord.ts`) reads the channels of the config over REST, no Gateway: `GET
  /channels/<id>/messages?after=<position>&limit=100` every 5 s, page by page, printed oldest first. A channel may be
  one thread, `<channel>/<thread>`; the other threads of a channel are not read. Lines as for Telegram:
  `INBOUND discord mid=<id> thread=<ref>[ reply=<mid>][ forward=channel:<id>] | <text>`, with `INBOUND_REPLY` before
  a reply. Bots and webhooks are left out without a line; others than the owners and Discord's own notices (someone
  joined, a thread was opened) give `INBOUND_SKIP <reason>`. A forwarded message shows the text it holds.
- `inbound slack [--loop]` (`inbound-slack.ts`) reads the new messages of the channels in the config
  (`conversations.history`) and the replies in every thread `rezong` wrote into (`conversations.replies`), in whatever
  channel. `send`, `reply` and `thread-done` note the thread of each message they post, under the channel id Slack
  answers with; a message outside a thread opens one, an uploaded file counts when it goes into a thread, an edit does
  not count. A failure to note it prints `LEDGER_FAIL slack:<channel>/<thread> <error>` and the message counts as sent.
  The threads are read from the file anew each round, so one that another process has just written into is followed. In
  a thread that began after listening did, every reply is new, also those before the first answer; in an older one
  what follows that answer. Lines: `INBOUND slack mid=<ts> thread=slack:<channel>/<ts of the thread> | <text>`; a
  message of the channel is named as the thread an answer opens, and a reply also sent to the channel is printed once
  when its thread is followed. Bots and the token's own account are left out without a line; others than the owners,
  messages without a sender and notices give `INBOUND_SKIP <reason>`. A token of an owner's own account is refused
  (`auth.test`): what `rezong` writes would come back as an order. A round comes every 5 s, or 1.5 s per place when
  that is longer (Slack's limit). Threads quiet for a day are asked in turn, five per round, and after 14 days without
  a word not at all, until `rezong` writes there again. The unread view and private messages of a user token are not read.
- Positions (`ledger.ts`, `poll.ts`): how far each channel or thread was read is one row in `<stateDir>/inbound.sqlite`.
  The first look at a channel only takes the position of its newest message and prints `INBOUND_START <ref> after=<id>`,
  so nothing older counts as a request. After that the position is saved once the lines are printed: a crash in between
  repeats a message, it never loses one. Nothing of the file is kept in memory and a position is only ever raised, so
  several processes can use it. A place that fails prints `INBOUND_ERROR <ref> <reason>`, once for the same reason in a
  row, and the others are still read. Edits of messages already read are not seen.
- `typing.ts` (library, no command): `whileTyping(clock, signal, work)` calls `signal` at once and every
  4 s until `work` ends, well or not; a failing signal is ignored. `signal` is `Telegram.typing(chatId,
  topic?)` (`sendChatAction`) or `Discord.typing(channelId)` (`POST /channels/<id>/typing`), each one
  try without retries.
- CLI: `send <slack|telegram|discord> --to TARGET --text T [--thread REF] [--edit ID] [--literal]`
  prints `SENT <id>`; an empty `--thread` counts as none. A full ref replaces `--to` and wins over it, here and in
  `react` and `thread`; one of another platform is refused. Beside `--to`, REF may also be the thread id alone, and for
  Telegram `<chat>:<topic>` or `<chat>` (its chat wins over `--to`); anything else is refused before sending. A positive number equal to `--to` is the chat, any other positive number a topic. Values
  that start with a dash, as Telegram group ids do, work both as `--name value` and `--name=value`, for every
  command (`src/args.ts`); only another option of the same command is not taken as the value. A text that
  holds `$(` is refused as a shell quoting mistake unless `--literal` is given; hooks, which use no shell,
  should give it. `send slack --to CHANNEL_ID --file PATH [--text T] [--thread REF]` uploads a file
  (`files.getUploadURLExternal`, the bytes to that address without the token,
  `files.completeUploadExternal`) and prints the file id; not with `--edit`, not for an empty file;
  `reply --thread REF --text T [--quote ID] [--literal]` needs nothing but the ref and prints `SENT <id>`. `--quote`
  answers one message (Telegram `reply_parameters`, Discord `message_reference`; a deleted original does not stop the
  answer) and is refused on Slack;
  `thread-done --thread REF --text T [--literal]` sends the last text (`SENT <id>`), then marks the thread: a
  `white_check_mark` on the opening message (Slack), the topic closed (Telegram), the thread archived (Discord), or
  nothing for a ref without a thread. It prints `THREAD_DONE <ref> mark=<check|closed|archived|none>`. A text that
  fails is an error, exit 1, and nothing is marked. A mark that fails, after one try, prints `MARK_FAIL <ref> <error>`
  and keeps exit 0, since the text is out and must not be sent again;
  `react <slack|telegram|discord> --to TARGET --message ID [--thread REF] [--remove]` puts the eyes reaction on a
  message (`reactions.add`, `setMessageReaction`, `PUT .../reactions/<emoji>/@me`; Slack's
  `already_reacted` counts as done; only Discord needs the thread) and prints `REACTED <id>`. With
  `--remove` it takes the reaction off (`reactions.remove`, an empty list, `DELETE`; Slack's `no_reaction` counts as
  done) and prints `UNREACTED <id>`;
  `thread <telegram|discord> <create|rename|close|reopen> --to TARGET [--thread REF] [--name N]` prints
  `THREAD <action> <REF>`; REF is the same as for `send`, and `create` prints a full one. Telegram: `createForumTopic`,
  `editForumTopic`, `closeForumTopic`, `reopenForumTopic` (the bot needs the right to manage topics).
  Discord: a public thread in the channel, then `PATCH /channels/<thread>` with `name` or `archived`;
  Discord reopens an archived thread by itself when someone writes in it. On Slack a reply is the thread;
  `transcribe <file>` runs `hooks.transcribe` with `{file}` and prints its stdout; a nonzero exit or an
  output without text is an error (exit 1). `transcribe --telegram FILE_ID` first fetches the voice,
  audio or video note named by `voice=` (`getFile`, at most 20 MB) to
  `<stateDir>/voice/<file_unique_id><ending>`, readable by the owner only, and keeps it there;
  `fetch --telegram FILE_ID` does the same for a photo (its largest size), document, video or animation named by `file=`, to
  `<stateDir>/files/`, and prints `FETCHED <path>`.

## Ops (`src/cli.ts` helpers)

- `sync [--all] [--write]`: table `key | pane | agent_status | session | status | thread` of the lanes that
  are not closed; the session as in "numaru sessions". Closed lanes are only counted (`CLOSED_LANES <n>`),
  `--all` lists them with their recorded session. Then the drift: `LANE_UNREADABLE <key> <why>`,
  `VANISHED <key>` for a missing pane,
  `SESSION_CHANGED <key> <recorded> -> <found>`, and `UNREGISTERED <pane> session=<id|-> title=<title|->` for
  agent panes (in the watched workspaces, not ignored, not the lead) that no open lane owns. Only `--write`
  changes anything: it records the session ids found and prints `SESSION_SAVED <key> <id>` for each new one.
- `boot`: read-only after a restart: config and state paths, lane table with last report per lane that is not closed,
  pending claims with their age (`CLAIM <key> <n>m`, `PARTIAL <key> P/N <n>m[ held: <reason>]`), and the `sync` drift lines. Exit 1 when state, config or a lane file is unreadable.
- `catalog [cmd]`: list commands or print one usage block.

## CLI contract

A text, reason or other required value that is blank (only spaces or line breaks) is a usage error like a missing one.

Exit codes: 0 ok, 2 verification failed (close/object), 3 startup, pause, tell or merge unverified, or reports still waiting after `inbox --flush`, 4 can-launch hold,
5 refused by the review or merge gate, 1 usage or unexpected error. All output lines are stable machine-readable prefixes
(`LAUNCHED`, `REOPENED`, `STARTUP_*`, `TAB_LEFT`, `TOLD`, `CLAIMED`, `PARTIAL_CLAIMED`, `CLOSED`, `CLOSE_SKIPPED`, `*_REFUSED`, `HOOK_FAIL`, `HOOK_NOTE`,
`DISTILL`, `DISTILL_*`, `CANDIDATE`, `RUNBOOK`, `RUNBOOK_*`, `FAMILY`, `UNPUSHED`, `WORKTREE_*`, `REVIEW_RECORDED`, `REVIEW_WITHDRAWN`, `RECEIPT_REFUSED`, `GATE_*`, `MERGED`, `MERGE_*`, `TICK_FAIL`,
`SIGNAL OK/FAIL`, `LANE_*`, `TORN_LINE`, `PROMPT_FAIL`, `NUDGED`, `SILENT`, `STUCK`, `LOOP_REFUSED`, `POSTED`,
`POST_FAIL`, `NO-REPORT`, `LOST`, `DEAD_PANE`, `UNKNOWN_PANE`, `HOST_GUARD`, `COMPUTE_*`, `CAN_LAUNCH`, `HOLD`,
`HEAVY`, `INBOUND`, `INBOUND_*`, `SENT`, `LEDGER_FAIL`, `REACTED`, `UNREACTED`, `THREAD`, `THREAD_DONE`, `MARK_FAIL`, `FETCHED`,
`[REPORT]`, `REPORT`, `INBOX`, `INBOX_*`, `PAUSED`,
`PAUSED_BUT_WORKING`, `ESCAPE_FAIL`, `RESUMED`, `*_UNVERIFIED`, `VANISHED`, `CLOSED_LANES`, `SESSION_CHANGED`,
`SESSION_SAVED`, `UNREGISTERED`).

## Tests

`test/fakes.ts` provides `fakeRunner(world)` (answers herdr/gh/npm/git and other argv from an in-memory world and
records every call), `fakeClock`, `fakeFetch(routes)`, `withState()` (temp state dir). No test touches
the network, the real herdr, or a real home directory. CLI-level tests spawn `src/cli.ts` with
`REZONG_CONFIG`/`REZONG_STATE_DIR` pinned to the temp dir.
