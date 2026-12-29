# Architecture

[← Docs](README.md)

Zarvis is three kinds of process sharing one folder, `~/.zarvis/`: **hooks** that your coding agent runs on each
lifecycle event, a **server** that joins what they wrote with the apps' own records, and **CLIs** that agents and
you run. There is no database, no daemon besides the server, and no dependency beyond Node.

```mermaid
flowchart LR
  subgraph agents["Coding agents"]
    CC["Claude Code sessions"]
    AG["Antigravity sessions"]
  end
  CC -- lifecycle events --> H["hooks/zarvis-hook.mjs"]
  AG -- lifecycle events --> AH["hooks/zarvis-antigravity-hook.mjs"]
  CC -- npm run ... --> CLI["scripts/ and lib/*-cli.mjs"]
  AG -- npm run ... --> CLI
  H --> Z[("~/.zarvis")]
  AH --> Z
  CLI --> Z
  APP[("App session records<br/>and transcripts, read-only")] --> S
  Z <--> S["server.mjs<br/>127.0.0.1:5274"]
  S -- "server-sent events" --> UI["public/ dashboard"]
  UI -- "POST /api/..." --> S
  S -- "claude:// link, open, clipboard" --> APP2["Desktop apps"]
  S -. "read-only gh / glab" .-> SCM["GitHub / GitLab"]
```

## How a change reaches the page

1. A hook writes or removes a marker, for example `blocked/<session>.json` when a permission prompt appears.
2. Once a second the server reads the markers, the desktop records, `state.json` and the per-session files into one
   snapshot (`lib/tree.mjs` calls it a world), and builds the queue rows from it.
3. If anything the page shows has changed, the server pushes the new payload over server-sent events.
4. The page redraws `#list`. Effects and overlays live outside it, so a redraw never wipes them.

Git status, PR and CI status, and token costs are slower, so they run on their own timers or on demand, never in
the one-second loop.

## Rules the code follows

- **Read-only towards the agents.** While running, nothing writes to Claude's or Antigravity's files.
- **Hooks fail safe.** A hook never breaks a session: on any error or timeout it leaves the tool call alone.
- **Atomic writes.** Files several processes change are updated under `<file>.lock` and replaced by rename.
- **Never treat corrupt as empty.** A file that is not valid JSON is not written over.
- **Loopback only.** The server binds 127.0.0.1, checks `Host` and `Origin`, and refuses to be framed.
- **No build step.** `public/` is plain ES modules and CSS, served as is.

## Module map

### Entry points

| Path | What it is |
|---|---|
| `server.mjs` | HTTP server, scan loop, live payload, `/api/*` |
| `hooks/zarvis-hook.mjs` | Claude Code hook |
| `hooks/zarvis-antigravity-hook.mjs` | Antigravity hook |
| `scripts/*.mjs` | One thin entry per `npm run` command; `scripts/setup.mjs` is the installer |
| `skills/zarvis-*` | The interface, manager and worker skills, installed by setup |

### `lib/`

| Area | Modules |
|---|---|
| Reading sessions | `sessions`, `antigravity`, `prompts`, `context`, `markers`, `registry`, `world`, `lookup`, `tree`, `wake` |
| Queue and state | `queue`, `roles`, `review`, `lifecycle`, `state`, `tasks`, `reports`, `links` |
| Coordination | `claims`, `resources`, `events`, `notifications`, `notification-resolve`, `probes`, `roster`, `handoff` |
| Costs and projects | `usage`, `pricing`, `costs`, `project-tags` |
| Schedules | `schedule`, `schedule-view`, `schedule-import`, `schedule-owner`, `cron`, `cues` |
| Git and forges | `git-status`, `scm`, `forge-commands` |
| CLIs | `cli` (shared flag parsing and exit codes), `claims-cli`, `costs-cli`, `cues-cli`, `events-cli`, `links-cli`, `park-cli`, `project-cli`, `reports-cli`, `resources-cli`, `role-cli`, `roster-cli`, `schedule-cli`, `scm-cli` |
| Setup and doctor | `hook-config`, `antigravity-hook-config`, `hook-common`, `hook-firing`, `plugin-install`, `skills`, `shell`, `write-file`, `doctor`, `doctor-env`, `doctor-hooks`, `doctor-sources`, `doctor-hygiene`, `doctor-worktrees`, `doctor-tools`, `doctor-state`, `doctor-shared` |
| Small shared pieces | `files`, `store`, `text`, `coalesce`, `open`, `version` |

