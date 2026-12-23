# Security policy

## Reporting a vulnerability

Please report it privately through GitHub's private vulnerability reporting: open the repository's **Security** tab
and choose **Report a vulnerability**. Do not file a public issue or pull request for a suspected vulnerability.
Fixes go into `main`; there are no maintained older releases.

Reports about the hooks, the installer, the command-line tools and the local server are all welcome.

## What Zarvis can do on your machine

Zarvis runs locally as your user. It is not a sandbox, and it trusts other processes of your user account.

**Reads** the desktop apps' session records and transcripts, git status in your checkouts, and, through your own
`gh` / `glab` login, the status of linked pull and merge requests (read-only, allowlisted hosts).

**Writes** under `~/.zarvis/`. `npm run setup`, run by you, also edits `~/.claude/settings.json` and
`~/.gemini/config/hooks.json` and installs skills.

**Acts on the desktop** when you use the dashboard:

- opens `claude://` links, the Antigravity app, and files that a session posted as links (documents and images open;
  anything else is only revealed in the file manager);
- on macOS, writes the clipboard with the title or prompt you are about to paste into Antigravity;
- only if you turn it on, sends keystrokes to Antigravity with AppleScript (`ZARVIS_KEYSTROKES=0` forbids it).

**Runs commands** you configured: the `resource` CLI runs the checks listed in `~/.zarvis/resources.json`, with no
shell, and never ones named by a repository.

**Affects agent sessions** through the hooks: the checkout claim guard can make a tool call ask you first, or deny
it under the opt-in checkout write policy. The Antigravity hook also answers `allow` to other tool calls.

The server listens on 127.0.0.1 only and checks `Host` and `Origin`. It has no authentication, so anything already
running on your machine can call it. `ZARVIS_DRY_OPEN=1` turns off everything it does to the desktop.
