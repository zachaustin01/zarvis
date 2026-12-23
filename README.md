# Zarvis

**Multi-agent orchestration for AI coding agents.** Zarvis organizes Claude Code and Antigravity sessions into
managers and workers, keeps them out of each other's way, and shows you which ones need an answer. It is a local
dashboard plus command-line tools the agents use themselves. It coordinates existing coding agents; it is not an
LLM agent framework and calls no models itself.

[![CI](https://github.com/zachaustin01/zarvis/actions/workflows/ci.yml/badge.svg)](https://github.com/zachaustin01/zarvis/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg)
![Zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)

![The Zarvis queue in three lanes: sessions that need you, working sessions and idle ones, grouped by project](docs/assets/queue.png)

<sup>The queue in lane view, with made-up sessions.</sup>

- **Hierarchy.** One interface session routes work to project managers, and each manager delegates to its own
  workers. A [skill per role](docs/roles-and-roster.md) says what that agent may do and how it reports back.
- **Attention queue.** Sessions blocked on a permission prompt or a question come first, longest wait first.
  **Enter** opens one in its desktop app, where you answer it. The dashboard never answers a prompt for you.
- **Checkout claims.** If a second live session tries to write to a checkout another one holds, it has to
  [ask you first](docs/session-tools.md#checkout-claims).
- **Resource locks.** Deploy environments, shared services and fixtures get a
  [named lock with a queue](docs/session-tools.md#resource-locks).
- **Parking and reports.** Set a session aside with a reason, wake date and handoff note; workers finish with a
  structured report.
- **Cost tracking.** Token usage and an [API-equivalent estimate](docs/session-tools.md#costs) per project or manager.

**Zero npm dependencies:** needs only Node >= 22.13. **Local only:** binds to 127.0.0.1 and rejects foreign
Host/Origin headers. The only outside lookups it makes itself are read-only PR and CI status checks, which you can
[turn off](docs/configuration.md).

**Supported OS:** macOS. CI also runs the tests on Linux. The code has Linux and Windows paths, but they are not
supported: nobody has verified them against a real desktop app.

> **Unofficial.** Zarvis is a personal tool, not affiliated with or endorsed by Anthropic or Google. It reads the
> desktop apps' local session records and uses their `claude://` links, none of which are a documented
> interface, so an app update can break it.

## Quick start

```bash
git clone https://github.com/zachaustin01/zarvis && cd zarvis
npm run setup     # installs the hooks and zarvis-* skills for Claude Code and Antigravity
npm start         # or: npm run dev, which restarts on file changes
```

Then open <http://127.0.0.1:5274> and **restart any sessions that were already open** so they pick up the hooks.
There is nothing to `npm install`. Preview what setup would change with `npm run setup -- --dry-run`, remove it all
with `npm run uninstall-hook`, and check the install with `npm run doctor`.

If a managed Claude Code policy blocks user skills or hooks, use
[plugin install mode](docs/configuration.md#plugin-install-mode).

## Views

| View | Key | Shows |
|---|---|---|
| Queue | `q` or `1` | Blocked, working, ready-for-review and idle sessions; `l` lays them out as three lanes |
| Roles | `t` or `2` | Interface → project managers → workers, plus checkouts and resource locks |
| Parked | `p` or `3` | Sessions set aside, with reason, wake date and handoff note |
| Schedule | `s` or `4` | Timeline of upcoming scheduled jobs |
| Costs | `$` or `5` | API-equivalent token cost per project or manager |

`Tab` cycles the views, `Cmd/Ctrl+K` opens the command palette, `n` starts a new session, and `?` shows every key.
Full list: [keys and parking](docs/keys-and-parking.md).

## How it works

Hooks in your coding agent write one small JSON marker per session under `~/.zarvis/`. The server joins those
markers with the desktop app's session records and transcripts, both read-only, and pushes the result to the page.
The command-line tools write to the same folder, so they work with the server stopped.

While running, Zarvis never writes to Claude's or Antigravity's files. The one exception is `npm run setup`, run
by you, which adds the hooks and skills. More: [architecture](docs/architecture.md), with the
[list of every file it writes](docs/architecture.md#state-files).

## Documentation

| Doc | Covers |
|---|---|
| [Keys and parking](docs/keys-and-parking.md) | Every key, park / done, acknowledge |
| [Roles and roster](docs/roles-and-roster.md) | Roles, the role skills, session lookup |
| [Session tools](docs/session-tools.md) | Links, reports, schedule, costs, claims, resource locks, events, cues |
| [Command line](docs/cli.md) | Every `npm run` command and its flags |
| [Configuration](docs/configuration.md) | Setup options, environment variables, `state.json` settings |
| [Troubleshooting](docs/troubleshooting.md) | Empty queue, missing skills, stale state |

All of it, including hooks, behaviour notes and architecture: [docs/](docs/README.md).

## Contributing

Pull requests are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md) first, since running `npm run setup` from a
working clone replaces your installed hooks. `npm test` needs no dependencies and only uses temp directories.
Changes are listed in the [changelog](CHANGELOG.md), security issues go through [SECURITY.md](SECURITY.md), and
everyone follows the [code of conduct](CODE_OF_CONDUCT.md).

## License

MIT, see [LICENSE](LICENSE).
