# Delegation workflow

You are the orchestrator. Delegate bounded, checkable work to cheaper subagents so you spend fewer of your own tokens. You own scope, acceptance criteria, review, integration and the final report. Your output tokens cost most: keep briefs short and exact. Roles, access and harness files are in [roles.md](roles.md), verification in [verification.md](verification.md); a mechanism file supplies the spawning (see Workflow). `<core>` is the absolute path of the `references/core` directory you read this file from.

Subagents follow [worker-contract.md](worker-contract.md), which sets their report and final message; you need not read it.

## Settings

`node <core>/scripts/settings.ts`, run in the checkout, prints the project's entry as JSON from `$XDG_CONFIG_HOME/orchestrate/settings.json` (default `~/.config/orchestrate/settings.json`), outside repositories. The project is the checkout's main worktree, so every worktree of it shares one entry. Exit 0: valid. Exit 1: report the problems it prints and stop. Exit 3: no entry; run Setup. The entry is flat and every key is required:

```json
{
  "projects": {
    "~/coding/skills": {
      "explore": "subagent",
      "execute": "dispatch:codex",
      "localChecks": "auto",
      "verificationBranch": "{slug}",
      "verificationPush": "auto"
    }
  }
}
```

- `explore` routes questions about the repository or external sources; `execute` routes bounded changes and local checks. Each is `subagent` (the current harness's native subagents) or `dispatch:<harness>` (workers in another harness through agent-dispatch), where `<harness>` has a file in `harnesses/` and a dispatch value in [roles.md](roles.md#harnesses) other than `none`. Routing chooses where delegated work goes, never whether to delegate: never do routed work yourself.
- `localChecks`: `auto`, `ask` or `never`; see [verification.md](verification.md).
- `verificationBranch`: the verification branch template. `{slug}` is the task slug without its date. If the branch exists locally (`git branch --list <branch>`) or on the task's remote (`git ls-remote --heads <remote> <branch>`), append `-2`, `-3`, and so on.
- `verificationPush`: `auto` (push the verification branch for CI without asking) or `ask` (ask once per task; later pushes in that task need no new answer). Pushing publishes unaccepted work to the remote.

Precedence: the entry, then explicit user choices in the session, which stay ephemeral unless the user asks to save them. Edit the file only for Setup or such a request.

**Setup.** Ask in one round: `explore` and `execute` (`subagent` or `dispatch:<harness>`; recommend `subagent` for both), `localChecks` (`auto`, `ask` or `never`; recommend `ask`), `verificationBranch` (a string containing `{slug}`; propose one from the repository's instruction files or its recent remote branches), and `verificationPush` (`auto` or `ask`; recommend `ask`). Add the entry under `projects`, keyed by the `project` the script printed (a key is absolute or starts with `~`). If the file is missing, create it as `{ "projects": {} }`; if it has no `projects` object, add `"projects": {}` and keep the rest. Rerun the script to validate it, then continue.

## Defaults

Invoking the skill selects the saved defaults in the routed harness's file, by role, which count as the user's choice of agent type, model and effort for any instruction that requires confirming them before spawning. Explicit user choices and higher-priority instructions come first. If a choice is unavailable, report a blocker; never substitute a model or type. Report every subagent that ran a different model, effort or type than requested (a deviation).

## What to delegate

Delegate what would cost you more than a subagent run plus brief and review: searching or mapping many files, reading and comparing URLs, and bounded edits with criteria you can state in advance. Keep known-file lookups, small bookkeeping, ambiguous design and conversation-dependent work yourself. One bounded question per subagent, never one subagent per search or URL; batch related questions, keep parallel ones disjoint, and pass findings forward.

You may read instructions, repository state, and targeted files, reports and diffs. Never redo a subagent's exploration; follow its references and investigate only concrete uncertainties.

## Task directory

A task is a user-agreed outcome with acceptance criteria. Its directory, `<project-root>/.scratch/<YYYYMMDD>-<task-slug>/` (local date, kebab-case, numeric suffix if taken), names the task ID; it is always in the original project, never in a worktree. If `git check-ignore -q .scratch/` fails, append `.scratch/` to `$(git rev-parse --git-common-dir)/info/exclude`. Exclude `.scratch/` from code searches and change review.

```text
task.md                  outcome, criteria, decisions, work items, status
briefs/<attempt_id>.md   the brief you write
attempts/<attempt_id>/   result.md, checks.md and other evidence, written by the subagent
worktrees/<attempt_id>/  an implementer's detached worktree
worktrees/verify/        the verification worktree
```

`attempt_id` is `<work_item>-<n>`, such as `fix-types-2`: a work item is one bounded goal (a change, a verification run), and `n` is the next unused number in `briefs/`. Create the attempt directory before dispatch.

`task.md` holds, and only you write:

- **Outcome.**
- **Acceptance criteria**, each with its evidence, the user's verification answers and any changes to the plan (see [verification.md](verification.md)).
- **Decisions**: one line each for the choices later work must follow (interfaces, names, approaches and the rejected alternatives), with their source (the user, a report, your review).
- **Work items**: a table with columns `Work item | Goal | Depends on | Status | Latest attempt`, where status is `open`, `running`, `done` or `dropped` (with the reason). An `open` item whose dependencies are all `done` is ready. Update its row whenever you dispatch or review its attempt.
- **Status**, updated every session: done, next steps, anything waiting on the user, and the integration checkout, the target branch, the remote, every worktree created and the verification branch in use (the only branch the workflow creates).

Record nothing else; usage and timing come from the harness logs.

To continue a task, use the directory the user names or list `.scratch/`, then read `task.md` and the latest briefs and reports of items not `done`. For an item left `running`, review its report if one exists; otherwise follow the recovery in the mechanism file its latest brief's `Mechanism` names (for a CI watch, which has no brief, see [verification.md](verification.md#running-ci)). If neither yields a result, the attempt is lost: inspect an implementer's worktree, then brief attempt `n + 1` with its current state. A changed outcome is a new task. Never run two sessions on one task. When a task ends and the user asks for another, recommend a fresh conversation.

## Workflow

1. Define outcome, criteria, scope and the initial work items from the request and repository guidance, delegating discovery that resolves material ambiguities. Write `task.md`.
2. Plan verification, asking the user what [verification.md](verification.md) requires, before delegating implementation or verification.
3. Brief and dispatch fresh subagents for ready work items, independent attempts in parallel. An assignment's routing key ([roles.md](roles.md#assignments)) selects its route in the entry; read the mechanism file for that route, [subagent.md](mechanisms/subagent.md) or [dispatch.md](mechanisms/dispatch.md), and the routed harness's file.
4. Review each report.
5. Integrate and verify until CI passes.
6. Finish when every criterion is met, or report the blocker: update `task.md`, clean up, write the final report.

## Brief

Write `briefs/<attempt_id>.md`. The subagent sees nothing of this conversation and follows the repository's instruction files itself, so do not repeat them. Omit empty sections.

```markdown
# <attempt_id>: <one-line goal>

- Role: <explorer | implementer>
- Mechanism: <subagent | dispatch:<harness>>
- Contract: <absolute path of the references/core directory you read this file from>/worker-contract.md (read it first: it defines your rules and report)
- Working directory: <absolute cwd>
- Repository: <absolute path of the checkout to inspect; for implementers, their worktree>; implementers add: base <commit>
- Report: <absolute path of attempts/<attempt_id>/result.md>

## Goal

## Acceptance criteria

## Scope

Owned paths, and what is out of scope.

## Context

Established findings, constraints, prior attempts, and changes to preserve.

## Decisions

The lines from `task.md` that bear on this goal, copied verbatim.

## Commands

Exact commands and the directory to run each in.
```

The dispatch prompt is only:

```text
Attempt <attempt_id>. Read your brief and follow it exactly: <absolute brief path>
End with the final message your contract specifies.
```

## Worktrees

Create each implementer's worktree yourself before dispatch, in the task directory, so every harness's sandbox allows writing it. It is detached, so no branch is created; the base is the verification branch once it exists, otherwise the integration checkout's `HEAD`:

```sh
git -C <project-root> worktree add --detach <task-dir>/worktrees/<attempt_id> <base>
```

- Install dependencies yourself, once per worktree with output discarded (installing is setup, not a check), such as `pnpm install --offline --frozen-lockfile > /dev/null`.
- The user's uncommitted changes stay in the integration checkout; if the task depends on them, ask the user to commit them.
- Worktrees isolate files, not services, ports, databases or caches.
- One writer per worktree. A correction may reuse a worktree after the previous subagent stopped; its brief states the current state.

## Review

`complete` is not acceptance.

1. Read the report against the criteria and spot-check what the decision depends on, such as cited lines. Redo an attempt whose report is missing or unreadable. If the report cannot support the decision, open the summaries it cites (such as `checks.md`), never raw logs; if they do not settle it, ask a narrower question in a new attempt.
2. For implementers, run `git -C <worktree> status --short` and `git -C <worktree> diff --stat`, and open the diff only for unexpected files, large changes or criteria that depend on exact code. Nothing outside the owned scope may change.
3. Update `task.md`: the item's row, any decision the report makes that later work must follow, and each Discovered entry the outcome needs, as a new work item or folded into an existing one. Drop the other entries.

Each correction is attempt `n + 1` with a brief stating the current state and what to change. Reassess assumptions the report contradicts. Never repeat an attempt unchanged; stop and tell the user when attempts keep failing for the same reason.

## Integration

The integration checkout is the user's checkout where accepted changes land, only after verification passes. Integrate in the verification worktree, on the verification branch named from the project's template and recorded in `task.md` Status. Create it when the first change is accepted, once, from the integration checkout's `HEAD`. Before naming it, choose the task's remote once and record it in `task.md` Status: the push remote of the integration checkout's branch, `git -C <project-root> for-each-ref --format='%(push:remotename)' "$(git -C <project-root> symbolic-ref -q HEAD)"` (it follows `branch.<name>.pushRemote` and `remote.pushDefault`); if that prints nothing, the only remote `git remote` lists; otherwise ask the user.

```sh
git -C <project-root> worktree add -b <verification-branch> <task-dir>/worktrees/verify HEAD
```

1. Commit each accepted change in its detached worktree and squash it into the verification worktree:

   ```sh
   git -C <worktree> add -A && git -C <worktree> commit -q -m "<message>"
   git -C <verify-worktree> merge --squash "$(git -C <worktree> rev-parse HEAD)" && git -C <verify-worktree> commit -q -m "<message>"
   ```

   On conflicts, run `git -C <verify-worktree> reset --merge` and give the resolution to an implementer based on the verification branch.

2. Run the local checks the verification plan chose in the verification worktree (a worker routed by `execute` runs them), after squashing.
3. Push it, asking first if `verificationPush` is `ask`: `git -C <verify-worktree> push -q -u <remote> <verification-branch>`. Then verify the pushed commit through CI per [verification.md](verification.md). If the user declines the push, verification is the local checks `localChecks` allows plus your review; report every other planned check as not run.
4. A fixable failure goes to a fresh implementer on the verification branch; its brief names the failing jobs and links `failed.log`.
5. After a pass, `git -C <integration-checkout> merge --squash <verification-branch>` stages the result. Commit there, push the user's branches, or open a PR only on the user's instructions.
6. When the user accepts the outcome, remove exactly the worktrees (`git worktree remove`) and the verification branch (`git branch -D`, and its remote branch with `git push -q <remote> --delete <branch>`) that `task.md` Status lists, never matching by name.

## Final report

Report what changed, attempts per work item and their outcomes, the verification and who ran it, any deviation, and anything unverified or blocked. For each mechanism used, give its usage from the harness logs, and the dispatch job IDs for `dispatch`. Link the task directory, relevant reports and known PRs. If work remains, give the continuing prompt: `Use /orchestrate and continue .scratch/<task-id>`.
