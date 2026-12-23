# Configuration

[← Docs](README.md)

## Setup

`npm run setup` installs, for Claude Code and Antigravity:

| | Claude Code | Antigravity |
|---|---|---|
| Hooks | `~/.claude/settings.json` | `~/.gemini/config/hooks.json` |
| Skills `zarvis-interface`, `-manager`, `-worker` | `~/.claude/skills/` | `~/.gemini/config/skills/` |

Without the hooks the queue is always empty.

- Only Zarvis's own entries and files are touched; your other hooks and settings are kept.
- Anything overwritten is backed up beside itself first, and nothing is written if a config file is not valid JSON.
- A symlinked config file (say, into a dotfiles repo) stays a symlink: its target is updated, and file modes are kept.
- Running it again is safe, including after moving the clone or updating Zarvis. Re-run it then: the installed
  skills and hooks hold the clone's absolute path.

| Flag | Effect |
|---|---|
| `--dry-run` | Print the result, write nothing |
| `--claude-only`, `--antigravity-only` | Touch one platform (not both flags at once) |
| `--settings <file>` | Another Claude settings file; skills go in `skills/` beside it |
| `--skills-dir <dir>` | Another Claude skills folder |
| `--antigravity-hooks <file>` | Another Antigravity hooks file; skills go beside it |
| `--antigravity-skills-dir <dir>` | Another Antigravity skills folder |
| `--mode skills\|plugin\|auto` | How Claude Code gets the skills (default `skills`) |
| `--plugin-dir <dir>` | Plugin root for plugin mode |
| `--write-env` | In plugin mode, also point Claude Code at the plugin |

Naming a custom Claude path alone leaves Antigravity untouched.

`npm run uninstall-hook` removes the hooks and skills from both platforms, whichever form was installed.

## Plugin install mode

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
| `--mode skills` (default) | Loose skills in `~/.claude/skills/` and hooks in `settings.json` |
| `--mode plugin` | One plugin in `~/.zarvis/plugin/` (or `--plugin-dir <dir>`), carrying the skills and, once the `env` line names it, the hooks |
| `--mode auto` | Plugin mode when the policy blocks `~/.claude/skills/` or `settings.json` hooks, otherwise the default. Setup reads `strictKnownMarketplaces`, `strictPluginOnlyCustomization` and `allowManagedHooksOnly` from the managed-settings file, plus `claude plugin details zarvis-interface`. With no policy file to go on (for example, a policy delivered remotely or by MDM), it also picks plugin mode when Zarvis's hooks are in `settings.json` but Claude transcripts are moving with no Claude hook signal. Otherwise it keeps the default and prints the exact `--mode plugin --write-env` command. |

Setup prints which mode it chose and why, and re-running in another mode switches cleanly. Antigravity is installed
the same way in every mode.

**Hooks that can't run in any mode.** `allowManagedHooksOnly`, or a managed `disableAllHooks`, skips plugin hooks
too. Setup and doctor say so. Then only the policy owner can help, by allowing the hooks or delivering them as
managed hooks.

**The smaller fix.** Plugin mode is a workaround you can apply on your own. If you can reach whoever manages the
policy, there is a smaller fix on their side:

- Add `{ "source": "skills-dir" }` to `strictKnownMarketplaces`.
- Drop `skills` and `hooks` from `strictPluginOnlyCustomization`.

The default mode then works.

## Environment variables

The server, the hooks and the CLIs each read the environment they are started in. A variable that changes what a
hook does must be set for the agent's sessions, not only for the server.

### Server and storage

| Variable | Effect |
|---|---|
| `ZARVIS_PORT` | Port (default 5274; `0` picks a free one and prints it) |
| `ZARVIS_HOME` | Where Zarvis keeps its files (default `~/.zarvis`) |
| `ZARVIS_DRY_OPEN=1` | Open nothing and type nothing; report what would have happened |
| `ZARVIS_MAX_AGE_HOURS` | Drop markers older than this (default 12) |
| `ZARVIS_WORKING_MAX_AGE_MIN` | Drop a quiet working session after this (default 30) |
| `ZARVIS_COSTS_WARM=0` | Don't scan transcripts for costs at startup |

