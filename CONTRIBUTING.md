# Contributing to Zarvis

Thanks for helping. Fork the repo, branch, and open a pull request against `main`; direct pushes to `main` are not used.

## Run it and test it

```bash
npm start      # the dashboard
npm test       # node --test, no test dependencies
```

Needs Node >= 22.13, and nothing to install. CI runs `npm test` on Linux (Node 22.13 and 24) and macOS (Node 24), and `node --check` on every `.js` and `.mjs` file, for every PR.

A separate `lint` job runs Biome over `test/` and `public/keys.js`, the parts that are clean so far; warnings fail it. CI fetches Biome for that job only. To run the same check yourself (this downloads Biome into the npm cache):

```bash
npx --yes @biomejs/biome@2.6.11 lint --error-on-warnings test public/keys.js
```

## Where things live

| Path | Holds |
|---|---|
| `server.mjs` | HTTP server and live payload |
| `hooks/` | The Claude Code and Antigravity hooks |
| `lib/` | The logic: one module per concern, `*-cli.mjs` for each command, `cli.mjs` for shared flag parsing |
| `scripts/` | Thin entry points for the `npm run` commands, and `setup.mjs` |
| `public/` | The dashboard: plain ES modules and CSS, no build step |
| `skills/` | The role skills setup installs; `{{ZARVIS_DIR}}` becomes the clone path |
| `test/` | `node --test` suites; `test/helpers/` for a sandboxed server, a minimal DOM, temp dirs and shared fixtures |
| `docs/` | Documentation; start at [docs/README.md](docs/README.md) |

The [architecture guide](docs/architecture.md) has the data flow, every module and every state file.

A new command goes in `lib/<name>-cli.mjs` with a thin `scripts/<name>.mjs`, parses its flags with `parseFlags` and runs inside `runCli` (both in `lib/cli.mjs`), so `--help`, `--flag=value` and exit codes behave like the others.

## Do not run `npm run setup` from a working clone

If you also use Zarvis day to day, `npm run setup` in a fork, branch or worktree replaces your installed hooks and `zarvis-*` skills with ones that point at **that** clone. Every Claude Code and Antigravity session then runs your work in progress, and deleting the clone leaves hooks pointing at files that are gone. `npm run uninstall-hook` is no safer from there: it removes your installed copy.

To try setup, or the server, use a throwaway home. `env -i` matters: a Claude Code shell exports variables (`CLAUDE_CODE_PLUGIN_DIRS`, `ZARVIS_HOME` and so on) that would otherwise lead back to your real files.

```bash
export ZARVIS_SANDBOX="$(mktemp -d)"
```

```bash
env -i HOME="$ZARVIS_SANDBOX" PATH="$PATH" npm run setup
```

```bash
env -i HOME="$ZARVIS_SANDBOX" PATH="$PATH" ZARVIS_PORT=5275 ZARVIS_DRY_OPEN=1 npm start
```

The dashboard at <http://127.0.0.1:5275> starts empty, apart from your real one on 5274. `ZARVIS_DRY_OPEN=1` stops **Enter** from opening the real desktop app.

To check that a hook reaches it, pipe the hook a [fake payload](docs/hook.md) from another terminal in the clone. Keep the `env -i`: setting only `HOME` in a shell that exports `ZARVIS_HOME` writes to your real one. In that terminal, set `ZARVIS_SANDBOX` to the same directory first.

```bash
echo '{"session_id":"00000000-0000-4000-8000-000000000001","cwd":"/path/to/repo","message":"Claude needs your permission to use Bash"}' | env -i HOME="$ZARVIS_SANDBOX" PATH="$PATH" node hooks/zarvis-hook.mjs set
```

The dashboard then shows the hook as live. The Queue stays empty, because the sandbox has no desktop session records.

If you already ran setup from the wrong clone, run `npm run setup` again from the clone you want live (add `--mode plugin --write-env` if you use plugin mode).

## Rules

- **Zero dependencies.** No `dependencies`, `devDependencies`, bundlers or CDN scripts. Use Node built-ins and plain browser JS.
- **Tests use temp dirs only.** Never read or write the real `~/.zarvis`, `~/.claude/settings.json` or `~/.claude` transcripts. Create a dir with `tmpDir` from `test/helpers/tmp.mjs`, which removes it when the test process exits, and pass it in (`ZARVIS_HOME` etc., or an explicit `--settings` path). New code that touches those locations must take the path as a parameter or env override so it can be tested this way. A test that needs a running server starts it with `startServer` from `test/helpers/server.mjs`, which sandboxes it and picks the port. `test/helpers/fixtures.mjs` has session ids, desktop session records and `cli` to run a CLI entry point.
- **No personal data in the repo.** No real home paths, usernames, emails, session ids, tokens or transcripts, in code, tests, fixtures or docs. Use placeholders like `/opt/zarvis/...` or `/home/user/...`.
- **Hooks must never break a session.** The hook is fail-safe and fast; keep it that way. How hooks and the installer work: [Hooks](docs/hook.md). Skills, roles and the roster: [Roles](docs/roles-and-roster.md#roles) and [Roster](docs/roles-and-roster.md#roster).

## UI rules (`public/`)

- `render()` rewrites `#list`. Effects, overlays and decoration live outside it so a re-render never wipes them.
- Animate `transform` and `opacity` only.
- Honour `prefers-reduced-motion`.
- Keep the key map and its tests (`test/keys.test.mjs`) intact; update both together when a key changes. See [Keys](docs/keys-and-parking.md).
- Text contrast must meet WCAG AA (4.5:1 body text).

## Pull request checklist

- [ ] `npm test` passes, with tests for new behaviour
- [ ] No new dependencies
- [ ] Tests use temp dirs only
- [ ] No personal paths, emails or tokens
- [ ] UI changes follow the rules above
- [ ] README, `docs/` and `CHANGELOG.md` updated if behaviour, env vars or commands changed

Participation is covered by the [code of conduct](CODE_OF_CONDUCT.md).

## Reporting security issues

Do not open a public issue. Use GitHub's private vulnerability reporting (the repo's **Security** tab, then **Report a vulnerability**). See [SECURITY.md](SECURITY.md).
