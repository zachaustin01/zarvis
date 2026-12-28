# Command line

[← Docs](README.md)

Every command runs from the clone as `npm run <name> -- <arguments>`, and works with the server stopped.

- `--help` prints the usage line and exits 0.
- A flag's value may follow a space or an `=`: `--range 30d` or `--range=30d`. A value that itself starts with
  `--` needs the `=` form (`--note=--x`).
- Exit code 1 means the request was refused or the arguments were wrong, with one line saying why; 2 means
  something else failed. Exceptions are noted below.
- `<session>` and `--by` take a session id or the desktop app's `local_…` id. Where `--by` is optional, it usually
  defaults to `CLAUDE_CODE_SESSION_ID`.

## Running and installing

| Command | Does |
|---|---|
| `npm start` | Run the dashboard. `npm start -- --keystrokes` allows [Antigravity keystrokes](configuration.md#antigravity-keystrokes) |
| `npm run dev` | The same, restarting when files change |
| `npm run setup` | Install the hooks and role skills |
| `npm run uninstall-hook` | Remove them |
| `npm run doctor` | Self-diagnostic |
| `npm test` | Run the tests |

### setup

```text
npm run setup -- [install|uninstall] [--dry-run] [--mode skills|plugin|auto] [--write-env]
  [--claude-only|--antigravity-only] [--settings <file>] [--skills-dir <dir>] [--plugin-dir <dir>]
  [--antigravity-hooks <file>] [--antigravity-skills-dir <dir>]
```

Options are explained in [Configuration](configuration.md#setup).

### doctor

```text
npm run doctor -- [--json] [--fix] [--dry-run] [--prune-orphans] [--verbose]
```

Checks the Node version, the server, the hooks and skills, the folders it reads, stale state under `~/.zarvis/`
and optional tools. It only reads unless you pass `--fix`, which cleans stale entries in Zarvis's own folder and
never touches `~/.claude` or `~/.gemini`. `--prune-orphans` (with `--fix`) also drops parked and done entries for
sessions that no longer exist; it prunes nothing if a session folder is missing or unreadable.

It also lists the linked git worktrees of the repos your sessions worked in, and prints a `git worktree remove`
command for each finished one. It never removes a worktree, with or without `--fix`. The ones it keeps are only
counted unless you pass `--verbose`; `--json` always has every one. See
[finished worktrees](troubleshooting.md#finished-worktrees-pile-up).

## Sessions

### roster

```text
npm run roster -- list [--query "words"] [--field F] [--ticket KEY] [--source all|claude|antigravity] [--role R]
  [--manager <id>] [--running live|unknown|archived] [--exclude-branch] [--all] [--json]
npm run roster -- get <id> | mine [--by <session>] | index        (each takes --json)
```

Read-only lookup. See [session lookup](roles-and-roster.md#session-lookup).

### role

```text
npm run role -- set <id> <interface|manager|worker|none> [--parent <managerId>] [--dry-run]
npm run role -- clear <id> | reset <id>                 (each takes --dry-run)
npm run role -- get <id> | list                         (each takes --json)
```

See [role CLI](roles-and-roster.md#role-cli).

### park

```text
npm run park -- park <id> --by <manager|self> --reason "..." [--note "..."] [--wake YYYY-MM-DD|pr] [--force] [--dry-run]
npm run park -- unpark <id> | done <id> | undone <id>    (--by; --dry-run; done takes --force)
npm run park -- done-children --by <manager> [--force] [--dry-run]
npm run park -- list [--by <id>]
```

See [managers parking their own workers](keys-and-parking.md#managers-parking-their-own-workers).

### project

```text
npm run project -- set <session|name> "<project>" [--by <session>] | clear <session|name> | list [--json]
```

See [costs](session-tools.md#costs).

## Coordination

### claims

```text
npm run claims -- claim <KEY> --by <session> [--root <dir>] [--dry-run]
npm run claims -- release --by <session> [--root <dir>] [--dry-run]
npm run claims -- unshare <root> <session> --by <session> [--dry-run]
npm run claims -- list [--json]
```

See [checkout claims](session-tools.md#checkout-claims).

### resource

```text
npm run resource -- request <key> --by <session> [--wait [--timeout <sec>]] [--dry-run] [--json]
npm run resource -- release <key> --by <session> [--dry-run] [--json]
npm run resource -- status <key> [--by <session>] [--json] | list [--json]
```

`--wait` exits 3 if `--timeout` runs out first. See [resource locks](session-tools.md#resource-locks).

## Telling the dashboard things

### link

```text
npm run link -- add <url|file path> [--label "text"] [--by <session>]
npm run link -- list [--by <session>] [--json] | remove <url|number> [--by <session>]
```

See [session links](session-tools.md#session-links).

### report

```text
npm run report -- (--done|--checkpoint|--stuck) "summary" [--verified "..."] [--unverified "..."] [--open "..."]
  [--branch "..."] [--commits "..."] [--link <url|path>] [--by <session>]
npm run report -- get <session> [--json] | clear [--by <session>]
```

See [structured worker reports](session-tools.md#structured-worker-reports).

### event

```text
npm run event -- "<text>" [--kind push|pr|info|done|warn|<word>] [--url <https://…>] [--by <session>] [--dry-run]
npm run event -- --auto on|off|status
```

Logging must not fail an agent's task, so trouble writing an event exits 0 with a line on stderr. `--auto on|off`
changes a setting, so it exits 2 if it cannot save. See [events](session-tools.md#pushing-events).

### schedule

```text
npm run schedule -- add <name> (--cron "0 * * * *" | --every 30m|1h|1d | --at "09:00,13:00")
  [--note "..."] [--link <url|file>] [--by <session>]
npm run schedule -- set <name> [--cron … | --every … | --at …] [--note "..."] [--link <url|file>|none] [--by <session>|none]
npm run schedule -- list [--json] | remove <name> | next <name> [--count 5]
```

See [schedule](session-tools.md#schedule).

## Reporting and settings

### costs

```text
npm run costs -- [--range today|7d|30d|all] [--provider all|anthropic|gcp] [--group project|manager]
  [--project <name>] [--manager <name|id>] [--top N] [--json]
```

Defaults: the last 7 days, all providers, grouped by project (by manager when `--manager` is given), 3 top
sessions. See [costs](session-tools.md#costs).

### cue

```text
npm run cue -- add "<name>" [--project <p>] [--role worker|manager] --prompt "..."
npm run cue -- list [--project <p>] [--json] | remove "<name>" [--project <p>]
```

See [Project Cues](session-tools.md#project-cues).

### scm

```text
npm run scm -- allow-host <host> | remove-host <host> | list-hosts [--json]
```

Manages which self-managed GitHub or GitLab hosts may be polled for PR and CI status. Pass a bare host name. See
[PR and CI status](session-tools.md#session-links).
