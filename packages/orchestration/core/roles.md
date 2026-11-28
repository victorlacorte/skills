# Roles

Every subagent is an explorer or an implementer; the [worker contract](worker-contract.md) sets each role's rules. Where the harness cannot restrict access, only the brief and the contract do.

## Assignments

Each assignment has a routing key, the project setting that says where its subagents run (see Settings in [workflow.md](workflow.md#settings)).

| Role | Assignment | Routing key | Reads and runs commands in | Writes | Needs |
| --- | --- | --- | --- | --- | --- |
| Explorer | Answer questions about the repository or external sources | `explore` | the repository checkout | its attempt directory | shell, web access |
| Explorer | Run the cheap checks on the combined result | `execute` | the verification worktree | its attempt directory, and what the checks generate | shell |
| Implementer | Make a bounded change | `execute` | its own worktree | its worktree and its attempt directory | shell |

No subagent writes the integration checkout. Before dispatch, confirm the subagent can do what its row needs; report a missing capability as a blocker.

## Harnesses

Read only the files of the harnesses the routing uses (the current one for `subagent`, the named one for `dispatch:<harness>`), as the mechanism file says:

| File                                    | Native spawn tool | Dispatch `harness` |
| --------------------------------------- | ----------------- | ------------------ |
| [Claude Code](harnesses/claude-code.md) | Agent             | none               |
| [Codex](harnesses/codex.md)             | `spawn_agent`     | `codex`            |
| [Cursor](harnesses/cursor.md)           | Task              | none               |

With no file for a harness, ask the user for complete choices or report a blocker; never reuse another harness's defaults. Follow facts marked unverified, and report any run that contradicts one.
