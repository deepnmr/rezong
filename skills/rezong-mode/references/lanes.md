# The lane protocol

A lane is one job: a numaru session in its own herdr tab, tracked in the registry at
`<stateDir>/lanes/<key>.json`. Keys match `/^[a-z0-9][a-z0-9-]{0,63}$/` and must not be
`lead`. Lane statuses:
`working | paused | done-claimed | partial-claimed | not-done | closed`.

## The brief file

Write the brief before launching. It must contain:

- **Request**: the owner's own words, copied, not retold. The claim is held against them in the end.
  Leave out secrets and private data (SKILL.md, "Standing rules").
- **Goal**: what the lane shall achieve, in one or two sentences.
- **Inputs**: repos, paths, URLs, credentials locations - everything the lane needs.
- **Deliverable**: the concrete artifact (a merged PR, a published package, a file, a passing command).
- **Stop condition**: when the lane is done and must claim - matching the done signals.

## Launch

```
rezong launch <key> --title T --brief FILE --done TEXT [--thread REF] [--model M] [--cwd DIR] [--dry-run]
```

- Refused up front (exit 1, `ERROR` lines on stderr): an already-registered key, a missing
  brief file, done-syntax errors, or a pane-less host (unless herdr answers).
- `--thread` is the messenger thread ref, the `thread=` value of the `INBOUND` line or what
  `rezong thread ... create` printed, as it stands. Without it the lane's reports are never posted by `freshness`, nor its end by the
  done hook.
- `--model` defaults to `defaultModel`, `--cwd` to `defaultCwd`; a relative `--cwd` starts
  from where you call `launch`. One that is no folder is refused before anything is opened.
- `--dry-run` prints the assembled brief and the agent argv, then stops - use it to review.

### The assembled brief footer

The owner's brief is copied verbatim to `<stateDir>/lanes/<key>.brief.md`, then a footer
block tells the lane: its key and thread, the done signals, how to report
(`rezong report <key> --kind ... --text ...`), how to checkpoint, how to claim
(`rezong claim-done <key> --evidence ...`), how a claim is settled (check the signals
first, write the evidence item by item, rest until the close, claim again after an objection,
push everything, name a git worktree after the lane), which approved runbooks to read, and that the lead pane is `leadPane`. The
footer names the absolute CLI (`bun <abs cli.ts>`), and the lane's env already carries
`REZONG_CONFIG`/`REZONG_STATE_DIR`. The prompt sent to the agent is:
`<launchKeywords>. You are the <key> lane. Your job is written in
<absolute assembled brief path>: read all of it, then carry it out.`

### Startup outcomes

`LAUNCHED <key> pane=<p> tab=<t>` prints first; then launch polls every 10 s (first poll
after 15 s) until `startupWaitSeconds`:

| line | exit | meaning | the lead does |
|---|---|---|---|
| `STARTUP_OK <key> <pane>` | 0 | agent idle/working/blocked and the numaru goal is active | report "launched" to the thread |
| `STARTUP_DONE <key>` | 0 | the lane already claimed done during startup | let `watch` verify; relay the claim |
| `STARTUP_NO_GOAL ... last lines: <tail>` | 3 | agent ready but no active goal before timeout | read the tail; prompt the lane to set its goal or relaunch |
| `STARTUP_UNCONFIRMED (<status>) ... last lines: <tail>` | 3 | timeout without a ready status | read the tail; investigate the pane, relaunch if dead |
| `STARTUP_ERROR <key>: pane gone` | 3 | the pane vanished with no claim | relaunch; tell the owner if it repeats |
| `STARTUP_ERROR <key>: the agent command could not be run: <reason>` | 3 | herdr did not take the command; the tab is closed again and there is no lane (printed without `LAUNCHED`) | fix the reason, then the same `launch` again; close a tab named by `TAB_LEFT` yourself |
| `STARTUP_ERROR <key>: <screen line>` | 3 | the screen names a known failure: missing module or command, key, usage or rate limit, quota, model | fix that cause (or tell the owner), then relaunch |

### Adopt