### `public/`

| Area | Modules |
|---|---|
| Boot and state | `app`, `state`, `dom` |
| Views | `view-queue`, `view-roles`, `view-schedule`, `view-costs`, `cards`, `projects`, `filters`, `paging` |
| Input | `keys`, `actions`, `palette`, `palette-ui` |
| Ambient and panels | `ambient`, `ticker`, `notifications`, `update-help` |
| Pure helpers (no DOM, unit-tested) | `fx`, `lanes`, `schedule`, `costs` |

## State files

Everything Zarvis writes while running is under `~/.zarvis/` (or `ZARVIS_HOME`).

| Path | Holds | Written by |
|---|---|---|
| `blocked/`, `working/` | One marker per session: waiting on you, or working / idle | Hooks |
| `roles/` | Role tags found in a session's first prompt | Hooks |
| `runs/` | Scheduled task runs | Claude Code hook |
| `tasks/` | Background tasks per session | Claude Code hook |
| `links/` | Links on each session's card | Hooks, `link`, `report` |
| `reports/` | Structured worker reports | Hooks, `report` |
| `claims/` | Who holds which checkout | Hooks, `claims` |
| `resources/` | Who holds or waits for each resource | `resource` |
| `state.json` | Names, roles, parked, done, acknowledged, settings | Server, `park`, `role`, `scm`, `event --auto`, `doctor --fix` |
| `projects.json` | Project tags | `project` |
| `schedules.json` | Registered scheduled jobs | Hooks, `schedule`, `doctor --fix` |
| `cues.json` | Saved prompt templates | `cue` |
| `events.jsonl` | The event ticker | Hooks, server, `event`, `resource` |
| `notifications.json` | Notification Center alerts | Server, `resource` |
| `notifications-dismissed.json` | Cleared alerts, so they stay cleared while their condition holds | Server |
| `scm-cache.json` | Last PR and CI status | Server |
| `roster.md` | The interface session's index of managers | Server |
| `plugin/` | The plugin, in plugin install mode | `setup` |

You can also create two files that Zarvis only reads: `resources.json` (declared resources and their
[checks](session-tools.md#resource-locks)) and `pricing.json` ([price overrides](session-tools.md#costs)).

## HTTP API

The API serves the bundled page. It is not a stable interface.

| Route | Purpose |
|---|---|
| `GET /api/events` | Live stream (`Accept: text/event-stream`), or recent events as JSON |
| `GET /api/queue`, `/api/tree`, `/api/claims`, `/api/resources` | Current rows, role tree, checkouts, locks; `queue` and `tree` add `scanError` while a scan fails |
| `GET /api/schedule`, `/api/costs`, `/api/cues`, `/api/prompts`, `/api/version`, `/api/notifications` | Data for the views and the palette |
| `POST /api/open`, `/api/open-link`, `/api/new`, `/api/handoff` | Open a session or a posted file, start a new session |
| `POST /api/classify`, `/api/rename`, `/api/park`, `/api/unpark`, `/api/done`, `/api/ack` | Change Zarvis's own state |
| `POST /api/notifications/read`, `/api/notifications/clear` | Notification Center |

A `POST` needs an `Origin` naming the server itself and a JSON content type. The client never supplies a URL or a
folder to open: the server builds them from its own data.
