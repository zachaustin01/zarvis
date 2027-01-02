# Behaviour notes, context use and updating

[← Docs](README.md)

## Behaviour notes

- Working sessions come from the same hook: a prompt starts the clock, each tool call refreshes it, and
  Stop turns it into an idle entry (SessionStart makes one too), which lasts until SessionEnd or
  `ZARVIS_MAX_AGE_HOURS` (12 h), newest first. A **finished worker** lasts longer: see Ready for review. A working session quiet for 30 min (`ZARVIS_WORKING_MAX_AGE_MIN`) drops out,
  since an interrupted turn fires no Stop. A blocked session is never also listed as working.

- **Background tasks** (background Bash commands, Monitors, background subagents, workflows) show on a session's
  card as a pulsing `N bg` chip. A session whose turn ended while any of them is still live is still running
  its task, so it is listed as **working** ("Working · N background tasks running", timed from the oldest live
  task), not idle; a worker that also left a `Done:` report still goes under Ready for review (one without a report does not). The source is the `background_tasks` list Claude Code puts in the Stop payload (it replaces
  `~/.zarvis/tasks/<session>.json`, so a missed completion heals at the next Stop; a finished task wakes the
  session, which ends in another Stop); a launch seen on PostToolUse adds one in between and `TaskStop` removes
  one. A task that vanished becomes one ticker event ("finished a background command: ..."; off with the other
  auto events). Tasks expire on their own (a Monitor at its timeout, anything else after 12 h) and SessionStart /
  SessionEnd clear them. No new hook events: nothing to re-run in `npm run setup`.

- A **manager** whose own turn is over (idle, or no signal once the app shut its process down) while at least
  one of its workers is working shows as **working** too ("Working · N workers working", timed from the
  longest-running worker). A blocked worker still rolls it up to "waiting on worker" instead, and `npm run
  roster -- get` keeps `running: unknown` for a manager with no hook signal of its own.

- A subagent's permission prompt arrives under the parent's session id (tagged with `agent_id`), so it
  blocks the parent, showing the subagent's tool and command. Other agents' tool calls don't clear it,
  the parent's Stop doesn't either (a background subagent may still wait), and it clears when that
  agent's next tool call starts, the agent stops, a new prompt is submitted, or the session ends.
- A turn starts at a prompt you typed, a task notification or app event, or a message from another session. The
  question, recap and last text are read from the latest turn only, so an earlier turn's never carry over.
- A turn that ends on a question for you also counts as **needs you**: when Stop fires, the hook reads the
  transcript tail, and if the turn's last tool call was the desktop app's `wrap_up` with an `ask` (a recap
  alone does not count) or an unanswered `AskUserQuestion`, it writes a blocked marker with `kind: "question"`
  (row text "Waiting for your answer", the question as the command line) instead of an idle one. It clears like
  any blocked marker: a new prompt, the next tool call, SessionEnd. An unreadable transcript just means idle.
  No new hook events: nothing to re-run.
