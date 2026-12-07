# Skills

Authored agent skills for Claude Code, Codex and Cursor, and their tooling.

| Skill | Purpose |
| --- | --- |
| [`orchestrate`](packages/orchestration/orchestrate/SKILL.md) | Delegate implementation, research, exploration and checks to fresh subagents, natively in the current harness or in another one through the [agent-dispatch](https://github.com/victorlacorte/agent-dispatch-mcp) MCP server, as configured per project; then review their reports and changes. |
| [`babysit`](packages/babysit/babysit/SKILL.md) | Drive one GitHub pull request to merge-ready, without merging. |
| [`issue-flow`](packages/issue-flow/SKILL.md) | Plan work as GitHub issues with sub-issues and blocked-by links, then deliver each leaf as one reviewable pull request, stacked when dependent. |

All of them set `disable-model-invocation: true` (Claude Code, Cursor) and `policy.allow_implicit_invocation: false` (Codex), so they run only when invoked by name.

## Install

```sh
pnpm skills:install
```

This validates the skills (see [AGENTS.md](AGENTS.md#skill-directories)), then links each skill directory into `~/.agents/skills` (read by Codex and Cursor) and `~/.claude/skills` (read by Claude Code), as one directory link per skill: Cursor CLI's `/` menu skips a `SKILL.md` that is itself a symlink (reported, not verified here). Existing links with a skill's name are replaced, real directories are left alone and reported, and links into this checkout that no longer name the skill directory they point to are deleted. Run it again after adding or removing a skill.

## Orchestrate setup

`orchestrate` routes each project's exploration and implementation to the current harness or another one through agent-dispatch. A project without an entry in `~/.config/orchestrate/settings.json` is set up on first use. The settings are described in [workflow.md](packages/orchestration/core/workflow.md#settings), the requirements in [SKILL.md](packages/orchestration/orchestrate/SKILL.md).

## Babysit setup

`babysit` needs Node and an authenticated `gh`. It acts only on feedback from you, people with write access (or, on a fork PR, review authors who can push), and the review bots listed in `~/.config/babysit/settings.json`; a project without an entry is set up on first use (see [SKILL.md](packages/babysit/babysit/SKILL.md#feedback-inventory)). It replies on the pull request only to dismiss feedback or to leave an optional item as is, and records its other decisions in a local ledger under `~/.local/state/babysit` (or `$XDG_STATE_HOME/babysit`), one file per pull request. Deleting the ledger makes babysit triage that pull request's feedback again.

## Development

See [AGENTS.md](AGENTS.md) for commands and conventions.