`rezong adopt <key> --pane ID --title T --brief FILE --done TEXT [--thread REF]` registers
an already-running agent pane as a lane (status `working`) without starting anything.

### Follow-up work: tell and reopen

More work for a job that already had a lane goes to that lane, which still knows the matter.

| the lane is | command |
|---|---|
| open (`working`, `not-done`) | `rezong tell <key> --text "..." --done "..."` |
| `paused` | `rezong resume <key>` when the owner lets it go on, then `tell` |
| `partial-claimed` | `rezong tell <key> --text "..."`: you take over from `watch`; with `--done` it is new work |
| `done-claimed` | `object-done` if the new wish shows the job is not finished; else let `watch` close it, then `reopen` |
| `closed` | `rezong reopen <key> --text "..." --done "..."` |

- New work needs **new done signals**. The old ones already hold, so with them the next claim
  would close the lane with nothing proven. `reopen` insists on `--done` for a closed lane;
  with `tell` you must think of it. A mere answer to a question needs none.
- `tell` prints `TOLD <key> <state>`, or `TELL_UNVERIFIED <key> <reason>` (exit 3): look at the
  pane before you send it again, the text may have arrived. For a lane that is at work this is the usual
  answer, because only an agent that goes from rest to work shows that it took the text.
- `reopen` continues the recorded session in a new tab, prints
  `REOPENED <key> pane=<p> tab=<t> session=<id>` and then the startup lines above. The text goes
  to `<stateDir>/lanes/<key>.reopen.md` with a fresh footer. `--dry-run` shows it first.
- `rezong sync --all` lists closed lanes with thread and session: find the lane by its thread.
- When `reopen` is refused because the session is not on record or its file is gone, launch a new
  lane under a new key and put what the old one did into the brief. When it is refused because the
  lane's folder is gone (a clean worktree goes with the close), make that worktree again first.

## Reporting and checkpoints

- `rezong report [<key>] --kind milestone|partial|blocker|question|halted|done --text TEXT` appends
  to `<key>.reports.jsonl`, prints `[REPORT] <key> | <kind> | <text>` and bumps the lane's
  activity. Without `<key>` it is the open lane of the caller's pane; an unknown key is refused (exit 1),
  and the same holds for `checkpoint`. Lanes report milestones as they land, blockers and questions immediately.
  A lead that is idle gets it in its pane at once, with all that waited before (`INBOX_SENT`). A lead at
  work is not interrupted, not even by a question: `INBOX_WAITING <pane> reports=<n> lead=busy`, and `watch` or
  the next report delivers it later. `lead=typing` means that text stands in the lead's input, `lead=unclear` that
  the input could not be made out: nothing was typed there. The command exits 0 either way, also after
  `PROMPT_FAIL`: the report is recorded and stays first in line. Do not report the same thing again.
- `rezong inbox` shows what waits. `rezong inbox --flush` gives it out now; in the lead's own pane it prints the
  reports right there. When there is no lead pane, or it cannot be given them three times in a row (it fails, shows
  no agent, or its input is not empty), `rezong watch` prints them as `REPORT <key> | <kind> | <text>`. No report
  comes both ways.
- `rezong checkpoint [<key>] --step ID --result TEXT [--evidence E ...] [--remote-effect R ...]`
  records one finished step. It is idempotent: the same `step` with identical `result` and
  `evidence` is accepted silently; a different payload for an existing `step` is refused
  (`ERROR` + exit 1, `CheckpointConflict`). Discipline: checkpoint after every step with a
  remote effect (push, publish, API write) and **check the checkpoints before repeating
  anything** - a remote effect must never run twice. `rezong checkpoints <key>` lists them.

### The report file

Before each claim the lane writes `<stateDir>/reports/<key>.json` (the footer shows path and shape): `lane`,
`status` (`done|partial|blocked`), `summary`, `notDone`, `risks`, `pitfalls`, `externalEffects`,
`ownerDecisions`, and if it likes `runbook`. Read it when a claim arrives: it says what is left, what went out and
what the owner has to decide. It is the lane's word, not proof. An adopted lane has no footer: tell it the path,
or let it write `report.json` beside the file its done signal names.

