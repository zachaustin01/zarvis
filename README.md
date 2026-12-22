# Zarvis

**Multi-agent orchestration for AI coding agents.** Zarvis organizes Claude Code and Antigravity sessions into
managers and workers, keeps them out of each other's way, and shows you which ones need an answer. It is a local
dashboard plus a set of command-line tools the agents use themselves.

It coordinates existing coding agents; it is not an LLM agent framework and calls no models itself.

- **Hierarchy.** One interface session routes work to project managers, and each manager delegates to its own
  workers. A [skill per role](docs/roles-and-roster.md) says what that agent may do and how it reports back.
- **Attention queue.** Sessions blocked on a permission prompt come first, longest wait first. **Enter** opens one
  in the Claude desktop app, where you answer it. Zarvis never approves or denies a prompt.
- **Checkout claims.** If a second live session tries to write to a checkout another one holds, it has to
  [ask you first](docs/session-tools.md#checkout-claims).
- **Resource locks.** Deploy environments, shared services and fixtures get a
  [named lock with a queue](docs/session-tools.md#resource-locks).
- **Parking and reports.** Set a session aside with a reason, wake date and handoff note; workers finish with a
  structured report.
- **Cost tracking.** Token usage and an [API-equivalent estimate](docs/session-tools.md#costs) per project or manager.

**Zero npm dependencies:** needs only Node >= 22.13. **Local only:** binds to 127.0.0.1 and rejects foreign
Host/Origin headers. The only outside lookups it makes itself are read-only PR and CI status checks, which you can
[turn off](#configuration).

**Supported OS:** macOS. CI also runs the tests on Linux. The code has Linux and Windows paths, but they are not
supported: nobody has verified them against a real desktop app.

> **Unofficial.** Zarvis is a personal tool, not affiliated with or endorsed by Anthropic. It reads the
> Claude desktop app's local session records and uses its `claude://` links, none of which are a
> documented interface, so an app update can break it.

## Contents

[Quick start](#quick-start) · [What it shows](#what-it-shows) · [What Zarvis writes](#what-zarvis-writes) ·
[Setup details](#setup-details) · [Everyday use](#everyday-use) · [Reference docs](#reference-docs) ·
[Configuration](#configuration) · [Repo layout](#repo-layout) · [Test](#test) · [Contributing](#contributing)

## Quick start

```bash
git clone https://github.com/zachaustin01/zarvis && cd zarvis
npm run setup     # installs the Claude Code hook and the zarvis-* skills
npm run dev       # or: npm start
```

Then open <http://127.0.0.1:5274> (override with `ZARVIS_PORT`) and **restart any Claude sessions
that were already open** so they pick up the hook. `npm install` installs nothing and is optional.

## What it shows

| View | Key | Shows |
|---|---|---|
| Queue | `q` or `1` | Blocked, working and idle sessions, longest wait first; `l` lays them out as three lanes |
| Roles | `t` | Interface → project managers → workers, plus checkouts |
| Parked | `p` | Sessions set aside, with reason, wake date and handoff note |
| Schedule | `s` | Timeline of upcoming scheduled jobs |
| Costs | `$` | API-equivalent token cost per project or manager |

`Tab` cycles the views, `Cmd/Ctrl+K` opens the command palette, `?` shows every key. Full list:
[docs/keys-and-parking.md](docs/keys-and-parking.md).

The bell (`Shift+N`) lists alerts. One counts as read once it has been shown on a page of that list, and a
"blocked" alert is marked read by itself when its session unblocks or ends.

## What Zarvis writes

While running, Zarvis **never writes to Claude's files**. Its writes are all under `~/.zarvis/`
(or `$ZARVIS_HOME`): hook markers (`blocked/`, `working/`), `claims/`, `links/`, `roles/`,
`schedules.json`, `events.jsonl` and `state.json` (names, parked, done).

The one exception is `npm run setup`, run by you: it adds the hooks to `~/.claude/settings.json`
and `~/.gemini/config/hooks.json`, and installs the `zarvis-interface`, `zarvis-manager` and `zarvis-worker`
skills into `~/.claude/skills/` and `~/.gemini/config/skills/` (or, with `--mode plugin`, the skills and
hooks as one plugin under `~/.zarvis/plugin/`; see [Plugin install mode](#plugin-install-mode)).

## Setup details

Blocked and working states are surfaced through opt-in lifecycle hooks. Without them
the queue is always empty.

- Only Zarvis's own entries are added; your other hooks and settings are kept intact.
- Previous settings/hooks files are backed up first, and invalid JSON is never written.
- A symlinked config file (say, into a dotfiles repo) stays a symlink: its target is updated, and file modes are kept.
- Re-running `npm run setup` is safe, including after moving the clone or updating Zarvis.
- `--dry-run` prints the result without writing; `--settings <file>` and `--antigravity-hooks <file>` target custom config files.
- `npm run uninstall-hook` removes the hooks and skills again from both platforms (whichever skill form was installed).

### Plugin install mode

A managed Claude Code policy can silently switch off the places Zarvis installs into:

- **Skills.** `~/.claude/skills/` is not loaded when `strictKnownMarketplaces` lacks the `{ "source": "skills-dir" }`
  entry, or when `strictPluginOnlyCustomization` covers `skills`. No session can load its role skill.
- **Hooks.** The hooks in `~/.claude/settings.json` don't run when `strictPluginOnlyCustomization` covers `hooks`.
  Every Claude session then shows "No signal" in the Queue, while Antigravity keeps reporting.

Plugins still load under `strictPluginOnlyCustomization`, so plugin mode packages the skills **and the hooks** as one
plugin:

```bash
npm run setup -- --mode plugin --write-env
```

This writes `~/.zarvis/plugin/zarvis/`, which holds `.claude-plugin/plugin.json`, the three skills and
`hooks/hooks.json`. That last file has the same events and modes as the `settings.json` entries, pointing at this
clone's hook script. It also adds `~/.zarvis/plugin` to `CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of
`~/.claude/settings.json`, backing the file up first. It then removes Zarvis's own hooks from `settings.json` and
its loose skills from `~/.claude/skills/`. Each signal is written exactly once, and new sessions pick the change up.

- **Without `--write-env`,** setup changes no env setting and only prints the line to add. The hooks then stay in
  `settings.json`, because a plugin carries them only once Claude Code is pointed at it. They move into the plugin
  as soon as that `env` line is in place and you re-run setup. A variable set only in your shell doesn't count,
  because the desktop app may not see it.
- **For one session,** run `claude --plugin-dir ~/.zarvis/plugin` (skills only, until the hooks move).
- **If `CLAUDE_CODE_PLUGIN_DIRS` already names a folder holding a zarvis plugin,** setup updates that one in place.
  A second `zarvis@inline` would conflict. In a hand-built plugin whose `skills/zarvis-*` are symlinks to Zarvis's own
  skills (for example to `~/.claude/skills/zarvis-*`), setup replaces each link with a real folder and says so; it
  refuses links to anything else. A custom `--settings` file never looks at the environment's
  `CLAUDE_CODE_PLUGIN_DIRS`, so tests and sandboxes can't reach your real plugin.
- **Skill names.** The plugin reports as `zarvis@inline`, and its skills also answer to `zarvis:zarvis-worker` and
  the like. Their triggers live in the descriptions, so role tags work either way.

| Mode | What it installs |
|------|------------------|
| `--mode skills` (default) | Loose skills in `~/.claude/skills/` and hooks in `settings.json`, as before |
| `--mode plugin` | One plugin in `~/.zarvis/plugin/` (or `--plugin-dir <dir>`), carrying the skills and, once the `env` line names it, the hooks |
| `--mode auto` | Plugin mode when the policy blocks `~/.claude/skills/` or `settings.json` hooks, otherwise the default. Setup reads `strictKnownMarketplaces`, `strictPluginOnlyCustomization` and `allowManagedHooksOnly` from the managed-settings file, plus `claude plugin details zarvis-interface`. With no policy file to go on (for example, a policy delivered remotely or by MDM), it also picks plugin mode when Zarvis's hooks are in `settings.json` but Claude transcripts are moving with no Claude hook signal. Otherwise it keeps the default and prints the exact `--mode plugin --write-env` command. |

Setup prints which mode it chose and why, and re-running in another mode switches cleanly. `npm run uninstall-hook`
removes every form.

**Hooks that can't run in any mode.** `allowManagedHooksOnly`, or a managed `disableAllHooks`, skips plugin hooks
too. Setup and doctor say so. Then only the policy owner can help, by allowing the hooks or delivering them as
managed hooks.

**The smaller fix.** Plugin mode is a workaround you can apply on your own. If you can reach whoever manages the
policy, there is a smaller fix on their side:

- Add `{ "source": "skills-dir" }` to `strictKnownMarketplaces`.
- Drop `skills` and `hooks` from `strictPluginOnlyCustomization`.

The default mode then works.

**Doctor.** `npm run doctor` checks whichever form is installed and reads the managed policy. It reports hook
activity for Claude Code and Antigravity separately, so one can't hide the other. It also warns when Claude
transcripts are being written but no Claude hook signal arrives: hooks that are configured but not running.

The hook entries, a manual install and a way to try it with a fake payload are in
[docs/hook.md](docs/hook.md).

## Everyday use

| I want to… | Do this |
|---|---|
| Jump to a blocked session | Open the Queue, `j`/`k` to select, `Enter` |
| Start a new session | `n` (then `i` / `m` / `w` to prefill an interface, manager or worker prompt) |
| Set a session aside | `y` to acknowledge a finished one, `P` to park it, `u` to unpark, `d` to mark done, `z` to undo |
| Tag roles by hand | `c`, then `i` / `m` / `w` / `x` |
| Find any session | `Cmd/Ctrl+K`, or `/` to search the role tree |
| Look up sessions from a terminal or agent | `npm run roster -- list` |
| Log an event, link or schedule from an agent | `npm run event`, `npm run link`, `npm run schedule` |

### Command-line tools

All run with the server stopped; none need extra setup beyond `npm run setup`.

| Command | Purpose | Docs |
|---|---|---|
| `npm run roster` | Look up sessions, roles, managers, running state; `mine` is a manager's own view, `index` the interface's | [roles-and-roster](docs/roles-and-roster.md#session-lookup) |
| `npm run park` | Managers and workers park or mark done finished sessions | [keys-and-parking](docs/keys-and-parking.md#managers-parking-their-own-workers) |
| `npm run claims` | Claim / release a checkout, list holders | [session-tools](docs/session-tools.md#checkout-claims) |
| `npm run resource` | Request / release a shared outside resource (deploy slot, service, fixture), with a queue and optional checks | [session-tools](docs/session-tools.md#resource-locks) |
| `npm run link` | Attach links to a session card | [session-tools](docs/session-tools.md#session-links) |
| `npm run report` | Record or inspect a structured worker report | [session-tools](docs/session-tools.md#structured-worker-reports) |
| `npm run event` | Push a line to the footer ticker | [session-tools](docs/session-tools.md#pushing-events) |
| `npm run schedule` | Register scheduled jobs for the timeline | [session-tools](docs/session-tools.md#schedule) |
| `npm run costs` | Token usage and API-equivalent cost | [session-tools](docs/session-tools.md#costs) |
| `npm run project` | Tag sessions with a project | [session-tools](docs/session-tools.md#costs) |
| `npm run cue` | Save and list reusable Project Cues | [session-tools](docs/session-tools.md#project-cues) |
| `npm run role` | Set, clear or reset session roles from the CLI | [roles-and-roster](docs/roles-and-roster.md#role-cli) |
| `npm run doctor` | Self-diagnostic for hooks, skills, sources, and `~/.zarvis/` hygiene (`--json`, `--fix`, `--dry-run`) | [hook](docs/hook.md) |

## Reference docs

| Doc | Covers |
|---|---|
| [docs/hook.md](docs/hook.md) | Hook entries, manual install, testing with a fake payload |
| [docs/keys-and-parking.md](docs/keys-and-parking.md) | Every key, park / done, manager parking CLI |
| [docs/roles-and-roster.md](docs/roles-and-roster.md) | Roles, interface/manager/worker skills, `roster.md`, session lookup |
| [docs/session-tools.md](docs/session-tools.md) | Links, schedule, costs, projects, checkout claims, events |
| [docs/behaviour.md](docs/behaviour.md) | Working/idle/background states, context use, page updates, env vars |

## Configuration

| Variable | Effect |
|---|---|
| `ZARVIS_PORT` | Port (default 5274; `0` picks a free one and prints it) |
| `ZARVIS_HOME` | Where Zarvis keeps its files (default `~/.zarvis`) |
| `ZARVIS_MAX_AGE_HOURS` | Drop markers older than this (default 12) |
| `ZARVIS_WORKING_MAX_AGE_MIN` | Drop a quiet working session after this (default 30) |
| `ZARVIS_CONTEXT_WINDOW` | Reference window for the context bar (default 1,000,000) |
| `ZARVIS_AUTO_EVENTS=0` / `ZARVIS_AUTO_LINKS=0` | Turn off automatic ticker events / card links |
| `ZARVIS_SCM_POLL=0` / `ZARVIS_SCM_POLL_SEC=60` | Disable or tune read-only PR/MR & CI polling (`"scmPoll": false` in `state.json`) |
| `ZARVIS_SCM_HOSTS=gitlab.example.com` | Comma-separated self-managed GitHub/GitLab hosts allowlisted for `gh`/`glab` polling (`scmAllowedHosts` in `state.json`) |
| `ZARVIS_DESKTOP_SESSIONS`, `ZARVIS_CLI_PROJECTS` | Override where session records are read from |
| `ZARVIS_DRY_OPEN=1` | Report the `claude://` link instead of opening it |
| `ZARVIS_NOTIFY_BLOCKED_AFTER_SEC` | Grace delay in seconds before a `blocked` session notifies (default `15`, `0` = immediate) |
| `ZARVIS_OS_NOTIFICATIONS=1` | Opt-in macOS `osascript` notification fallback when no browser client is connected |

## Repo layout

```
server.mjs      HTTP server and live (SSE) payload
hooks/          zarvis-hook.mjs, the fail-safe Claude Code hook
lib/            logic: queue, roles, claims, costs, schedule, events, CLI cores
scripts/        thin entry points for the npm run commands
public/         the dashboard (plain JS/CSS, no build step)
skills/         zarvis-interface, -manager, -worker, copied by setup
test/           node --test suites and fixtures
docs/           reference documentation
```

## Test

```bash
npm test     # node --test, no test dependencies
```

Tests only ever use temp directories, never your real `~/.zarvis` or `~/.claude`.

## Contributing

Fork, branch, and open a PR against `main`. The short version:

1. Keep it **zero-dependency** (Node built-ins and plain browser JS).
2. Add tests, using temp dirs only; run `npm test`.
3. No personal paths, emails, session ids or tokens in code, tests or docs.
4. Hooks must never break a session: fail safe, stay fast.
5. Update the README or `docs/` when behaviour, env vars or commands change.

Details, UI rules and the PR checklist: [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: [SECURITY.md](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE).