### Features

| Variable | Effect | `state.json` setting |
|---|---|---|
| `ZARVIS_AUTO_EVENTS=0` | No automatic push / PR ticker events | `"autoEvents": false` |
| `ZARVIS_AUTO_LINKS=0` | No automatic card links | `"autoLinks": false` |
| `ZARVIS_AUTO_SCHEDULES=0` | Don't register in-session schedules | `"autoSchedules": false` |
| `ZARVIS_GIT_STATUS=0` | No local git status on checkouts | `"gitStatus": false` |
| `ZARVIS_SCM_POLL=0` | No PR / CI polling | `"scmPoll": false` |
| `ZARVIS_SCM_POLL_SEC` | Seconds between polls (default 60) | |
| `ZARVIS_SCM_HOSTS` | Comma-separated self-managed GitHub / GitLab hosts that may be polled | `"scmAllowedHosts": []` |
| `ZARVIS_CONTEXT_WINDOW` | Reference window for the context bar (default 1,000,000) | |
| `ZARVIS_WORKER_WARN_TOKENS` | Context size at which a worker is flagged (default 200000; `0` disables) | `"workerWarnTokens"` |
| `ZARVIS_NOTIFY_BLOCKED_AFTER_SEC` | Delay before a blocked session notifies (default 15; `0` is immediate) | `"notifyBlockedAfterSec"` |
| `ZARVIS_OS_NOTIFICATIONS=1` | macOS notifications while no browser page is connected | |
| `ZARVIS_KEYSTROKES` | `1` allows Antigravity keystrokes, `0` forbids them. `ZARVIS_MAC_AUTOMATION` is an older name | |

The [checkout write policy](behaviour.md#behaviour-notes) has its own three:
`ZARVIS_DISALLOW_DOT_CLAUDE_WORKTREES`, `ZARVIS_PROTECTED_PRIMARY_CHECKOUTS` and `ZARVIS_CHECKOUT_POLICY_DECISION`.

### Where files are read from and installed to

| Variable | Effect |
|---|---|
| `ZARVIS_DESKTOP_SESSIONS` | The desktop app's session records folder |
| `ZARVIS_CLI_PROJECTS` | The Claude transcripts folder (default `projects/` under `CLAUDE_CONFIG_DIR` or `~/.claude`) |
| `ANTIGRAVITY_HOME` | An extra Antigravity data folder, searched before the usual ones under `~/.gemini` |
| `ZARVIS_AGY_BRAIN` | The Antigravity `brain/` folder that costs are read from |
| `GEMINI_CONFIG_DIR` | Where Antigravity automations are read from (default `~/.gemini/config`) |
| `CLAUDE_SETTINGS`, `CLAUDE_SKILLS_DIR` | Same as setup's `--settings` and `--skills-dir` |
| `ANTIGRAVITY_HOOKS`, `ANTIGRAVITY_SKILLS_DIR` | Same as `--antigravity-hooks` and `--antigravity-skills-dir` |
| `ZARVIS_PLUGIN_DIR` | Same as `--plugin-dir` |

A [resource check](session-tools.md#resource-locks) is given `ZARVIS_RESOURCE_KEY`, `ZARVIS_RESOURCE_ACTION` and
`ZARVIS_RESOURCE_SESSION`.

## Settings files

Settings that should apply to every process go in `~/.zarvis/state.json` under the names above. Zarvis keeps keys
it does not know, and never writes over a `state.json` that is not valid JSON.

| File | Holds |
|---|---|
| `~/.zarvis/resources.json` | [Declared resources and checks](session-tools.md#resource-locks) |
| `~/.zarvis/pricing.json` | [Model price overrides](session-tools.md#costs) |

## Antigravity keystrokes

Antigravity has no link that opens a conversation. By default Zarvis opens the app and, on macOS, copies the title
or prompt to the clipboard for you to paste. It can instead type the keys itself, which needs macOS Accessibility
permission. Turn that on per browser from the palette ("toggle auto-open keystrokes"), or for the server with
`ZARVIS_KEYSTROKES=1` or `npm start -- --keystrokes`. `ZARVIS_KEYSTROKES=0` forbids it whatever the page asks.
