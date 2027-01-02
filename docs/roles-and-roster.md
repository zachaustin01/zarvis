# Roles, interface session and roster

[← Docs](README.md)

## Roles

Every session is the **interface** (one), a **project manager**, or a **worker** (one layer under a
manager). The tree is Zarvis's own registry (`~/.zarvis/state.json`), not the app's spawn links.
Press `t` for the role tree, `q` or `1` for the queue.

- Tag by hand: `c`, then `i` / `m` / `w` / `x` (clear). In the tree, `Shift+C` makes every
  unclassified session a worker. From a terminal, use `npm run role` (see below).
- Tag at session start: put `[zarvis: role=manager]` (or `interface`; `worker parent=<session id>`, which loads the `zarvis-worker` skill) in the
  very first prompt, at its start (a mention later or mid-prompt is ignored; a leading `<system-reminder>` block or the desktop app's `<pasted_content>` wrapper is skipped first, as is a reminder just inside that wrapper, which the app adds to a prompt opened from a link such as a handoff, and so is the `Background (from the session that started this one):` section of a session started from another, up to its `Task:` line, where the brief must start with the tag). The hook records it under `~/.zarvis/roles/`; a hand-set role overrides it.
- Auto-promote on worker spawn: an untagged session that spawns a tagged worker (`[zarvis: role=worker ...]`, via `Agent` / `Task`, `start_session`, a `claude://code/new` link or `claude` CLI call in `Bash`, or Antigravity `swarm` / `invoke_subagent`) is automatically promoted to `manager` — both by the hook (`wx` write to `~/.zarvis/roles/`, never overwriting an existing tag) and by `classify()` whenever a live tagged worker names an unclassified parent or was spawned from it. An untagged session that spawns an *untagged* child is still only *suggested* as a manager, and a session explicitly cleared (`none`) is never promoted. Spawn links from the interface are ignored.
- Scheduled tasks: each run of a Claude Code scheduled task arrives wrapped in the app's
  `<scheduled-task name="..." file=".../SKILL.md">` envelope. The hook records every run under `~/.zarvis/runs/`
  with its task name, tag or no tag. A run needs no parent in its task file: unless its own parent is a live
  manager, it becomes a worker of its project's live manager (the project tag, else the folder; the most
  recently active manager if there are several). With no manager for the project it stays as it is. Earlier
  runs of the same task fold into the newest run's card (`↻ scheduled task <name> · N earlier runs`, a chip
  opens each) and into its roster line; a run that is blocked, working or parked keeps its own card. A role tag
  on the task file's first line still works (the app's preamble before it is skipped by reading the task file
  the envelope names); `x` (no role) keeps a run out of all this.
- A manager with a blocked worker is **waiting on worker** and Enter jumps to the worker, so a blocked
  leaf never appears once per tier. Rule breaks show a ▲ and never block anything.

### Role CLI

Set, clear or inspect roles in `~/.zarvis/state.json` from the command line (works with the server stopped, including for CLI-only or closed sessions that have no desktop record):

```bash
npm run role -- set <id> <interface|manager|worker|none> [--parent <managerId>] [--dry-run]
npm run role -- clear <id> [--dry-run]   # sets 'none' (same as `x` in the UI: overrides hook tags and spawn inference)
npm run role -- reset <id> [--dry-run]   # drops the manual entry in state.json (falls back to hook tag / spawn inference)
npm run role -- get <id> [--json]
npm run role -- list [--json]
```

`<id>` and `--parent` accept either a CLI session id or the desktop app's `local_…` id.

## Interface session

