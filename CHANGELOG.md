# Changelog

Notable changes to Zarvis. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). No
version has been tagged yet.

## Unreleased

### Upgrading

After `git pull`, run `npm run setup` again (add `--mode plugin` if you use plugin mode): the role skills changed, and
until you do `doctor` warns that the installed ones are outdated. Then restart the server.

### Added

- Wake or start fresh: each session card says whether it is worth waking (`ok to wake`, `quick only`, `start fresh`), from
  its context size and whether its prompt cache has expired, with the reason and estimated cost on hover.
  `npm run roster -- get` and `mine` print the same verdict (`wake` in `--json`), and the manager skill checks it before
  messaging an idle session. Advice only: nothing is parked, started or blocked.
- Roles: sessions with no hook signal show their context gauge too.
- Doctor: checks the linked git worktrees of the repos your sessions worked in and prints `git worktree remove`
  for the finished ones. It counts the others; `--verbose` says why each is kept. It removes nothing.
- Themes: Synthwave, Blueprint and Assistant core, beside the default look. `Shift+T` cycles them, or pick one in
  the command palette.
- Schedule: one-shot Claude Code timers are listed until they fire: `ScheduleWakeup`, and a background Bash command that
  is only a `sleep` (`sleep 1620; echo`).
- Documentation: architecture, command line, configuration and troubleshooting guides, an index, a screenshot, this
  changelog and a code of conduct.

### Changed

- Every command-line tool answers `--help` and accepts `--flag=value`. A flag left without its value is refused
  instead of taking the next flag as the value.
- `scm` refuses unknown flags and extra arguments; `setup` refuses `--claude-only` with `--antigravity-only`.
- `event --auto on|off` exits 2 if it cannot save.
- A session folder that cannot be read is now an error, not "no sessions". While a scan fails the dashboard shows the
  reason, `/api/queue` and `/api/tree` carry it as `scanError`, and the server logs it once.
- The dashboard, server and `doctor` code is split into smaller modules.

### Fixed

- **Handoff:** `H` carries the session's saved report again, with its open items and what was only checked in code. The
  report was left out, so a session with no park note handed over only its id. Cues using `{handoff}` get
  its summary too.
- **Roles:** a session opened with the handoff (`H`) gets the role in its prompt again. The desktop app now puts a note
  before the text of a prompt opened from a link, which hid the tag and left the session unclassified.
- **Schedules:** in-session schedules whose prompts start the same way are all kept (numbered `name (2)`), instead of
  each one replacing the one before.
- **Schedules:** a one-shot timer is listed until the second it fires, not the start of that minute, and is no longer
  hidden by a server that was started in another time zone.
- **Schedules:** a one-shot `CronCreate` (`recurring: false`) goes away once it fires, instead of showing a run next year.
- **Server:** refuses to be framed; answers 413 to an oversized request; says plainly that the port is in use; never
  runs two scans at once; does not mistake a reused process id for a live holder; answers 400 to a POST body that is not a
  JSON object, or that acts on a session without a string `sessionId`.
- **Dashboard:** keys in Schedule and Costs no longer act on the hidden Queue selection; a live update no longer
  ends a rename; a failed request no longer stops Costs polling or reports a successful Undo; clearing a role in Costs
  says the session is unclassified; the second key of `c` no longer classifies a session the selection moved to.
- **Costs:** Gemini 4 Carbon, Argon and Hydrogen (and the Orchestrator ids priced like them), Gemini 3.1 Pro, 3.1
  Flash-Lite and 3 Flash use Google's current rates. Usage from before a price change keeps the earlier price: Claude
  Sonnet 5.5 cache reads before 2026-10-07, Carbon and Argon before 2026-12-01.
- **Notifications:** cleared alerts stay cleared while their condition holds.
- **PR and CI status:** merged pull requests are no longer polled, a failed request keeps the last answer, and a
  token with an expiry date is no longer taken for a failed sign-in.
- **Hooks:** the blocked state clears when the approved call completes; merge requests are logged; hand-set settings
  survive state writes; role tags, run records and claim files are written whole; listing pull requests with `gh api`
  is not reported as opening one.
- **Claims:** `cd B && git …` with a literal, existing `B`, and `git -C B`, claim `B` instead of the current checkout.
  Any other shape of `cd`, and `--git-dir`, `--work-tree` or a `GIT_*=` prefix, keeps the current checkout guarded and
  also guards the directories the command names, so it can ask when it did not need to. Only `git` written out in the command is seen, not git run by a script or `bash -c`.
- **Antigravity:** sessions have their working directory, stay working until fully idle, and report long and
  encoded workspace paths.
- **Doctor:** will not prune parked or done entries when it cannot read the session records.
- **Links:** a file URL holding a bare `%` opens.

## Before this changelog

Version 0.1.0 as recorded in `package.json`: the attention queue and role tree, the Claude Code and Antigravity
hooks and role skills, checkout claims, resource locks, parking, reports, links, events, schedules, costs, Project
Cues, notifications, plugin install mode and `doctor`.
