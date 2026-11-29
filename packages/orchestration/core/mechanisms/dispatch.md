# Dispatch to another harness

Workers run in the route's `<harness>` through the agent-dispatch MCP tools (`dispatch`, `wait`, `list`, `cancel`). If the tools are missing, or the harness's dispatch value in [roles.md](../roles.md#harnesses) is `none`, report a blocker.

## Harness and access

Read the harness's file ([roles.md](../roles.md#harnesses)): Defaults and Subagents, skipping Native spawning. Set `harness` to its dispatch value and pass its defaults as `model` and `effort`. Enforce each [assignment](../roles.md#assignments)'s access through the sandbox:

- `sandbox: workspace-write` for every worker.
- Implementer: `cwd` is its worktree and `writable_dirs` its attempt directory. Cheap checks on the combined result: `cwd` is the verification worktree, with the same `writable_dirs`. Other explorers: `cwd` is the attempt directory, with no `writable_dirs`.
- Never `network: true`: no worker gets network, and none watches a PR.

Once per task, before the first dispatch, run the harness file's preflight, if it has one. If a tool is missing, report a blocker: the user should put it on PATH in a login startup file (for example `eval "$(mise activate zsh --shims)"` in `.zprofile`). If the user wants to proceed anyway, record the workaround that makes the preflight pass (such as a PATH export) in `task.md` Decisions, and start every brief's Commands with it.

No worker gets `cwd` in the integration checkout. If the harness file records no verified sandbox behavior, or the `harness` field does not accept its dispatch value, report a blocker. Pass the dispatch prompt (see the Brief section of [workflow.md](../workflow.md)) as `prompt`, and the attempt ID as `label`.

## Dispatch and wait

- Dispatch independent jobs in one turn and `wait` on all their IDs; use `mode: any` only when an early result changes your next step.
- Never poll with short timeouts or sleep. Use `cancel` for jobs no longer needed.

## Before review

Check `state`, `failure_reason` and `observed` (a model, effort or sandbox that differs from the request: a deviation). If `final_message_truncated` is set, read `<dir>/final-message.md`.

| Job state | Action |
| --- | --- |
| `completed` | Review the report; its `Status:` is separate from the job state. |
| `failed` | Read `failure_reason`, and `<dir>/stderr.log` if it is unclear. Fix the brief or setup in attempt `n + 1`, or stop on a real blocker. |
| `timed_out` | Read any partial report. Retry as attempt `n + 1` with a narrower scope or a longer `timeout_s`. |
| `interrupted` | The supervisor died. Inspect an implementer's worktree before any new attempt. |

## Recovery and usage

After a restart, `list` recovers job IDs by label, and `wait` with `timeout_s: 0` returns a finished job's result and `dir`. A job still running is its item's current attempt: `wait` for it instead of dispatching another. Usage and timestamps are in `<dir>/meta.json`, which `scripts/usage.ts` totals (see the Final report section of [workflow.md](../workflow.md)); the worker's transcript is at its `sessionLog`.
