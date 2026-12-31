# Rezong setup

Everything a fresh host needs before the lead can run in Rezong mode. Two questions go to the owner before
you install anything; ask them together and wait for the answers:

1. What shall I be called? (SKILL.md, "Naming")
2. Which messenger: Telegram, Slack or Discord? Telegram is the one to recommend: there `rezong` reads every topic
   and shows voice messages and edits. On Discord it reads the channels of the config, but not the threads in them
   unless each is listed. On Slack it reads the channels of the config and every thread it wrote into. Say this before
   they choose.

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
  "nudgeAfterMin": 10,
  "postAfterMin": 20,
  "closeAfterMin": 5,
  "continueMax": 2,
  "continueMaxHours": 3,
  "heavySlots": 2,
  "heavyMaxLoad": 80,
  "deadPanePatterns": ["has stopped", "no suitable jobs"],
  "guard": { "loadAlert": 150, "loadOk": 80, "memFreeMinPct": 20, "diskFreeMinGb": 50, "panesMax": 20 },
  "inbound": {},
  "hooks": {}
}
```

Key by key (defaults in parentheses):

- `stateDir` (`~/.rezong/state`): where the lane registry, journals and the worklog live.
  `~` expands here, in `defaultCwd`, in `sessionsDir` and in `runbooksDir`.
- `laneWorkspace` (`""`): herdr workspace id new lane tabs are created in; `""` leaves
  placement to herdr. Fill with your real workspace id.
- `workspaces` (`[]`): restrict sweeps (`sync`, `freshness`, `dead-panes`) to these
  workspace ids; empty means all.
- `ignorePanes` (`[]`): pane ids the sweeps never touch; put your own plain shells here, or
  `dead-panes` names each of them once as `UNKNOWN_PANE`.
- `leadPane` (`""`): the lead's own pane id; lanes are told to report here. Set it - find
  it with `herdr pane list` from inside the lead.
- `defaultCwd` (home): where lanes start when `launch --cwd` is not given.
- `runbooksDir` (`""`): where approved runbooks are kept; `""` means `runbooks` below `stateDir`.
- `agentCommand` (`["nmr","--model","{model}","{prompt}"]`): argv template for the lane
  agent; `{model}` and `{prompt}` are replaced as whole arguments, never shell-split.
- `reopenCommand` (`["nmr","--session","{session}","{prompt}"]`): the same for `reopen`, which
  continues a recorded session. A flag you add to `agentCommand` belongs here too.
- `defaultModel` (`"anthropic/claude-fable-5"`): used when `launch --model` is absent.
- `launchKeywords` (`"ulw set goal and work"`): prepended to every lane prompt.
- `startupWaitSeconds` (`180`): how long `launch` waits for a ready agent with an active goal.
- `sessionsDir` (`~/.numaru/agent/sessions`): the numaru session store, read for the lane
  goal check and session ids.
- `nudgeAfterMin` (`10`) / `postAfterMin` (`20`): freshness thresholds - minutes of quiet
  before a lane is nudged (again after twice as many; after four times as many the lead gets `SILENT`), resp. minutes since the last post after which its newest report goes to the thread.
- `closeAfterMin` (`5`): minutes between a done claim and the automatic close in `watch`;
  also the object-done window.
- `continueMax` (`2`) / `continueMaxHours` (`3`): how often, and until how long after the work began,
  `watch` sends a lane on by itself after a partial claim. `continueMax` `0` leaves every one to the lead.
- `heavySlots` (`2`) / `heavyMaxLoad` (`80`): concurrent `heavy` jobs and the 1-minute load
  above which no new one starts.
- `deadPanePatterns` (`["has stopped","no suitable jobs"]`): screen substrings that mark a
  dead agent pane for `dead-panes`, in any letter case.
- `guard` (`loadAlert:150, loadOk:80, memFreeMinPct:20, diskFreeMinGb:50, panesMax:20`):
  host thresholds for `guard` and `can-launch`. `can-launch` holds when `panesMax` panes are
  open; `0` switches that limit off.
- `inbound` (no owners): per platform the user ids that give orders and the channels to listen in, as
  strings: `"inbound": { "telegram": { "owners": ["123456789"], "channels": ["-1001234567890"] } }`.
  `inbound <platform>` does not start without an owner. On Telegram no `channels` means every chat the
  owner writes in, and `"<chat>/<topic>"` is one topic. Discord needs at least one channel, or a
  thread as `"<channel>/<thread>"`; other threads of a channel are not read. Slack needs at least one
  channel; threads `rezong` wrote into are followed without being listed.
- `hooks` (`{}`): argv templates - `threadReply` (`{thread}`, `{key}`, `{text}`) posts a lane
  report to its thread, `threadDone` (`{thread}`, `{key}`, `{text}`) announces a verified
  close, `transcribe` (`{file}`) backs the `transcribe` command. These two serve every platform:
  `"threadReply": ["rezong", "reply", "--thread={thread}", "--text={text}", "--literal"]` and
  `"threadDone": ["rezong", "thread-done", "--thread={thread}", "--text={text}", "--literal"]`
  (the `=` keeps a text that starts with dashes in one piece; `--literal` lets a report that quotes
  `$(` through, which is refused otherwise). Give lanes the `thread=` value of the `INBOUND` line
  as it stands, `<platform>:<channel>/<thread>`. Lanes registered with the older Telegram form
  `<chat>:<topic>` keep working, and so does an older hook with `send telegram --to ...`. Lanes
  registered with a thread id alone (a Slack `ts`, a Discord thread, a Telegram topic without its chat) need the
  older hook, which names their channel.
  `thread-done` posts the text, then marks the thread as finished: a check on the first message (Slack), the
  topic closed (Telegram), the thread archived (Discord). When only the mark fails, `watch` prints `HOOK_NOTE`.
  `freshness` posts only when the hook and the lane's thread are both set.
  Local paths and pane ids in `{text}` arrive as `[path]` and `[pane]`, and `threadReply` gets no line with a
  secret, an email address, a phone number, a long id or an order to an agent: a last line counts what was
  left out, the full report is in the lane's `<key>.reports.jsonl`. `rezong send` and `rezong reply` themselves send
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
| `REZONG_SLACK_TOKEN` | Slack token for `send slack` and `inbound slack` (`--file` needs the `files:write` scope, `react` needs `reactions:write`) |
| `REZONG_SLACK_COOKIE` | optional `d` cookie when using a Slack user token |
| `REZONG_TELEGRAM_TOKEN` | Telegram bot token for `send telegram` and `inbound telegram` |
| `REZONG_TELEGRAM_OWNER_ID` | optional: one owner, instead of `inbound.telegram.owners` in the file |
| `REZONG_TELEGRAM_GROUP_ID`, `REZONG_TELEGRAM_TOPIC_ID` | optional: one chat and one topic, instead of `inbound.telegram.channels` |
| `REZONG_DISCORD_TOKEN` | Discord bot token for `send discord` and `inbound discord` |
| `REZONG_SLACK_API_URL`, `REZONG_TELEGRAM_API_URL`, `REZONG_DISCORD_API_URL` | optional: another address for the API, such as a proxy or a test server. It receives the token |

## 5. Connect the messenger

The owner creates the bot, since it belongs to their account; you give the steps one at a time and wait after
each. Tokens never go into the chat: the owner puts them into the environment the lead starts from (for example
a file only they can read, sourced by their shell), and you check only that the variable is set. A token that
did land in a chat is revoked and made anew.

### Telegram

1. In Telegram, open `@BotFather`, send `/newbot`, give the display name (the name from question 1) and a user
   name ending in `bot`. The token it answers with is `REZONG_TELEGRAM_TOKEN`.
2. The owner writes any message to the new bot; a bot cannot begin a conversation.
3. `inbound.telegram.owners` takes the owner's numeric id (`message.from.id` in the bot's `getUpdates` answer).
   Read it before `inbound` runs, and check the name beside it: this id decides who gives orders.
4. For one topic per job: a group with topics switched on, the bot in it with the right to manage topics (for
   `rezong thread`), the group's id in `inbound.telegram.channels`. In a
   group a bot sees only commands and replies to itself, until `/setprivacy` in BotFather is turned off (then
   take the bot out of the group and add it again) or the bot is an admin.

### Slack: bot token or user token

Let the owner choose; show them this:

| | bot token (`xoxb-`) | user token (`xoxp-`) |
|---|---|---|
| writes as | an app with its own name and picture, marked as an app | the person the token belongs to |
| sees | the channels it was invited to | everything that person sees, private messages too |
| costs | no seat; a free workspace allows only a limited number of apps | nothing for the owner's own account; an account just for Rezong takes a seat on a paid plan |
| shown as online | by a switch in the app's settings (App Home) | like the person: only while that account is active |
| if it leaks | the app's rights in its channels | everything that person can do |

Recommend the bot token unless the owner needs something only the other can do. Prices and limits change:
look at Slack's current page before you name a number.

- Bot token: api.slack.com/apps, "Create New App", "From scratch"; under "OAuth & Permissions" add the bot scope
  `chat:write`, plus `reactions:write` for `react` and `files:write` for `send --file`,
  and to read `channels:history` (private channels `groups:history`, direct messages `im:history`); install to the workspace; the "Bot User OAuth Token" is `REZONG_SLACK_TOKEN`. Then invite the bot
  into the channel (`/invite @name`).
- To read: the owner's member id (profile, "Copy member ID", `U...`) and the channel ids (`C...`, channel details) go
  into `inbound.slack`. The first run of `rezong inbound slack` only notes where each channel stands; what is written
  after it arrives. It needs a bot token, or a user token of an account of Rezong's own: with the owner's token it
  could not tell the owner's messages from its own, and refuses.
- User token: the same app with these scopes under the *user* scopes; the "User OAuth Token" is
  `REZONG_SLACK_TOKEN`. `REZONG_SLACK_COOKIE` is needed only for a token taken from a browser session, which
  carries the person's whole login: do not suggest it.

### Discord

1. discord.com/developers/applications, "New Application" with the name from question 1; under "Bot" create the
   token: `REZONG_DISCORD_TOKEN`.
2. Under "OAuth2" make an invite link with the scope `bot` and the permissions to view channels, send messages,
   send messages in threads, create public threads, manage threads (`rezong thread`), add reactions and read the
   message history (`rezong react`, `inbound`), no more. The owner opens it and picks the server.
3. `--to` takes the channel id (Developer Mode on, right click, "Copy Channel ID"). The bot is not shown as
   online: `rezong` works over HTTP and keeps no connection open.
4. To read: under "Bot" switch on "Message Content Intent" (without it every text arrives as `"<media>"`), then put
   the owner's user id ("Copy User ID") and the channel ids into `inbound.discord`, as strings. The first run of
   `rezong inbound discord` only notes where each channel stands; what is written after it arrives.

### Picture

The default is `skills/rezong-mode/assets/rezong-avatar.png`; the owner may give another. Telegram: `/setuserpic`
in BotFather. Slack: the app's "Basic Information", "Display Information". Discord: the application's icon, and
the picture under "Bot".

### First greeting

```sh
rezong send telegram --to <chat id> --text "..."    # or slack / discord; prints SENT <id>
```

One short message in the owner's language: your name, that you listen here (only if you really do), and one
example of what to send. Setup of the messenger is finished when the owner has seen it **and** you have read
their answer; `SENT` alone proves only the one direction. Now set `hooks.threadReply` and `hooks.threadDone` as shown in step 3.

## 6. Load the numaru layer

This repo is a numaru layer (level 2, above the work layer). Either load it for one run:

```sh
nmr --layer ~/project/rezong --trust-layer
```

or install it permanently: place (or symlink) the repo under `~/.numaru/agent/layers` and
run `nmr layer trust` so numaru accepts it. The layer brings this skill and the lane CLI
into every session.

## 7. Start the monitors

From the lead session itself, so that their lines wake the lead. In numaru call the `monitor` tool
once per row:

```
monitor op="command" title="rezong watch"      command="rezong watch"                   pattern="^[RLPHTW]"
monitor op="command" title="rezong freshness"  command="rezong freshness --loop 5"      pattern="^[LNPST]"
monitor op="command" title="rezong dead-panes" command="rezong dead-panes --loop 5"     pattern="^[DUT]"
monitor op="command" title="rezong guard"      command="rezong guard --loop 5"          pattern="^[HT][OI]"
monitor op="command" title="rezong inbound"    command="rezong inbound <platform> --loop" pattern="^INBOUND[ _][tdsER]"
```

The last one once for each messenger in use, with its name. In a herdr pane of their own the commands run just
as well, but nothing they print reaches the lead. The monitors end with the lead session; numaru
offers to restore them when the session is resumed, otherwise start them again. If `monitor` refuses
because of a running read-only helper, wait for the helper first.

Check the whole setup with `rezong boot` (read-only summary; exit 1 when state, config or a lane file
is unreadable) and `rezong sync` (lane table plus the drift lines `VANISHED`, `SESSION_CHANGED` and
`UNREGISTERED`; `--write` records the session ids it found).

## 8. Look around

Work may already be running on this host. Look, touch nothing yet:

1. `rezong sync`: every `UNREGISTERED <pane> session=<id> title=<title>` is an agent without a lane.
   `herdr pane read <pane>` shows what it is doing. Leave out your own pane (`leadPane`) and what the owner
   does not want touched (`ignorePanes`).
2. Which tools are there and signed in: `gh auth status`, `npm whoami`, `git --version`. A missing sign-in means
   that done signal cannot be used yet; say so.
3. Tell the owner in one message: which agents run and on what, which look finished or stuck, what is missing.
   Propose which ones to take over, numbered, and wait.
4. For each one they name, write the brief (what it is doing, what is still open) and a done signal that does
   **not** hold yet, then:

   ```sh
   rezong adopt <key> --pane <pane> --title T --brief FILE --done TEXT --thread REF
   ```

   Adopting starts nothing and tells the agent nothing. Let it know with `rezong tell <key> --text "..."` how to
   report and claim (`rezong report <key> ...`, `rezong claim-done <key> --evidence ...`). When its job is done,
   `close` closes only the adopted pane; other panes of its tab stay.