## Done: claim, object, close, watch

Lines about a text sent to a lane end in `delivery=delivered|unconfirmed|failed`. On
`unconfirmed` look at the pane before you send it again; on `failed` the lane does not know yet.

- `rezong claim-done [<key>] --evidence TEXT [--evidence TEXT ...]` -> status `done-claimed`, prints
  `CLAIMED <key> <at> closes=<time>`. Without `<key>`, the open lane owning the caller's `HERDR_PANE_ID` is
  used. A second claim replaces the first unless the lane is closed. Evidence goes item by item
  through the request: what was asked, and where to see it (address, path, command), not "done". What is
  missing or different is named there too, with the reason.
- The lead then compares the claim with the owner's original message, item by item (SKILL.md, "The done
  protocol"). Signals that hold do not replace this.
- `rezong object-done <key> --reason TEXT [--reason TEXT ...]` -> within `closeAfterMin` of the claim: records
  the objection, status back to `working`, claim cleared, lane prompted with the reason.
  After the window: refused, exit 2. A closed lane: refused, exit 1.
- `rezong close <key> [--note TEXT]` -> refuses a closed lane (exit 1), else re-verifies
  every signal live. All ok: runs `hooks.threadDone` if set (`HOOK_FAIL` when it fails: post
  the result yourself), closes the tab, status `closed`, prints `SIGNAL OK <signal> ->
  <detail>` lines then `CLOSED <key> <json summary>` (exit 0). Any failure: prints
  `SIGNAL FAIL ...`, status `not-done`, exit 2. A lane with no live pane still verifies
  and closes.
- `rezong watch` loops every 30 s: passes on new reports, then
  `LANE_DONE_CLAIMED <key> pane=<pane> closes=<time> evidence="..."` once per new claim;
  for each claim older than `closeAfterMin`, verifies - ok -> close and `LANE_CLOSED <key>`,
  fail -> status `not-done`, lane prompted with the failing signals,
  `LANE_NOT_DONE <key> <signal> delivery=<outcome>`.
- `rezong claim-done [<key>] --partial --progress P/N --remaining TEXT [--remaining TEXT ...]` -> part of the job is
  finished, status `partial-claimed`. See "Partial claims".
- Unpushed work (changed tracked files, commits on no remote) in the lane's git folder prints
  `UNPUSHED <key> <path> -> <reason>`. `watch` sends the lane back to push it; `rezong close`
  closes anyway, so read that line first. When the changes are not the lane's, close by hand.
- `TICK_FAIL <command> <error>` (any looping command) and `LANE_CHECK_FAIL <key> <error>` mean
  a check could not be made; the loop goes on. Fix the cause, do not restart the loop.
- A closed lane takes its tab with it, an adopted one only its own pane (after a `reopen` it has a tab of its own). Git worktrees named
  after the lane (folder or branch `<key>` or `<key>-<word>`, in the lane's repository or the one at
  `defaultCwd`) are removed when clean (`WORKTREE_REMOVED`), else kept (`WORKTREE_KEPT ...`). A name that
  fits another registered lane better (`x-fix` when there is a lane `x-fix`) is left to that lane.

## Partial claims

A lane that cannot finish everything claims the part it has, names each thing left and rests. `rezong watch` prints
`LANE_PARTIAL_CLAIMED <key> pane=<pane> progress=P/N remaining=[...]` and, once the lane rests, sends it on with only
those items: `LANE_CONTINUED <key> <n>/<max> progress=P/N delivery=<outcome>`. At most `continueMax` times (2) and
within `continueMaxHours` (3) for one piece of work; `reopen` and `tell --done` start both anew.

| line | the lead does |
|---|---|
| `LANE_PARTIAL_CLAIMED` | tell the thread what is finished and what is left; put items marked `owner:` to the owner |
| `LANE_CONTINUED ... delivery=unconfirmed` | look at the pane: the text may not have been taken |
| `LANE_CONTINUE_WAITS <key> <reasons>` | nothing: it goes on by itself when the host has room |
| `LANE_PARTIAL_HELD <key> <reason>` | it is yours now. Read the report file, then `tell`, ask the owner, or `pause` |

