# Keys, parking and done

[← Docs](README.md)

## Keys

`j`/`k` or arrows move · `]`/`[` (or `PageDown`/`PageUp`, the wheel, a swipe, or the pager) turn the page when the list does not fit the window (nothing scrolls; one wheel or trackpad gesture turns one page, and the page always follows the selection) · `Cmd/Ctrl+K` command palette (fuzzy-find a session by name or by what it was asked and last said, or run any key action; `>` commands only, `@` sessions only, `#` projects only) · `T` (Shift+T) cycle the theme: HUD (the default), Synthwave, Blueprint, Assistant core (remembered per browser; each is also a palette command; Assistant core draws its center dial when lanes are on and the window is at least 1360px wide) · `b` show/hide the project rail (wide windows) · `l` queue lanes: three columns (Needs you / ready for review, Working, Idle / no signal) or the single list (remembered; each lane pages on its own: the wheel or a swipe turns the lane under the pointer, `]`/`[` the selected lane (or the longest one when that fits), and each heading has its own arrows, marked when a row that needs you is on another of its pages; `←`/`→` step between lanes, a narrow window shows the list; an opt-in **scroll** chip beside `lanes`, or `Queue lanes: scroll or turn pages` in the palette, makes each lane scroll instead of turning pages, with cards cut off at the edge and a heading dot when a row that needs you is off screen) · `e` collapse/expand the event ticker · `E` (Shift+E) open/close the event list · `N` (Shift+N) open/close the Notification Center (durable actionable alerts, mark read, clear, and opt-in desktop alerts) · `Tab`/`Shift+Tab` cycle Queue → Roles → Parked → Schedule → Costs (`1`–`5` or `q`/`t`/`p`/`s`/`$` jump straight there; not while typing in a box) · `i` jump to the interface session · `v` visibility toggle (Queue: show/hide sub-agents · Roles: show/hide parked sessions, hidden by default · Costs: by project/manager; remembered) · `D` (Shift+D) Roles: show/hide done sessions (those active in the last 7 days, dimmed in place under their manager; hidden by default; remembered) · `m`/`w` queue role filter (managers / workers only; again to clear; remembered) · `h` cycle queue harness filter (All / Claude Code / Antigravity; remembered) · `f` queue filter chord (`c` Claude, `a` Antigravity, `m`/`w` role, `s` sub-agents, `x` clear) · `0` clear all queue filters · `g` pick a project filter (All first, then A to Z; type to narrow; `Shift+Enter` adds or removes the highlighted project and keeps the picker open, so you can filter on several; remembered; blocked sessions in other projects stay counted) · Shift/Cmd/Ctrl-click a project chip or rail gauge to add it to the filter or take it out · `G` All projects, again to go back to the last ones · `Enter` open in Claude (on a Roles-view checkout card: the session holding it) · `Shift+Enter` or Shift+double-click: on a manager with a blocked worker, open that worker · `a` in Roles, on a manager: attach sessions to it as workers; on a worker or unclassified session: choose its manager · `C` (Shift+C) in Roles: make every unclassified session a worker · `n` new session (role, then runtime) · `H` hand off selected session to a fresh context (`c` Claude, `a` Antigravity) · `R` review worker branch in a fresh read-only session (`c` Claude, `a` Antigravity) · `r` rename
(overlay; Esc cancels; empty restores the app title) · `P` park (Shift+P) · `d` done · `u` unpark · `y` acknowledge a Ready for review card · `z` undo ·
`p` parked view · `s` schedule (`-`/`=` widen/narrow its window) · `$` costs (`v` project/manager, `-`/`=` range) · `/` search the role tree · `?` key sheet.

`n` starts a new session in the selected session's repo (its root, not its worktree), or in no particular folder
when nothing is selected. It asks two things in turn:

1. **Role:** `i` interface, `m` manager, `w` worker, `p` or `Enter` plain.
2. **Runtime:** `c`, `Space` or `Enter` for Claude Code (via `claude://code/new`), `a` for Antigravity.

The role's tag is prefilled in the prompt box and never sent for you. `H` and `R` ask only for the runtime.

`H` (Shift+H) hands off the selected session in Queue, Roles, or Parked to a fresh context (`c` Claude or `a` Antigravity), preserving its `[zarvis: role=...]` tag and parent manager, launching workers in their live worktree (falling back to repo root) and managers in repo root, with branch, linked PR/MR, and park/handoff context prefilled (never auto-sent). High-context worker cards (`warn`/`hot`) and Parked cards also show a **Hand off (fresh worker)** button.

`R` (Shift+R) launches an independent read-only review session (`c` Claude or `a` Antigravity) in the repo root against a worker's branch or linked PR/MR.

## Park and done

