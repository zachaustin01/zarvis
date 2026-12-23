# Troubleshooting

[← Docs](README.md)

Start with the self-diagnostic. It only reads, and each warning comes with a suggested fix.

```bash
npm run doctor
```

## The queue is empty, or sessions show "No signal"

- **No hooks.** Run `npm run setup`.
- **Sessions opened before setup.** Restart them.
- **A managed policy blocks `settings.json` hooks.** Claude sessions show no signal while Antigravity keeps
  reporting. Use [plugin install mode](configuration.md#plugin-install-mode).
- **The clone moved.** The hooks hold its absolute path. Run `npm run setup` again from the new place.
- **Nothing is happening.** A session appears once it fires a hook. "Idle" and "closed" can look the same, because
  the app shuts idle session processes down.

## A role skill does not load

Sessions already open need a restart to see a newly installed skill. If new sessions can't either, a managed policy
may block `~/.claude/skills/`: see [plugin install mode](configuration.md#plugin-install-mode).

## "port 5274 is already in use"

Zarvis is probably already running: open <http://127.0.0.1:5274>. Otherwise pick another port.

```bash
ZARVIS_PORT=5275 npm start
```

## Enter does not open the session

- A session started only in a terminal has no desktop record, so it is listed but cannot be opened.
- `ZARVIS_DRY_OPEN=1` in the server's environment turns opening off.
- Antigravity has no link to a conversation: see [Antigravity keystrokes](configuration.md#antigravity-keystrokes).

## No PR or CI status

Polling uses your own `gh` or `glab` login, so that tool must be installed and signed in. Only `github.com` and
`gitlab.com` are queried unless you allow another host:

```bash
npm run scm -- allow-host gitlab.example.com
```

## "scan failed", or a command exits 2 on a folder

A session folder exists but cannot be read, and Zarvis reports that instead of showing no sessions. Check the
permissions of the folder named in the message. On macOS, the terminal may need access to it under Privacy &
Security.

## A command says a file is not valid JSON

Zarvis will not write over a corrupt file. Fix it by hand or move it aside. `npm run doctor` names it.

## Old claims, locks or parked entries pile up

See what would be cleaned, then clean it. Only files under `~/.zarvis/` are changed.

```bash
npm run doctor -- --fix --dry-run
```

```bash
npm run doctor -- --fix
```

`--prune-orphans` also drops parked and done entries for sessions that no longer exist. It keeps them all if a
session folder is missing or unreadable, because it then cannot tell which sessions are gone.

## The page looks out of date

When files under `public/` change, an open page offers an **Update** button. A change to the server needs the
server restarted.

## Still stuck

[Open an issue](https://github.com/zachaustin01/zarvis/issues/new/choose) with the output of `npm run doctor`,
after removing personal paths, emails and session ids. Report security problems
[privately](../SECURITY.md) instead.