`watch` holds a lane when going on by itself could do harm or lead nowhere: no progress, the same items as before, the
limits, no usable report, something already changed outside (a push, a mail), a brief that forbids another try, only
owner's items left, a text that did not arrive, a pause that was never confirmed. It says so once.

To keep a job from being continued by itself, write `Do not retry.` into its brief.

## Review and merge

1. Give the reviewer (another lane, a helper, or you) the pull request and its head commit:
   `gh pr view <n> --repo <owner>/<repo> --json headRefOid`. Ask for a text whose last line is `CLEAR` or
   `BLOCK: <why>`, on a line of its own: in a code block, a quote or a list it does not count.
2. Record it: `rezong review-receipt <owner>/<repo>#<n> --sha <the reviewed commit> --from FILE` (or
   `--verdict CLEAR|BLOCK`), `--by NAME` for the reviewer. Exit 5: a commit has come since (review the new head), or
   the lane in this pane made the pull request itself. Exit 1: the text holds no clear verdict; read it, do not
   guess one. Recording a review of a commit again takes its earlier CLEAR back first, so after a failed one
   (`REVIEW_WITHDRAWN`) the gate is closed until there is a new CLEAR. When a repeated review breaks off without a text, record `BLOCK`.
3. `rezong merge-gate <owner>/<repo>#<n>` says what is still missing, one `GATE_REFUSED` line per reason (exit 5).
   With `--merge [--method merge|squash|rebase]` it merges the checked commit and prints `MERGED <pr> <commit> head=<sha>`;
   without `--method` in a way the repository allows. `workflows waiting for approval` (a pull request from a fork) is
   for someone who may approve them on GitHub: look at what the change would run first.
   After `MERGE_UNVERIFIED` (exit 3) look at the pull request, it may be in a merge queue; do not merge again.

A new commit needs a new review. A repository without any checks never passes: that merge is the owner's to decide.

## Runbooks

1. `rezong distill` lists closed lanes with their verdict: `procedure` (proven: reported done, nothing undone, reviewed
   PASS throughout by someone else), `pitfalls` (only what went wrong is worth keeping) or `none` (no report). Nothing writes
   those reviews yet, so for now no lane gets further than `pitfalls`.
2. `rezong distill <key> --write` writes the candidate and prints its path. For `pitfalls`, put what matters into
   the next brief; no runbook can be approved from it. Then `rezong distill <key> --drop`.
3. For a `procedure`, write a new file in your own words: when it applies, the steps, how to check each, the pitfalls.
   60 lines at most. No sentence of the excerpt may stay, no secrets, no addresses or numbers of people.
4. `rezong runbook approve --from <key> [--from <key> ...] --file FILE --by <your name>`. It lasts 60 days, `--days` up to 180.
   `RUNBOOK_REFUSED <reason>` says what to change. Only the lead approves, never a lane.

`launch` and `reopen` then name at most two valid runbooks of the family in the footer. `rezong runbook list [<key>]`
shows them with their state; `changed` means the file was edited after the approval: approve it again.
Name lanes of one kind alike, with only a number or date at the end. `DISTILL_QUEUE_FAIL` after a close means the lane
is not on the list; the close itself stands, and `rezong distill <key>` works all the same.

## Pause and resume

`rezong pause <key> [--note]` / `rezong resume <key>` deliver `/goal pause` / `/goal resume`
via `herdr agent prompt --wait`, then confirm on screen (within 8 reads, 700 ms apart) by one
more line than before: `Goal paused.` / `Goal resumed.`, or `No active goal.` (also confirmed -
nothing to pause; such a lane cannot wake itself). `working`, `not-done` and `partial-claimed` lanes can be
paused; a lane that claimed all of its job is refused (exit 2): object to the claim first. A paused lane is never
continued by `watch`, and a partial claim it makes counts only after `resume`. The same holds after an unverified
pause, until you pause it again or `resume` it. Confirmed pause sets
status `paused` (remembering `pausedFrom`) and sends one `escape` when a turn is running.
Confirmed resume restores `pausedFrom` (default `working`) and resets activity. Unconfirmed or
not delivered: previous status kept, `PAUSE_UNVERIFIED`/`RESUME_UNVERIFIED`, exit 3.
`freshness` leaves paused lanes alone, but prints `PAUSED_BUT_WORKING <key> pane=<pane>` once
when one works on: look at the pane, then stop it there or `rezong resume` it.

