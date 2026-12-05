# Orchestration core

Shared files of the `orchestrate` skill, reached through its `references/core` link. Agents start from the skill's `SKILL.md`; this README is for maintainers.

- [workflow.md](workflow.md): the delegation workflow, the project settings and their setup, worktrees and integration.
- [worker-contract.md](worker-contract.md): the rules and report format subagents follow.
- [verification.md](verification.md): cheap checks locally, heavy checks in a PR's CI.
- [roles.md](roles.md): the two roles, their assignments, routing keys and access, and the harness index.
- `mechanisms/<mechanism>.md`: how to spawn, wait, enforce access and recover for one delegation mechanism: `subagent` (native) or `dispatch` (agent-dispatch MCP, with its fields).
- `harnesses/<harness>.md`: one harness's defaults, native spawning rules, background commands and usage logs, plus a Subagents section for facts that also apply to dispatch workers. Adding a harness means adding its file and its row in `roles.md`; a harness's dispatch value there (`none` if the agent-dispatch MCP cannot run it) is also what `settings.ts` validates against.
- `scripts/settings.ts`, `scripts/watch-pr.ts` and `scripts/usage.ts`: the settings resolver, the PR watcher and the usage totals for the final report; their tests are in `../test/`.

## Unverified harness facts

These come from tool descriptions or documentation and have not been observed in a live run. Each is marked `(unverified)` where it is stated; confirm it with a live run of `orchestrate`, then replace the mark with `(verified <date>, <harness version>)` or correct the fact, and remove it here.

| Harness | Fact | Where | Confirm with |
| --- | --- | --- | --- |
| Claude Code | The built-in `Explore` type cannot use the Write or Edit tools (stated by the Agent tool). | [Defaults](harnesses/claude-code.md#defaults) | `explore: subagent` run |
| Claude Code | Subagents write sibling worktrees in permission modes other than auto. | [Native spawning](harnesses/claude-code.md#native-spawning) | a `subagent` run in that mode |
| Codex | Sibling worktrees need the project's parent directory as a writable root. | [Native spawning](harnesses/codex.md#native-spawning) | a `subagent` run |
| Cursor | Whether subagents write sibling worktrees. | [Native spawning](harnesses/cursor.md#native-spawning) | a `subagent` run |
| Cursor | The model ID encodes the effort. | [Defaults](harnesses/cursor.md#defaults) | `explore: subagent` run |
| Cursor | Task `resume` continues a finished subagent with its prior context. | [Native spawning](harnesses/cursor.md#native-spawning) | a `subagent` run |
| Cursor | How background subagent completion is reported (subagents run in the foreground until established). | [Native spawning](harnesses/cursor.md#native-spawning) | a `subagent` run |
| Cursor | Whether transcripts record token usage. | [Usage and timing](harnesses/cursor.md#usage-and-timing) | a `subagent` run |

Facts labeled reported (from documentation, such as transcript retention) are also unconfirmed locally; `grep -rn "reported\|unverified" harnesses scripts` lists every one.