- **Ready for review** follows the lifecycle, not what the model wrote. The server decides it once per session
  (`readyForReview` in `lib/review.mjs`) and the queue, `roster.md`, `npm run roster` and notifications all use it:
  - A **worker** is ready for review when it is idle, not parked and not done. Not when it still has background
    tasks running and no report, when one of its own child sessions is working or blocked, or when its brief said
    `Reporting: manager needed` (the hook records that line from the worker's first prompt in its role tag; the
    manager takes that result, not you). A turn that ended on a `wrap_up` question stays **Needs you**.
    Of a scheduled task's runs only the newest is reviewed: the earlier idle ones fold into it, in the queue too.
  - **Managers, the interface and unclassified sessions** keep the old rule: idle and not parked, with a report or a
    linked PR/MR that is ready to merge ("PR ready to merge — waiting for your review").
  - The card's line is the report's `Done:`, else the `wrap_up` recap, else the turn's last assistant text (the
    `Stop` hook keeps both, one line each, in the working marker). A `stuck` or `checkpoint` report still labels
    the card; click its chip for the details. No overdue red fuse. A worker that stopped halfway also shows as
    ready: park it or mark it done to clear the section.
  - Reports live in `~/.zarvis/reports/<sessionId>.json`, written by `npm run report` or extracted on `Stop` from
    a closing `Done:` / `Verified:` / ... block when at least `Done:` and one other field appear. A prompt you send
    clears the last turn's report; a follow-up the app injects (a `<task-notification>` when a background task
    finishes, a side-session or CI event) keeps it. `SessionEnd` removes the file, except an idle worker's (above).
  - **Notifications**: one "Ready for review" notification per prompt you send. The hook records when you last
    prompted the session (`promptAt`, kept across turns the app injects), and the notification is keyed on it, so
    a worker woken by its own background tasks does not notify again until you send it something. A message from
    its manager counts like one from you: it hands the worker new work (an answer, review feedback), so the result
    after it is a new review period. The server's first scan after it starts notifies nothing for workers already
    in the section (they were there before the restart); one that gets there later notifies as usual. It fires only
    as the worker enters the section, so clearing the Notification Center does not bring it back while it sits
    there. A `stuck` report notifies once more, as "Worker stuck".

  - **How long it stays**: an idle, unparked, not-done worker is listed for **7 days** after it last went idle
    (queue, Roles view, `roster.md`, `npm run roster`), not 12 h, also after the app ends its idle process:
    `SessionEnd` keeps that worker's idle marker, report and links (`/clear` still removes them), and the roster
    then shows it as not running. Parking it, marking it done, archiving or deleting it removes it as before.
    Blocked and working entries, managers, the interface and unclassified sessions keep the limits above. An old
    entry coming back into view does not notify.
  - **Acknowledge** (`y`, the card button or the palette; `POST /api/ack`): "I've seen it". Only a session ready
    for review can be acknowledged. It is then `acknowledged` instead of `readyForReview` (the same one rule, so the
    queue, `roster.md`, `npm run roster` and notifications agree) and sits as Idle, still visible and marked. It is
    stored in `state.json` (`acked`) against one result: the time its turn ended (`resultAt`, stamped on the working
    marker by every `Stop`), or its report's time if later. Not `promptAt`, which a task-notification turn keeps, and
    not the card's age, which background tasks move. So any later finished turn or report makes it ready again; for
    anyone but a worker, so does another PR becoming ready to merge. A `SessionStart` (app restart, resume) finishes
    nothing and does not bring it back. Acknowledging and undoing it (`z`) notify nothing; a later result follows
    the notification rule above. Entries older than 30 days are dropped on the next acknowledge or undo, and so are
    those past the newest 500, but never one younger than 7 days.

  Within each section a manager and its workers stay together, and worker cards show `↳ <manager>`. A checkout
  shared by several sessions gets one warning line above the queue.
- Only sessions with their own marker appear (leaf-only); a parent waiting on a child never does.
- **Worktrees and scratch sessions**: `splitWorktree()` and `projectPathOf()` roll `.claude/worktrees/<name>`,
  sibling `<repo>-worktrees/<name>` directories, and linked git worktrees (`.git` `gitdir: …/<repo>/.git/worktrees/<name>`)
  up under `<repo>` with `worktree: <name>`. Sessions that start in `<app data>/scratch-workspaces/<id>` and stay there
  group under project `scratch` instead of creating one bucket per scratch folder; moving into a repo switches to that repo.
- **Opt-in worker checkout write policy**: to keep `worker` sessions from writing inside `.claude/worktrees/` or directly
  on a primary checkout (while leaving managers, the interface, unclassified sessions, linked sibling worktrees, and all
  read-only git commands unprompted), set `checkoutPolicy` in `~/.zarvis/state.json` or via environment variables:
  `"checkoutPolicy": { "disallowDotClaudeWorktrees": true, "protectedPrimaryCheckouts": true, "decision": "ask" }`
  (`protectedPrimaryCheckouts` accepts `true` for all non-worktree checkouts or an array of repo paths/names; `decision` is
  `"ask"` by default or `"deny"`). Env overrides: `ZARVIS_DISALLOW_DOT_CLAUDE_WORKTREES=1`,
  `ZARVIS_PROTECTED_PRIMARY_CHECKOUTS=1` (or a `:`/`,`-separated list of paths or repo names), and
  `ZARVIS_CHECKOUT_POLICY_DECISION=ask|deny`.
- Markers are dropped if the session record is archived/deleted, the session has no record or
  transcript, or the marker is older than 12 h (`ZARVIS_MAX_AGE_HOURS`; 7 days for a finished worker, above).