## When a lane is stuck

**It asks, or reports a blocker** (`question`, `blocker`, `halted`). Answer yourself what the brief, the
repository or the owner's earlier words settle: `rezong tell <key> --text "..."`. What only the owner can
decide (money, taste, access, something that cannot be undone) goes to the job's thread at once, with the
choices numbered and your recommendation. Pass the answer on with `tell`.

**The pane is `blocked`** (`STUCK <key> pane=<pane> blocked=<n>m`, said once; `rezong sync`, column `agent_status`). The agent shows a question or a permission
prompt and `tell` does not reach it, on purpose: the text would count as the answer. Read it with
`herdr pane read <pane>`. If the brief covers it, answer in the pane (`herdr pane send-keys <pane> ...`),
once, and read the screen again. If it does not, it is the owner's decision.

**It does not answer** (`SILENT <key> pane=<pane> quiet=<n>m nudges=<n>`, said once). `freshness` has reminded it twice and
stops now. Read the pane and the lane's checkpoints: `tell` it what to do next, `reopen` it when its agent has ended, or
close it. A lane whose last report was a `question`, `blocker`, `halted` or `done` is not reminded at all until you
`tell` it something: it waits for you, and no line repeats that.

**It reports a bug in something else** (a tool, another repository, rezong). Reproduce it before you agree
or pass it on: run the command, see the failure. Then say what you saw. If it does not reproduce, tell the
lane so, with your output.

**The pane stopped** (`LOST`, `VANISHED`, `DEAD_PANE`, or a shell prompt where the agent was). Continue the same
session, do not start the job anew:

1. `herdr pane read <pane>` if the pane is still there: why did it stop? A full disk or a used-up quota
   stops the next one too.
2. `rezong checkpoints <key>`: what has already gone out and must not happen twice.
3. An agent that hangs still counts as running, and `reopen` refuses. Close its pane first
   (`herdr pane close <pane>`), but only when the screen has not changed for some minutes.
4. `rezong reopen <key>`. Without `--text` the lane is told to compare its checkpoints with the real state
   and go on; its done signals stay.
5. Tell the owner in the thread if it cost time. Stopped twice for the same reason: solve the reason first.

## Done-signal grammar

The `--done` text is signals joined by `" and "`; put quotes around an " and " that belongs
to a signal. Syntax errors are refused at launch.

| form | verified by | example |
|---|---|---|
| `merged <owner>/<repo>#<n>` or the pull request's address | `gh pr view` -> state MERGED; shows the merge commit | `merged acme/site#42` |
| `closed <owner>/<repo>#<n>` or the issue's address | `gh issue view` -> state CLOSED | `closed https://github.com/acme/site/issues/17` |
| `published <name>@<version>` | `npm view` prints exactly the version | `published @acme/site@1.3.0` |
| `file <path> [sha256=<hex>] [json:<field>=<value> ...]` | the file exists and matches; relative paths start from the lane's folder | `file out/result.json json:failed=0` |
| `url <address> [status] ["body pattern"]` | GET answers with the status (default 200) and a matching body | `url https://acme.dev/health 200 "ready"` |
| `cmd <program> [argument ...]` | exits 0 within 2 minutes, run in the lane's folder | `cmd bun test` |

`cmd` runs without a shell: for pipes, `&&`, variables or globs write
`cmd sh -c '<command line>'`.

Combined example: `--done "merged acme/site#42 and cmd bun test"`. Every check runs live
on each verification; nothing is cached.

## Exit codes

0 ok · 2 verification failed (close/object-done) · 3 startup, pause/resume, tell or merge unverified, or reports still waiting after `inbox --flush` ·
4 can-launch hold · 5 refused by the review or merge gate · 1 usage or unexpected error.
