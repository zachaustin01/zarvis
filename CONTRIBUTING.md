# Contributing to Zarvis

Thanks for helping. Fork the repo, branch, and open a pull request against `main`; direct pushes to `main` are not used.

## Run it and test it

```bash
npm start      # the dashboard
npm test       # node --test, no test dependencies
```

Needs Node >= 22.13. See [Quick start](README.md#quick-start) and [Test](README.md#test) in the README. CI runs `npm test` on Linux and macOS, and `node --check` on every `.js` and `.mjs` file, for every PR.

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

The dashboard at <http://127.0.0.1:5275> starts empty, apart from your real one on 5274. To put a session on it, send the hook a [fake payload](docs/hook.md) with the same `HOME`. `ZARVIS_DRY_OPEN=1` stops **Enter** from opening the real desktop app.

If you already ran setup from the wrong clone, run `npm run setup` again from the clone you want live (add `--mode plugin --write-env` if you use plugin mode).

## Rules

- **Zero dependencies.** No `dependencies`, `devDependencies`, bundlers or CDN scripts. Use Node built-ins and plain browser JS.
- **Tests use temp dirs only.** Never read or write the real `~/.zarvis`, `~/.claude/settings.json` or `~/.claude` transcripts. Create a dir with `fs.mkdtemp` under `os.tmpdir()` and pass it in (`ZARVIS_HOME` etc., or an explicit `--settings` path). New code that touches those locations must take the path as a parameter or env override so it can be tested this way. A test that needs a running server starts it with `startServer` from `test/helpers/server.mjs`, which sandboxes it and picks the port.
- **No personal data in the repo.** No real home paths, usernames, emails, session ids, tokens or transcripts, in code, tests, fixtures or docs. Use placeholders like `/opt/zarvis/...` or `/home/user/...`.
- **Hooks must never break a session.** The hook is fail-safe and fast; keep it that way. How hooks and the installer work: [The hook](docs/hook.md). Skills, roles and the roster: [Roles](docs/roles-and-roster.md#roles) and [Roster](docs/roles-and-roster.md#roster).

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
- [ ] README updated if behaviour, env vars or commands changed

## Reporting security issues

Do not open a public issue. Use GitHub's private vulnerability reporting (the repo's **Security** tab, then **Report a vulnerability**). See [SECURITY.md](SECURITY.md).