`P` (Shift+P) parks the selected session: a one-line reason, an optional wake condition (wake date `YYYY-MM-DD`, or **Wake on PR/MR event**), and a handoff note (Enter or ⌘/Ctrl+Enter saves). A parked session leaves the "Needs you"
queue and shows dim with a hollow dot in the role tree; a *blocked* parked session still appears in
the queue, marked. When its wake date passes or a linked PR/MR enters an actionable state (`ci_failed`, `conflicts`, `changes_requested`, `unresolved`, `ready_to_merge`, `merged`, or `closed`) observed after parking, it is marked **wake ready** and returns to the queue.
`u` (or `P` again) unparks. `d` marks a session done: hidden everywhere unless you search the role
tree (`/`) or press `D` on the Roles page, which shows the ones active in the last 7 days, struck through
under their manager. `d` on a done session brings it back. `z` undoes the last park, unpark, done or acknowledge.

## Acknowledge

`y` (or the **✓ Acknowledge** button, or the command palette) on a Ready for review card means "I've seen it". The
card leaves Ready for review, sits as Idle (third lane, or the Idle section) marked **✓ acknowledged**, and is neither
parked nor done. It comes back when the session finishes another turn or posts a new report; a manager, the interface
or an unclassified session also comes back when another PR of its becomes ready to merge. A card that needs you cannot
be acknowledged, and `Enter` (opening it) does not acknowledge. Acknowledgements are kept in `~/.zarvis/state.json`
(for up to 30 days, and never less than 7).

`p` opens the **Parked** view: every parked session with its reason, when and by whom it was parked
(a manager's name, or "by hand"), the wake date, and the full handoff note. `/` searches names,
reasons and notes; `u` unparks the selected one.

### Managers parking their own workers

A manager can park or mark done a finished worker so it drops out of your attention:

```bash
npm run park -- park <workerSessionId> --by <managerSessionId> --reason "PR 7 merged" --note "..." [--wake YYYY-MM-DD|pr]
npm run park -- unpark <workerSessionId> --by <managerSessionId>
npm run park -- done <workerSessionId> --by <managerSessionId>
npm run park -- undone <workerSessionId> --by <managerSessionId>
npm run park -- done-children --by <managerSessionId>
npm run park -- list [--by <managerSessionId>]
```

A manager can also park or mark done **itself**, with its own id as both target and `--by`, once every
worker of its own is parked, done or archived (else refused unless `--force`). On self-park `--note` is
required, and the blocked/working check is skipped since a session acting on itself is always mid-turn:

```bash
npm run park -- park <managerSessionId> --by <managerSessionId> --reason "all PRs merged" --note "..."
npm run park -- done <managerSessionId> --by <managerSessionId>
```

A **worker** on `Reporting: user review` can likewise park or mark done **itself** (and only itself —
never siblings, its manager or the interface) once the user confirms completion in its session. Self-park
requires `--note`:

```bash
npm run park -- park <workerSessionId> --by <workerSessionId> --reason "user merged" --note "..."
npm run park -- done <workerSessionId> --by <workerSessionId>
```

**Subagents of a non-manager parent.** Antigravity tags every plain `invoke_subagent` child (a one-off
skill run, a swarm member) as a worker of whoever spawned it, even when that parent is a worker or an
unclassified session, and a one-shot child never runs again to park itself. So a worker or unclassified
session may also park, unpark, mark done or `done-children` its own **direct** child workers, once they are
finished: a busy (blocked or working) child is refused even with `--force`. It can never act on anyone
else's workers or on its own manager.

```bash
npm run park -- done <subagentId> --by <parentSessionId>
npm run park -- done-children --by <parentSessionId>
```

It writes the same `parked` and `done` entries as the UI (plus `parkedBy`), straight to `~/.zarvis/state.json`,
so it works with the server stopped and a running server picks it up within a second. Both Claude Code
desktop records and Antigravity sessions are recognized; ids may be CLI/Antigravity session ids or the
app's `local_…` ids. Guardrails: `--by` is required and must be a manager (or a worker acting on itself, or a worker or
unclassified parent acting on its own finished subagents);
for a manager the target must be a worker of that manager according to Zarvis's classification, or the
manager itself (never the interface or another manager); a session that is blocked or working per its
hook markers is refused unless acting on itself or passing `--force` (`done-children` likewise refuses if
any open child is blocked or working unless `--force`); `--dry-run` validates and prints what it would do.
A refusal exits 1 with one line why. Parked workers are only counted in `~/.zarvis/roster.md` and `npm run roster -- mine`; find them with
`npm run roster -- list --manager <id> --all`, `list --query "words" --all` (it searches the notes) or `get <id>`.

**Auto-unpark.** While the server runs, a parked session that starts a new turn (a prompt submitted after
it was parked) is unparked and a ticker line says so. A session parked mid-turn is not caught by that
turn, only by its next prompt. With the server stopped nothing unparks until it runs again.

The `zarvis-manager` skill tells managers when to park (their own workers, only once finished,
checked, and idle) and how. `npm run setup` fills in the absolute path of this clone in the
installed copy of that skill, so re-run it if you move the clone.

State lives in `~/.zarvis/state.json` (`parked`, `done`); nothing is written to Claude's files.
Endpoints: `POST /api/park`, `/api/unpark`, `/api/done`. Ticket-status wake conditions are not built.
