<p align="center">
  <img src="skills/rezong-mode/assets/rezong-avatar.png" alt="Rezong" width="120">
</p>

# Rezong

Send a job from your phone, get it back finished.

Rezong is a coding agent you reach by chat (Slack, Telegram or Discord). Small questions it
answers itself; a longer job becomes a "lane": a [numaru](https://www.npmjs.com/package/numaru) (`nmr`) session working in its own
[herdr](https://herdr.dev) tab. When you open a lane you also say what will show that it is finished - a
merged PR, a closed issue, a published version, a file or a command that succeeds. Rezong looks for exactly
that before it closes the tab, so an agent saying "done" is not enough.

It ships as an agent skill (`skills/rezong-mode`) plus a small Bun + TypeScript CLI called `rezong`,
with no runtime dependencies. It also carries a numaru layer manifest, so the skill loads as a level-2
layer on top of the numaru work layer.

The idea of one messenger bot and lanes with proven completion comes from "dori mode". This code is an MIT
implementation of its own against the herdr CLI and the numaru session format; see `docs/SPEC.md` for the full behavioral contract.

## Install

```sh
git clone https://github.com/deepnmr/rezong.git && cd rezong
bun install
bun link        # puts `rezong` (and the `dori` alias) on your PATH
```

Requirements: [bun](https://bun.sh) >= 1.5, [herdr](https://herdr.dev), `nmr` (numaru) as the agent,
`gh` for PR/issue done signals, `npm` for published signals.

Load the skill into numaru either way:

```sh
nmr --layer /path/to/rezong --trust-layer      # this run only
# or install it: copy/symlink the repo to ~/.numaru/agent/layers/rezong and run: nmr layer trust <abs path>
```

Then open `nmr` inside herdr and say "Rezong mode". Setup from zero is in
`skills/rezong-mode/references/setup.md`.

## How it works

```
owner ──(Slack/Telegram/Discord thread)── lead session (Rezong)
                                            │  rezong launch <key> --brief job.md --done "merged o/r#1"
                                            ▼
                               lane = nmr session in its own herdr tab
                                            │  reports, checkpoints, claim-done --evidence ...
                                            ▼
                    rezong watch: objection window, live signal verification, close
```

- `rezong launch` assembles the brief plus a footer that tells the lane how to report, checkpoint and
  claim; startup is verified against herdr's agent status and numaru's own goal record.
- `rezong freshness / dead-panes / guard` keep lanes honest and the host healthy.
- Every config key and command is documented in `skills/rezong-mode/references/` and `docs/SPEC.md`.

## Configuration

`~/.rezong/config.json`, all fields optional (`skills/rezong-mode/references/config.example.json`).
`REZONG_CONFIG` / `REZONG_STATE_DIR` override; every `REZONG_*` variable falls back to its `DORI_*` name.

## Development

```sh
bun test          # hermetic: fake herdr/gh/npm/network
bun run typecheck
```

MIT (c) 2026 the rezong authors.
