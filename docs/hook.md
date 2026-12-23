# Hooks

[← Docs](README.md)

Blocked state is not visible anywhere in the agents' files, so it comes from opt-in hooks. Without them the queue
is always empty. There is one script per platform: `hooks/zarvis-hook.mjs` for Claude Code and
`hooks/zarvis-antigravity-hook.mjs` for [Antigravity](#antigravity).

## Claude Code

`npm run setup` adds the hook to `~/.claude/settings.json`:

- Only Zarvis's own entries are added. Your other hooks and settings are kept as they are.
- The previous file is backed up beside it (`settings.json.zarvis-backup-<time>`) first, and an
  invalid settings file is never written.
- A symlinked `settings.json` stays a symlink: its target is updated. The file keeps its mode, and so does the backup.
- Running it again is safe, including after moving the clone: it leaves exactly one set, pointing
  at the current `hooks/zarvis-hook.mjs`.
- `--dry-run` prints the result without writing; `--settings <file>` (or `CLAUDE_SETTINGS`) targets
  another settings file.
- Sessions already open need a restart to pick it up. After updating Zarvis, re-run `npm run setup` to
  install new hook events (`PermissionRequest`, `SubagentStop` were added for subagent prompts).

- After updating Zarvis or moving the clone, run `npm run doctor` (add `--json` for machine output, or `--fix` / `--fix --dry-run` to safely clean stale `~/.zarvis/` locks, dead-PID claims, and ghost interface role tags without touching `~/.claude` or `~/.gemini`).

`npm run uninstall-hook` takes the entries out again. Setup is the one time Zarvis writes to
Claude files (the settings and the role skills), and only when you run it. Doing it by hand
instead, the entries are:

```json
{
  "hooks": {
    "Notification": [{ "matcher": "permission_prompt", "hooks": [{ "type": "command", "command": "node \"/ABSOLUTE/PATH/zarvis/hooks/zarvis-hook.mjs\" set" }] }],
    "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "node \"/ABSOLUTE/PATH/zarvis/hooks/zarvis-hook.mjs\" set" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node \"/ABSOLUTE/PATH/zarvis/hooks/zarvis-hook.mjs\" start" }] }],
    "PreToolUse": [
      { "hooks": [{ "type": "command", "command": "node \"/ABSOLUTE/PATH/zarvis/hooks/zarvis-hook.mjs\" resume" }] },
      { "hooks": [{ "type": "command", "command": "node \"/ABSOLUTE/PATH/zarvis/hooks/zarvis-hook.mjs\" guard", "timeout": 5 }] }
    ],
    "PostToolUse": [
      { "hooks": [{ "type": "command", "command": "node \"/ABSOLUTE/PATH/zarvis/hooks/zarvis-hook.mjs\" work" }] },
      { "hooks": [{ "type": "command", "command": "node \"/ABSOLUTE/PATH/zarvis/hooks/zarvis-hook.mjs\" guardpost", "timeout": 5 }] }
    ],
    "PermissionDenied": [{ "hooks": [{ "type": "command", "command": "node \"/ABSOLUTE/PATH/zarvis/hooks/zarvis-hook.mjs\" resume" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "node \"/ABSOLUTE/PATH/zarvis/hooks/zarvis-hook.mjs\" idle" }] }],
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "node \"/ABSOLUTE/PATH/zarvis/hooks/zarvis-hook.mjs\" idle" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "node \"/ABSOLUTE/PATH/zarvis/hooks/zarvis-hook.mjs\" done" }] }],
    "SubagentStop": [{ "hooks": [{ "type": "command", "command": "node \"/ABSOLUTE/PATH/zarvis/hooks/zarvis-hook.mjs\" agentstop" }] }]
  }
}
```

Try it without the hook by piping a fake payload (use a real `cliSessionId` from a desktop session):

```bash
echo '{"session_id":"<cliSessionId>","cwd":"/path/to/repo","message":"Claude needs your permission to use Bash"}' | node hooks/zarvis-hook.mjs set
```

## Antigravity

`npm run setup` adds a `zarvis` entry to `~/.gemini/config/hooks.json` and leaves other entries alone. It calls
`hooks/zarvis-antigravity-hook.mjs` with one mode per event:

| Event | Mode | Does |
|---|---|---|
| `SessionStart` | `session_start` | Registers the session as idle |
| `PreInvocation` | `pre_invocation` | Marks it working and reads a role tag from the first prompt |
| `PreToolUse` (all tools) | `pre_tool_use` | Refreshes the marker and runs the [checkout claim](session-tools.md#checkout-claims) guard |
| `PostToolUse` (all tools) | `post_tool_use` | Refreshes the marker; adds push / PR events, card links and schedules |
| `Stop` | `stop` | Marks it idle, waiting on your answer, or still working while background commands run |

The hook always prints JSON and exits 0. To `PreToolUse` it answers `{"decision":"allow"}`, or the claim guard's
`ask` (or `deny`, under the checkout write policy) with the reason.

To write the entry by hand, use the shape `buildAntigravityHookConfig` returns in
`lib/antigravity-hook-config.mjs`. `npm run setup -- --antigravity-only --dry-run` prints it.
