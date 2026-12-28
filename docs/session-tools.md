# Session tools: links, reports, schedule, costs, claims, resource locks, events, cues

[← Docs](README.md)

## Session links

A session can attach links (a Dagster run, a served page, a PR, a report) to its own card. They show as small
cyan chips on the card in the queue and the role tree (three, then `+N` to show all); clicking one opens it in a
new tab and does not open the session. The palette finds a session by a link's label or host.

```bash
npm run link -- add https://dagster.example.com/runs/abc --label "Dagster run" --by <session id>
npm run link -- list [--by <session id>] [--json]
npm run link -- remove <url|number> [--by <session id>]
```

`--by` takes the CLI session id or the app's `local_…` id; without it the CLI uses `CLAUDE_CODE_SESSION_ID`
when the session's environment has it, otherwise it needs `--by`. Links live in `~/.zarvis/links/<session id>.json`
(under `ZARVIS_HOME`), up to 8 per session (the oldest drops); posting a URL again updates its label and moves it
last. A label is one line, 60 characters; a URL is at most 300 characters. URLs are untrusted: only `http:` and
`https:` are accepted (`localhost` too), as are file paths (`add /abs/path`, `~/x`, or relative to the cwd; stored as `file:///…`), with no spaces, control characters or `user:password@`, and the server and
the page both re-check before rendering. A file chip (▤) is a button, never a `file:` href: clicking asks the server to open it, and the server only acts on a file link that session posted and that exists. Documents and images open (html, pdf, png, jpg, svg, md, txt, csv, json, log, audio/video); anything else (a `.command`, `.app`, script) is only revealed in the file manager, and Shift-click always reveals. Links survive park and are removed with the session at SessionEnd (an idle worker's are kept until `/clear`).
`npm run roster -- get|list` shows them (`links` in `--json`). Sessions only learn about `npm run link` after
`npm run setup` copies the updated skills.

Files a session sends with `SendUserFile`, artifacts it publishes with `Artifact` (a publish, not list/read/delete or
an asset upload), PRs or MRs opened via `Bash` / `run_command` (`gh pr create`, `gh api …/pulls`, `glab mr create`,
`glab api …/merge_requests`, labelled `PR #<n>` / `MR !<n>`), standalone `.html` / `.htm` reports written via `Write` /
`write_file`, and user-facing Antigravity artifacts written or edited via `write_file` / `edit_file`
(`ArtifactMetadata.UserFacing: true`) are pinned to its card automatically by the hook on `PostToolUse`, with no
`npm run link` call. They count toward the 8-link limit like any other link. An `Artifact` chip is labelled with the page's `<title>` (HTML) or first `# heading` (Markdown), else `Artifact<n>.<type>`; standalone `.html` reports and user-facing Antigravity artifacts use `<title>` / first `# heading`, falling back to the file name. Off with `ZARVIS_AUTO_LINKS=0` or `"autoLinks": false` in `~/.zarvis/state.json`.

**Read-only PR/MR & CI observer.** Pinned `PR #<n>` (GitHub) and `MR !<n>` (GitLab) links on non-done sessions are polled asynchronously via read-only `gh api` / `glab api` GET endpoints every `ZARVIS_SCM_POLL_SEC` seconds (default `60`; disable with `ZARVIS_SCM_POLL=0` or `"scmPoll": false` in `~/.zarvis/state.json`), writing a minimal-facts snapshot to `~/.zarvis/scm-cache.json` and rendering compact status pills beside link chips (`CI fail`, `conflict`, `changes`, `N threads`, `draft`, `CI pending`, `ready`, `merged`, `closed`). Only `github.com` and `gitlab.com` are queried by default; self-managed hosts require explicit opt-in via `ZARVIS_SCM_HOSTS` (comma-separated) or `scmAllowedHosts` in `~/.zarvis/state.json` (`npm run scm -- allow-host <host>`). Transitions to `ci_failed`, `conflicts`, `changes_requested`, `ready_to_merge`, `merged`, or `closed` emit deduplicated ticker events.

## Structured worker reports

Workers can record a structured outcome (`ready_for_review`, `checkpoint`, or `stuck`) in `~/.zarvis/reports/<session id>.json` using `npm run report`, or simply end their turn with the structured `Done:` / `Branch:` / `Commits:` / `Verified:` / `Only checked in code:` / `Open items:` block (which the `Stop` hook extracts automatically when no explicit report was recorded for that turn).

```bash
npm run report -- --done "Implemented X" --verified "npm test (481/481)" --unverified "nothing" --open "none" --branch "fix/x" [--link <url|path>] [--by <session id>]
npm run report -- --checkpoint "Completed phase 1" [--by <session id>]
npm run report -- --stuck "Blocked on missing API key" [--by <session id>]
npm run report -- get <session id> [--json]
npm run report -- clear [--by <session id>]
```

`--by` accepts a CLI session id or desktop `local_…` id, falling back to `CLAUDE_CODE_SESSION_ID`. Passing `--link` delegates validation and storage to `npm run link` (`addLink()`). Starting a new turn (`UserPromptSubmit` / `pre_invocation`) clears any stale report from the previous turn, except a turn the app injects (a `<task-notification>` and the like), and `SessionEnd` removes the report file (an idle worker's is kept, so it stays in Ready for review). A report is not what makes a worker ready for review: every idle, unparked worker is (see [Ready for review](behaviour.md#behaviour-notes)). The report gives its card the `Done:` line and the details, and labels it in a manager's `npm run roster -- mine` (`[ready for review: <done>]` / `[checkpoint: <done>]` / `[stuck: <done>]`; a ready worker without one shows `[ready for review: <recap or last text>]`), is counted as ready for review in `roster.md`, and shows in `npm run roster -- get|list --json` (`report`, `readyForReview`, `reviewSummary`).

## Schedule

The Schedule view (`s`, or Tab) is a timeline of the upcoming runs of your scheduled jobs: one lane per job, a fixed
NOW marker, and a track that slides left with the clock so the future approaches the marker. Ticks are runs, the next
one is emphasised and counted down in the lane label ("in 12m"; amber within 5 minutes). `-` / `=` (or the buttons)
step the window through 3h, 12h, 24h and 7d; many jobs paginate with `]` / `[`. Future runs only: no history, no
results. Zarvis never runs, edits or reads anyone's jobs; it only shows what is registered.

```bash
npm run schedule -- add "Hourly check" --cron "0 * * * *" --note "sources" --link https://example.com/dash
npm run schedule -- add "Standup prep" --at "09:00" --note "weekday mornings"   # --every 30m|1h|1d, --at "09:00,13:00"
npm run schedule -- list [--json]
npm run schedule -- next "Hourly check" [--count 5]
npm run schedule -- remove "Hourly check"
```

Jobs live in `~/.zarvis/schedules.json` (under `ZARVIS_HOME`), at most 40; a name is one line of up to 60 characters
(re-adding a name replaces it), a note up to 200. A hook-registered job whose name is taken by another in-session
schedule with its own id is numbered (`name (2)`). `--cron` is standard 5-field cron in your local timezone: lists,
ranges, steps, month and weekday names, and day-of-month OR day-of-week when both are set. A time that does not exist on
a spring-forward day is skipped; one that happens twice on a fall-back day runs once; an impossible date (Feb 31) never
runs. `--every` and `--at` are sugar that become cron, so only intervals that divide the hour or day evenly are allowed.
`--link` takes an http(s) URL (a new tab) or a file path (a button that asks the server to open it, like session links).
The file is validated on write and on read. Sessions that run on a schedule learn about the CLI after `npm run setup` copies the updated skills.

**Which session owns it.** `--by <session id>` (the CLI id or the app's `local_…` id; both are stored when the app knows the
session) ties a schedule to the session that registered it; without `--by` it is unowned (a system cron job, say).
`add` with an existing name replaces the whole job (pass `--by` again to keep the owner);
`npm run schedule -- set <name> [--by <id>|none] [--cron …|--every …|--at …] [--note …] [--link <url|file>|none]` changes only
what you name, so existing jobs can be tied to a session later. The lane shows a `↳ session name` chip (name from your rename overlay, else
the app title, else a short id; hover for the ids and role): click it, or `j`/`k` to pick a lane and `Enter`, to jump to that session (the view
that shows it opens, parked and done included). A session the app no longer has, or has archived, shows dimmed as "(session gone)". The
palette finds schedules by name, cron words, note or owner name (Enter selects the lane), a session's card gets a `⏱ next 11:07` chip when
it owns one (click: the Schedule view on that lane), and `npm run roster -- get <id>` lists its schedules.

**Auto-registered schedules & importers.** Hooks automatically register in-session schedules on `PostToolUse` (Antigravity `schedule` crons and one-shot timers, removed on `manage_task` `kill`; Claude Code `CronCreate`, removed on `CronDelete` or `SessionEnd`, and the one-shot timers below) without touching `manual` jobs. Off with `ZARVIS_AUTO_SCHEDULES=0` or `"autoSchedules": false` in `~/.zarvis/state.json`. `lib/schedule-import.mjs` also reads enabled Antigravity standalone Automations from `~/.gemini/config/sidecars/*/sidecar.json` (read-only, tagged `antigravity`, never written back to `schedules.json`).

**Claude Code timers.** What wakes a session once shows as a one-shot and disappears when it fires: a `CronCreate` with
`recurring: false`; the session's pending `ScheduleWakeup` (`/loop`; a new one replaces it, `stop` removes it); and a
background Bash command that is only a `sleep` of 1 minute to 7 days, optionally followed by `echo`, `printf` or `true`
(`sleep 1620; echo`), which also goes when its task is stopped. A sleep with other work after it, or inside a loop, is
only a background task on the session's card. Timers set by subagents are not listed.

## Costs

The Costs view (`$`, or Tab) shows token usage and an **API-equivalent cost estimate** per project, or per manager (`v`), for
today, 7 days, 30 days or all time (`-`/`=`, or click). Each row has the cost, tokens by type (input, output, cache read,
cache write), the model mix, the session count, the manager / worker split and a daily cost bar chart; `j`/`k` + `Enter`
(or a click) lists that row's sessions ranked by cost, `Esc` goes back. A **manager row is the manager plus every worker
attached to it**, parked ones included. The same numbers, for an agent or a terminal:

```bash
npm run costs -- [--range today|7d|30d|all] [--provider all|anthropic|gcp] [--group project|manager] [--project <name>] [--manager <name|id>] [--top N] [--json]
```

**Honesty.** Dollars are tokens x the published per-model API list price, for Claude models and for the Gemini
models Antigravity uses (`--provider anthropic|gcp` keeps one). If you are on a subscription that is not
what you are billed, so the view says "API-equivalent estimate" everywhere. A model with no price in the table is
**unpriced**: its tokens are shown, its cost is left out of the dollars and flagged, never guessed. Not modelled: the Batch API
discount, fast-mode premiums, the US data-residency multiplier, server-tool fees. Prices live in `lib/pricing.mjs`
(sources: <https://platform.claude.com/docs/en/about-claude/pricing>, checked 2026-12-28, and
<https://aistudio.google.com/docs/pricing>, checked 2026-12-28); override or add models in
`~/.zarvis/pricing.json` (honours `ZARVIS_HOME`), per million tokens:

```json
{ "claude-opus-5-5": { "input": 4, "output": 20, "cacheRead": 0.2, "cacheWrite5m": 5, "cacheWrite1h": 8 } }
```

Model ids match exactly (date suffix ignored), then by family prefix (flagged "approximate"). Claude Haiku 5.5's long-prompt
tier (over 100k tokens per request) is priced per request. When a published price changes, older messages keep the price
they were sent at (Claude Sonnet 5.5 cache reads before 2026-10-07, Gemini Carbon and Argon before 2026-12-01).

**Where the tokens come from.** The `message.usage` of every assistant message in each session's transcript under
`~/.claude/projects` (subagent transcripts beside it count for their session; `<synthetic>` messages are skipped).
Transcripts repeat messages (streaming, resumes), so each is counted once by message id + request id; a resumed session's
replay of earlier messages belongs to the session that started first. Files are read incrementally and cached by path,
mtime and size, so only the first scan of a big history is slow (it runs in the background at server start; the view shows
partial numbers while it finishes). Antigravity usage comes from the transcripts under the `brain/` folders in
`~/.gemini`, with a subagent's spend counted in its root conversation. Days are local days. Nothing is written to
the agents' files.

**Projects.** Every session already has a project: the repo folder it runs in (worktrees roll up to their repo). To override:

```bash
npm run project -- set <session id|name> "<project>" [--by <your session id>]   # tag a session; a manager's tag covers its workers
npm run project -- clear <session id|name>
npm run project -- list [--json]
```

Resolution order: the session's own tag, then its manager's tag, then the folder name. Tags are stored in
`~/.zarvis/projects.json`; cards, the roster and `npm run roster` show the effective project.

## Checkout claims

Two sessions editing the same checkout trip over each other's uncommitted work. Zarvis makes that
visible and, through the hook, makes the second session ask first.

**What is enforced.** A session *claims* a checkout (the worktree root containing the file or the
`git` command) on its first Edit / Write / MultiEdit / NotebookEdit (or Antigravity's `write_file` / `edit_file`) or `git` command (`Bash` / `run_command`) there that can write; read-only git (`log`, `show`, `diff`, `status`, `grep`, `blame`, `rev-parse`,
`rev-list`, `ls-files`, `ls-tree`, `cat-file`, `merge-base`, `describe`, `shortlog`, `branch` / `tag` / `remote -v`
that only list, `stash list`, `worktree list`, ...) neither claims nor asks, so a manager reviewing its worker's
checkout with `git -C <dir> log / diff` never becomes a sharer. Commands that look read-only but write
(`diff --output`, `branch -d`, `tag -d`, `remote add`) and any git command Zarvis does not know count as writes. The claim
is labelled with a Jira key found in the branch name (`PROJ-123`), else the branch name, or the key you
gave `claim <KEY>`, and is released when the session ends. When *another live session* holds the
checkout, the `guard` PreToolUse hook returns `permissionDecision: "ask"` naming the holder (name,
label, branch, last write), and you decide: **Allow** means "share this checkout". While a checkout
is shared, whole-tree git (`add -A` / `add .` / `add -u`, `commit -a`, `stash`, `checkout`, `switch`,
`reset`, `restore .`, `clean`, `rebase`, `merge`, `cherry-pick`, `pull`) asks **every time**, for the
holder and the sharer alike; a plain `git status` or a single-file edit does not. The one exception on the
holder's side: if the only sharer is the holder's own manager (the `parent=` of its role tag, or a hand-set
role's parent), the holder's whole-tree git does not ask because of that share. A subagent's calls
count as its parent session's, so they never conflict with it.

**Ask, never deny.** The claim guard never blocks anything on its own; only the opt-in
[checkout write policy](behaviour.md#behaviour-notes) can be set to deny. On any internal error (an unreadable
claim file, a bad payload) or after a 400 ms self-timeout it prints nothing and exits 0, which changes
nothing about the tool call. It does only file reads on the hot path; the one exception is a single
`ps -o lstart=` call when a claim is created or another session's claim is being judged, to tell a
reused process id from the real one.

**What is not detected.** Only the write tools and `git` commands are seen. Other shell writes
(`sed -i`, redirects, `npm install`, a formatter run) are not. `git` is found as a command word, also
after `&&`, `;`, `|` and with `-C <dir>`, best effort: `git` hidden behind an alias, a script or `eval`
is not. A claim is per checkout (worktree root), not per file.

**Takeover.** A claim is taken over, silently, by the next session that writes there when its holder's
process is gone (or the pid now belongs to a different process), its session ended, or nobody wrote in
the checkout for 8 hours. Holders refresh their last-write time at most once a minute.

**Claim and release by hand.**

```bash
npm run claims -- claim PROJ-123 --by <sessionId> [--root <dir>] [--dry-run]   # label the checkout (default: the current directory's)
npm run claims -- release --by <sessionId> [--root <dir>] [--dry-run]           # no --root: all of that session's claims
npm run claims -- unshare <root> <session> --by <sessionId> [--dry-run]         # drop a sharer; --by is the holder or the sharer itself
npm run claims -- list [--json]
```

`--by` (and `<session>` in `unshare`) is a CLI session id or the app's `local_…` id; `unshare` is for a share made by mistake, without waiting for SessionEnd. A refusal (another live session holds it) exits 1 with
one line why. Claims live in `~/.zarvis/claims/<id>.json` (id = first 16 hex of the sha1 of the checkout's
real path), written atomically; a new claim is created exclusively, so two sessions cannot both create it.

**Where you see them.** `~/.zarvis/roster.md` (the 10 most recent, live first) and `npm run roster -- mine` (a manager's own and its project's) have a *Checkouts* section (root, label, branch, holder,
sharers, last write, live/stale); `GET /api/claims`, `GET /api/queue`, `GET /api/tree`, `npm run claims -- list [--json]`, and `~/.zarvis/roster.md` also surface cached read-only git workspace telemetry (`conflict`/`rebasing` — rebasing only while `rebase-merge/` or `rebase-apply/` exists, not for a leftover `REBASE_HEAD` —, dirty counts, ahead/no-upstream, or `clean`) refreshed every 20s via `git --no-optional-locks status --porcelain=v2 --branch` (off with `ZARVIS_GIT_STATUS=0` or `"gitStatus": false` in `~/.zarvis/state.json`). `npm run park -- done` and `done-children` refuse when a target worker holds a live/recent claim on a dirty worktree unless `--force` is passed; `npm run park -- park` prints a non-fatal stderr warning when a held worktree is dirty or has unpushed commits. The dashboard
puts a `⛓ LABEL` chip on the holder's rows (`⇄` on a sharer's) and lists checkouts at the top of the Roles view. Checkout cards are selectable like session rows (`j`/`k`, click); `Enter` or a double-click opens the holder in the Claude desktop app, and a holder with no app session (a terminal session) only shows a notice and its card is not marked as openable.

**Shared outside resources** (a deploy environment, a shared service) are not checkouts: see
[Resource locks](#resource-locks).

**Upgrading.** The guard is two new hook entries (a second `PreToolUse` and `PostToolUse`, each with
`"timeout": 5`, running beside the existing ones). Re-run `npm run setup` and restart open sessions to pick them up.

## Resource locks

Checkout claims cover files. Sessions also share things outside any checkout: a deploy environment,
a shared service instance, a test fixture, where whoever writes last wins. A **resource lock** gives
one session at a time a named key, with a queue behind it, instead of a hand-kept queue in a notes
file. It is additive: checkout claims work exactly as before.

```bash
npm run resource -- request <key> --by <sessionId> [--wait [--timeout <sec>]] [--dry-run] [--json]
npm run resource -- release <key> --by <sessionId> [--dry-run] [--json]   # the holder releases; a waiter leaves the queue
npm run resource -- status <key> [--by <sessionId>] [--json]               # holder, queue, and your place in it
npm run resource -- list [--json]
```

**Keys** are free text, 1 to 100 characters of letters, digits and `. _ : / @ -`, starting with a
letter or digit, and case-insensitive (stored lower-case): `staging:api`, `qa/db@eu-1`. Nothing about
the resource itself is assumed.

**Queueing.** `request` on a free key makes you holder. On a held key you get a queue position, not a
refusal (exit 0; `--json` says `"action": "queued"` and the `position`); asking again keeps your
place. When the holder releases, the first live session in the queue becomes holder, gets a
`resource_ready` notification in the dashboard's notification center, and a ticker line. `--wait`
polls every 2 s until you hold it (exit 3 if `--timeout` runs out first). A holder or waiter whose
process is gone, or that wrote nothing for 8 hours, is skipped, the same rule as a checkout holder;
when a holder dies with someone waiting, the head of the queue is notified that it is free and takes
it on its next `request` (a newcomer queues behind it rather than jumping in).

**Atomic.** Each key is one file, `~/.zarvis/resources/<id>.json` (id = first 16 hex of the sha1 of
the key), changed only under a per-key lock file created exclusively (`<id>.json.lock`), and written
by temp file + rename. Two requests at once cannot both win, and no queue entry is lost. The lock is
held only for a few file operations, never while a check runs; one left behind by a crashed writer is
broken after 10 s.

**Verification checks.** A project can confirm that the resource really is in the expected state
rather than trusting the session's word. Checks are configured only in `~/.zarvis/resources.json`,
never from a file in a repository:

```json
{
  "checks": [
    { "match": "staging:*", "command": ["~/bin/check-staging", "--quiet"], "on": ["claim", "release"], "timeoutSec": 30 }
  ]
}
```

- `match`: a key pattern; `*` matches anything (including `:`). The first matching entry applies.
- `command`: an argv array; the first word is an absolute path (or starts with `~/`). It runs with no
  shell, in your home directory, as `command... <claim|release> <key>`, with `ZARVIS_RESOURCE_KEY`,
  `ZARVIS_RESOURCE_ACTION` and `ZARVIS_RESOURCE_SESSION` set. The key is never interpolated into a
  shell line.
- `on`: `claim`, `release` or both (default both). `timeoutSec`: 1 to 600 (default 30); a check that
  runs over is killed and counts as failed.
- Exit 0 passes. Anything else fails, and the action is refused with the check's last lines of
  output: a failed claim check leaves you not holding it (the next waiter is promoted), a failed
  release check leaves you still holding it. An invalid `resources.json` refuses every request rather
  than silently skipping a check.

**Declaring resources.** A key exists only while someone holds it or waits for it. To have a resource
listed even when it is free (so everyone can see it exists, and see it unowned), declare it in the same
file. Each entry is a key or `{ "key", "note" }`; a declared resource needs no check:

```json
{
  "resources": ["staging:api", { "key": "qa:db", "note": "shared QA database" }],
  "checks": []
}
```

Declared resources nobody holds show as free (`🔓`, "unowned") in the dashboard, `list` and the roster.

While a claim check runs, the key is reserved for you (holder status `granted`), so nobody else can
take it in the meantime. A waiter promoted by someone else's release is `granted` too when a claim
check applies: its notification asks it to run `request` again, which runs the check and confirms it.
With no check, promotion makes it holder outright.

**Where you see them.** `~/.zarvis/roster.md` and `npm run roster -- mine` have a *Resources* section (key, holder, status, queue in
order); `GET /api/claims` and `GET /api/queue` (and the live stream) carry `resources` beside `claims`,
and `GET /api/resources` has them alone. The Roles view lists them under Checkouts, the Queue view under the interface ring, and session rows
carry `🔒 key` (holder) or `⏳ key #2` (waiting).

## Pushing events

The footer strip shows the newest event as plain text (session name, kind chip, what happened, dimmed detail; warnings, finished workers and sessions that need you are marked). Click `EVENTS` (or press `E`, which works with the strip collapsed) to open the last thirty of the forty it keeps, newest first and grouped by day; the label carries a count, highlighted while there are events you have not opened the list for. A new event slides in, and several arriving at once show in turn before it settles on the newest; reduced motion skips the slide. Sessions and scripts can add their own
lines, and they survive a page reload:

```bash
npm run event -- "pushed PROJ-12 to branch fix-login" --kind push --url https://github.com/me/repo/pull/12 --by <session id>
```

- `--kind` is `push`, `pr`, `info` (default), `done`, `warn`, or any other word of up to 20 characters (shown as a neutral tag).
  `--url` must be http(s), at most 300 characters. `--dry-run` prints the line without writing it.
- `--by` takes a CLI session id or the app's `local_…` id. Without it the command uses `CLAUDE_CODE_SESSION_ID` from
  the environment (set in Claude Code sessions), else the event has no session. The ticker shows the session's name when it knows it.
- Text is cut to 200 characters, one line, control characters stripped. A bad argument exits 1 with one line; trouble
  writing the file prints a line to stderr and exits 0, so a logging step never fails an agent's task.
- **File**: `~/.zarvis/events.jsonl` (`$ZARVIS_HOME`), one JSON object per line: `{"at":<ms>,"sessionId":"…","kind":"push","text":"…","url":"…"}`
  (`sessionId` and `url` optional). Each event is one `O_APPEND` write of one short line, which concurrent appenders on a local disk
  do not interleave (not guaranteed on network filesystems; the reader skips any torn line). Past 1000 lines the file is trimmed to the
  newest 500. The server serves the latest as `events` in the live payload and as JSON from `GET /api/events` (the same URL is the SSE stream
  when asked with `Accept: text/event-stream`).
- **Automatic events**: the existing `PostToolUse` hook logs `pushed <branch> to <remote>` after a successful `git push` and
  `opened a PR` (with the URL when `gh` prints it) after `gh pr create`. No extra setup; `npm run setup` is unchanged.
  Turn them off with `ZARVIS_AUTO_EVENTS=0` in the environment of the Claude session, or for good with `npm run event -- --auto off`
  (`--auto on` / `--auto status`).

To have an agent log other things, paste this into a project's `CLAUDE.md` (adjust the clone path):

```markdown
After every git push, run: npm run --prefix /path/to/zarvis event -- 'pushed <branch>' --kind push --by $CLAUDE_CODE_SESSION_ID
When a task is finished, run the same with --kind done and a one-line summary.
```

## Project Cues

Reusable prompt-only templates stored in `~/.zarvis/cues.json` (up to 40 cues, 2000-character prompt cap, global or scoped to a project). Cues are never executed as shell commands and are always prefilled for human review (never auto-sent).

```sh
npm run cue -- add "Fix CI failures" --project my-app --role worker --prompt "Inspect failing checks on {pr} for branch {branch}, fix root cause, run tests, commit."
npm run cue -- list [--project my-app] [--json]
npm run cue -- remove "Fix CI failures" [--project my-app]
```

Supported placeholders (expanded server-side from trusted session metadata; unknown placeholders are left literal): `{project}`, `{branch}`, `{worktree}`, `{initiative}`, `{pr}`, `{parent}`, `{handoff}`.

In the web UI, open the command palette (`Cmd/Ctrl+K`) and search `> Cue: <name>` to launch a prefilled session for the selected row.
