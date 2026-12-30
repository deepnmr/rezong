# Rezong setup

Everything a fresh host needs before the lead can run in Rezong mode.

## 1. Install the programs

```sh
# herdr - the terminal multiplexer that holds every lane tab
curl -fsSL https://herdr.dev/install.sh | sh

# bun >= 1.5 - the runtime
curl -fsSL https://bun.sh/install | bash
```

numaru provides the `nmr` command, the agent that runs inside every lane (and the lead).
Install it per its own instructions and check `nmr --version` works. Also make sure `gh`
(for merged/closed signals) and `npm` (for published signals) are on PATH if those signal
kinds will be used.

## 2. Install rezong

```sh
git clone <rezong repo url> ~/project/rezong
cd ~/project/rezong
bun install
bun link        # exposes both `rezong` and `dori` on PATH
```

Without linking, every command also runs as `bun src/cli.ts <command> ...` from the repo.

## 3. Write ~/.rezong/config.json

The file is optional field by field; a missing file means all defaults, a malformed file is
a hard error. `REZONG_CONFIG` points at a different file. Example matching the built-in
defaults (JSON has no comments, so the explanation follows below):

```json
{
  "stateDir": "~/.rezong/state",
  "laneWorkspace": "ws-0001",
  "workspaces": [],
  "ignorePanes": [],
  "leadPane": "pane-0001",
  "defaultCwd": "~",
  "agentCommand": ["nmr", "--model", "{model}", "{prompt}"],
  "reopenCommand": ["nmr", "--session", "{session}", "{prompt}"],
  "defaultModel": "anthropic/claude-fable-5",
  "launchKeywords": "ulw set goal and work",
  "startupWaitSeconds": 180,
  "sessionsDir": "~/.numaru/agent/sessions",
  "nudgeAfterMin": 15,
  "postAfterMin": 20,
  "closeAfterMin": 5,
  "heavySlots": 2,
  "heavyMaxLoad": 80,
  "deadPanePatterns": ["has stopped", "no suitable jobs"],
  "guard": { "loadAlert": 150, "loadOk": 80, "memFreeMinPct": 20, "diskFreeMinGb": 50, "panesMax": 20 },
  "hooks": {}
}
```

Key by key (defaults in parentheses):

- `stateDir` (`~/.rezong/state`): where the lane registry, journals and the worklog live.
  `~` expands here, in `defaultCwd` and in `sessionsDir`.
- `laneWorkspace` (`""`): herdr workspace id new lane tabs are created in; `""` leaves
  placement to herdr. Fill with your real workspace id.
- `workspaces` (`[]`): restrict sweeps (`sync`, `freshness`, `dead-panes`) to these
  workspace ids; empty means all.
- `ignorePanes` (`[]`): pane ids the sweeps never touch; put your own plain shells here, or
  `dead-panes` names each of them once as `UNKNOWN_PANE`.
- `leadPane` (`""`): the lead's own pane id; lanes are told to report here. Set it - find
  it with `herdr pane list` from inside the lead.
- `defaultCwd` (home): where lanes start when `launch --cwd` is not given.
- `agentCommand` (`["nmr","--model","{model}","{prompt}"]`): argv template for the lane
  agent; `{model}` and `{prompt}` are replaced as whole arguments, never shell-split.
- `reopenCommand` (`["nmr","--session","{session}","{prompt}"]`): the same for `reopen`, which
  continues a recorded session. A flag you add to `agentCommand` belongs here too.
- `defaultModel` (`"anthropic/claude-fable-5"`): used when `launch --model` is absent.
- `launchKeywords` (`"ulw set goal and work"`): prepended to every lane prompt.
- `startupWaitSeconds` (`180`): how long `launch` waits for a ready agent with an active goal.
- `sessionsDir` (`~/.numaru/agent/sessions`): the numaru session store, read for the lane
  goal check and session ids.
- `nudgeAfterMin` (`15`) / `postAfterMin` (`20`): freshness thresholds - minutes of quiet
  before a lane is nudged, resp. before its latest report is posted to the thread.
- `closeAfterMin` (`5`): minutes between a done claim and the automatic close in `watch`;
  also the object-done window.
- `heavySlots` (`2`) / `heavyMaxLoad` (`80`): concurrent `heavy` jobs and the 1-minute load
  above which no new one starts.