`npm run setup` also installs three skills from `skills/` to `~/.claude/skills/` and `~/.gemini/config/skills/`: `zarvis-interface`,
`zarvis-manager` and `zarvis-worker`, with the same rules as the hook: a differing existing
`SKILL.md` is backed up first, only Zarvis's own `SKILL.md` files are touched, re-running is safe, `--dry-run`
writes nothing, and `--skills-dir <dir>` (or `CLAUDE_SKILLS_DIR`) picks another folder. With
`--settings <file>` the skill goes to a `skills/` folder beside that file. `npm run uninstall-hook`
removes them. Other options: [Configuration](configuration.md#setup).

The skill tells an interface session its job: triage and route to project managers, orient from the
roster, what it may do, what to ask first, what never to do and how to hand work to a manager and
close the loop. `zarvis-manager` does the same for a project manager and its workers. `zarvis-worker` tells a worker
to work its whole brief in one turn and report to its manager once (done, blocked, or a named checkpoint), in a fixed shape. `n` then `i` then the runtime (`c` or `a`) opens a new session with
`[zarvis: role=interface]` and a line pointing at the skill prefilled in the prompt box (not sent); `n` then `m` does the same for a manager, with a pointer to `zarvis-manager` and the `mine` command; `n` then `w` prefills `[zarvis: role=worker]` and a pointer to `zarvis-worker`. Sessions already open need a restart to see a newly installed skill.

## Roster

Each role reads a small view, so what it costs to read grows with active work, not with history:

| View | For | Holds |
|---|---|---|
| `~/.zarvis/roster.md`, or `npm run roster -- index` | the interface | one entry per active manager: name, state, workers counted by state, project, ids; blocked workers by name; blocked or working sessions with no manager; checkouts and resources |
| `npm run roster -- mine --by <session id>` | a manager | its own entry, live workers and whether each is worth waking, parked count (and wake dates), the checkouts and locks it and its workers hold, its project's other live checkouts, up to 5 other active managers of the project |
| `npm run roster -- get <id>`, `list --query "words" --all` | anyone | any session, parked, archived or old; `get` prints a parked one's reason and whole handoff note, and `--query` searches them |

`get` and `mine` carry a [wake verdict](behaviour.md#wake-it-or-start-fresh) (`fresh: 210k tokens, idle 3h, about $1.70 to
wake`; `wake` in `--json`): check it before messaging an idle session.

Both views take `--json`. Without `--by`, `mine` uses `CLAUDE_CODE_SESSION_ID`.

**What leaves the index.** Parked detail and handoff notes are never in it. A manager with no activity of its own
or its workers for 7 days drops out, unless it or one of its workers is blocked or working, holds a live
checkout claim, holds or waits for a resource lock, or is parked with a wake set (`kept:` says which). The index lists
40 managers, then "N more"; those that must stay are listed even past that. Nothing is deleted.

The server keeps `roster.md` current; it refreshes on every classify and every few seconds. Duplicate untitled zero-activity `no signal` interface entries (for example left behind by CLI scratch or test runs) are suppressed whenever an active, titled or desktop-backed interface exists; use `npm run role -- clear <id>` to clear stale hook tags permanently. A manager session is an ordinary Claude session that knows nothing
about Zarvis, so `n` then `m` prefills its first prompt with the role tag, a pointer to the `zarvis-manager` skill and
the `mine` command.

### Session lookup

The roster file is an index of managers; to name *any* session (the interface asking "which managers
are active?") use the lookup CLI, which does the same join as the dashboard (CLI id → the app's record →
title, hand-set name, role, parent manager, project, branch, running state) and needs no server:

```bash
npm run roster -- list [--query "words"] [--role manager] [--manager <id>] [--running live|unknown|archived] [--all] [--json]
npm run roster -- list --ticket KEY                 # claims, content matches and branch names for one ticket
npm run roster -- list --source antigravity         # all | claude | antigravity
npm run roster -- get <id> [--json]   # CLI id, the app's local_… id, or a unique prefix
npm run roster -- mine [--by <id>] [--json]   # a manager's own view
npm run roster -- index [--json]      # the interface's view, as in roster.md
```

`--field prompt,reply,title` narrows where `--query` looks, and `--exclude-branch` skips branch names.

`--query` finds sessions by content: every word must hit a session's name, project, branch, park note, link
labels, **first prompt** or **last assistant reply** (read from the head and tail of its transcript, whole-word
substring matches, nothing fuzzy across prose), best match first, with `asked:` and `last said:` lines. It searches
the same default scope as `list` (add `--all` for older or archived sessions). The dashboard palette (`Cmd/Ctrl+K`)
matches the same text and quotes the hit when the name did not match. For anything deeper the interface falls back
to the app's `search_session_transcripts`.

It is read-only. `running` is `live` (a fresh hook signal; `state` says blocked / working / idle),
`unknown` (no signal: the app shuts idle session processes down, so "idle" and "closed" look the same),
or `archived`. Zarvis never guesses "not running". The `zarvis-interface` and `zarvis-manager` skills
tell agents to use this instead of reading `~/.zarvis`. `roster.md` now also carries each
interface/manager's app id and state, and points at this command.
