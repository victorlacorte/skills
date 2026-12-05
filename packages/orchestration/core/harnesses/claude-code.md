# Claude Code

## Defaults

| Role        | Type              | Model    | Effort   |
| ----------- | ----------------- | -------- | -------- |
| Explorer    | `general-purpose` | `haiku`  | `medium` |
| Implementer | `general-purpose` | `sonnet` | `high`   |

Use `general-purpose` for every role: subagents write reports, and the Agent tool lists `Explore` without Write or Edit (Claude Code 2.1.330, unverified in a run).

## Native spawning

- Pass the defaults as the Agent tool's `subagent_type`, `model` and `effort`; they are the explicit choice the `effort` field requires. Keep the saved effort even for harder work.
- Never use `subagent_type: "fork"` or SendMessage.
- Subagents share the session's working directory and permissions; the brief's absolute paths direct them.
- In auto mode, subagents read and write sibling worktrees outside the session's working directory (Read, Write, Edit, Bash) without prompts or `additionalDirectories` (verified 2026-12-05, Claude Code 2.1.336). Other permission modes may prompt (unverified).
- A subagent's Write tool rejects report-like file names (`report.md`, `findings.md`, `summary.md`: "Subagents should return findings as text") but accepts `result.md`, `checks.md` and `notes.md`, for any model; Bash writes are not checked (verified 2026-11-22, Claude Code 2.1.330). Keep attempt file names outside that pattern, and re-verify after upgrades.
- Waiting: subagents run in the background, and the harness notifies you when each finishes (verified 2026-11-22, Claude Code 2.1.330).
- Create worktrees with Git, not the Agent tool's `isolation: "worktree"`: the brief must name the worktree before dispatch.

## Background commands

The Bash tool's `run_in_background` runs a command detached, and the harness notifies you when it exits (verified 2026-11-27, Claude Code 2.1.332). Use it for the PR watch.

## Usage and timing

Each assistant message in a transcript records `timestamp`, `model` and `usage` (verified, Claude Code 2.1.330). A message spans several lines, one per content block, each with the same `message.id` and usage, so count each ID once, as `scripts/usage.ts` does (verified 2026-11-28). The parent transcript is `~/.claude/projects/<project-slug>/<session-id>.jsonl`; subagent transcripts are under `<session-id>/subagents/`. Transcripts are deleted after `cleanupPeriodDays` (30 by default, reported).