- `deadPanePatterns` (`["has stopped","no suitable jobs"]`): screen substrings that mark a
  dead agent pane for `dead-panes`, in any letter case.
- `guard` (`loadAlert:150, loadOk:80, memFreeMinPct:20, diskFreeMinGb:50, panesMax:20`):
  host thresholds for `guard` and `can-launch`. `can-launch` holds when `panesMax` panes are
  open; `0` switches that limit off.
- `hooks` (`{}`): argv templates - `threadReply` (`{thread}`, `{text}`) posts a lane
  report to its thread, `threadDone` (`{thread}`, `{key}`, `{text}`) announces a verified
  close, `transcribe` (`{file}`) backs the `transcribe` command. A typical `threadReply`:
  `["rezong", "send", "telegram", "--to", "<chat id>", "--text={text}", "--thread={thread}", "--literal"]`
  (the `=` keeps a text that starts with dashes in one piece, and `--literal` lets a report that quotes `$(` through, which `send`
  otherwise refuses). Give lanes the `thread=` value of the
  `INBOUND` line as it stands, `<chat>:<topic>` or `<chat>`: `send telegram` takes both, answers in
  the chat the ref names, and treats an empty thread as none. For a private chat `--to` must be that
  chat's id. `freshness` posts only when the hook and the lane's thread are both set.
  Local paths and pane ids in `{text}` arrive as `[path]` and `[pane]`; `rezong send` itself sends
  your text as it is.

A ready-made example is at [config.example.json](config.example.json). Unknown fields are
ignored; values of the wrong type fall back to that key's default.

## 4. Environment variables

Each `REZONG_*` variable falls back to the same name with the `DORI_*` prefix (older
installs exported those). An older install that only has `~/.dori/config.json` keeps working
from that folder, state included, until `~/.rezong` holds a config file or a state folder.

| variable | meaning |
|---|---|
| `REZONG_CONFIG` | path of the config file (default `~/.rezong/config.json`) |
| `REZONG_STATE_DIR` | overrides `stateDir` from the file |
| `REZONG_LEAD_PANE` | overrides `leadPane` from the file |
| `REZONG_SLACK_TOKEN` | Slack token for `send slack` (`--file` needs the `files:write` scope, `react` needs `reactions:write`) |
| `REZONG_SLACK_COOKIE` | optional `d` cookie when using a Slack user token |
| `REZONG_TELEGRAM_TOKEN` | Telegram bot token for `send telegram` and `inbound telegram` |
| `REZONG_TELEGRAM_OWNER_ID` | numeric user id; only this sender's messages pass `inbound` |
| `REZONG_TELEGRAM_GROUP_ID` | optional: restrict inbound to this chat id |
| `REZONG_TELEGRAM_TOPIC_ID` | optional: restrict inbound to this forum topic id |
| `REZONG_DISCORD_TOKEN` | Discord bot token for `send discord` |

## 5. Load the numaru layer

This repo is a numaru layer (level 2, above the work layer). Either load it for one run:

```sh
nmr --layer ~/project/rezong --trust-layer
```

or install it permanently: place (or symlink) the repo under `~/.numaru/agent/layers` and
run `nmr layer trust` so numaru accepts it. The layer brings this skill and the lane CLI
into every session.

## 6. Start the monitors

From the lead session itself, so that their lines wake the lead. In numaru call the `monitor` tool
once per row:

```
monitor op="command" title="rezong watch"      command="rezong watch"                   pattern="^[RLP]"
monitor op="command" title="rezong freshness"  command="rezong freshness --loop 5"      pattern="^[LNP]"
monitor op="command" title="rezong dead-panes" command="rezong dead-panes --loop 5"     pattern="^[DU]"
monitor op="command" title="rezong guard"      command="rezong guard --loop 5"          pattern="^HOST_GUARD"
monitor op="command" title="rezong inbound"    command="rezong inbound telegram --loop" pattern="^INBOUND[ _][tER]"
```

The last one only when Telegram is the messenger. In a herdr pane of their own the commands run just
as well, but nothing they print reaches the lead. The monitors end with the lead session; numaru
offers to restore them when the session is resumed, otherwise start them again. If `monitor` refuses
because of a running read-only helper, wait for the helper first.

Check the whole setup with `rezong boot` (read-only summary; exit 1 when state or config
is unreadable) and `rezong sync` (lane table plus `VANISHED`/`UNREGISTERED` drift lines).