- Terminal-only sessions (no desktop record) are listed but cannot be opened.
- Local git status on checkouts is off with `ZARVIS_GIT_STATUS=0`; every variable is listed in
  [Configuration](configuration.md#environment-variables).
- Files under `~/.zarvis/` that several processes change (`state.json`, links, project tags, schedules, cues,
  notifications, background tasks) are updated under a `<file>.lock` and replaced atomically. If `state.json`, a links
  file, `projects.json`, `schedules.json` or `cues.json` is not valid JSON, nothing writes over it: fix or remove it by
  hand.

## Context use per session

Each row shows a thin bar, the session's token count ("235k") and an approximate share ("~24%"), and the interface
ring has an inner arc for the same figure. Amber from 70%, red from 90%. The tokens are exact: Zarvis reads the tail
of the session's transcript (read-only, cached by file time and size) and takes the last assistant message's
input, cache-read and cache-creation tokens. The percentage is against a **reference window**, because a session's
real window is not recorded anywhere Zarvis can read (model ids carry no 1M marker, and sessions already run past
200k). The reference is 1,000,000 by default; set `ZARVIS_CONTEXT_WINDOW` to a positive integer (for example
`200000`) to change it. A worker session whose context reaches `ZARVIS_WORKER_WARN_TOKENS` (default `200000`, or
`workerWarnTokens` in `state.json`; `0`/`false` disables) highlights its gauge in amber and logs a one-time `warn`
ticker event reminding it to hand off before sitting idle. A session with no usage yet shows nothing, never 0%. After a
compaction the figure simply drops.

## Wake it, or start fresh?

A message to a session re-sends its whole context: cheap while its prompt cache is warm, at the full cache-write rate once
it has expired. Beside the gauge each card says whether the session is worth waking. `npm run roster -- get <id>` and
`mine` print the same verdict, from the same function (`lib/wake.mjs`).

| Session | Verdict | On the card |
|---|---|---|
| Mid-turn: working, running background tasks, or on a permission prompt | `busy`: only if it can't wait | (gauge tooltip) |
| Cache warm, under 150k tokens | `wake` | `ok to wake` |
| Cache warm, 150k or more | `quick`: fine for a quick follow-up, start fresh for a new task | `quick only` |
| Cache expired, under 100k | `wake` | `ok to wake` |
| Cache expired, 100k or more | `fresh`: start fresh, unless its context is hard to rebuild | `start fresh` |
| Something was not measured | `unknown`, with the reason | (gauge tooltip) |

- **It is advice.** Zarvis measures size and cache age; whether the context is relevant, or hard to rebuild, is your call.
  Nothing is parked, started or blocked because of it.
- **Cache age** runs from the timestamp of the last main-thread response in the transcript, not from the file's time or the
  app's last activity.
- **Cache lifetime** is 1 hour or 5 minutes, from the most recent response that wrote to the cache. If none in the
  transcript's tail says, none is assumed: under 5 minutes the cache is warm and from 1 hour it is expired either way, and in
  between a session of 100k or more is `unknown`.
- **Cost** is the context at the model's cache-write rate (expired) or cache-read rate (warm), from the same
  [price table](session-tools.md#costs) as the Costs view: an API-equivalent estimate, not a bill. It covers re-sending
  the context once, not the work that follows. An unpriced model shows no cost.
- **Unknown**: no usage in the transcript's tail, a compaction since the last response (its size is not known until the next one),
  or an Antigravity session, whose transcript does not record its cache.
- A manager shown as working or waiting only because of its workers is measured by its own last turn.
- The verdict updates by itself when the cache expires. `start fresh` is amber, with its cost and a **Hand off** button, only on a
  live session; parked, done, acknowledged, ready-for-review and no-signal ones stay grey. `H` hands
  off any of them ([keys](keys-and-parking.md)).

## Updating the page

Zarvis serves its own files with `no-store`, and the server publishes a short fingerprint of `public/`. When a file
changes on disk, an open page shows a banner ("A new version of Zarvis is ready" with an **Update** button). The command
palette (⌘/Ctrl+K, "Update app") opens a small dialog that checks the fingerprint and offers a **Hard refresh**: it drops
any service worker and cache and reloads the page on a fresh URL. A server-side change still needs the server restarted.
