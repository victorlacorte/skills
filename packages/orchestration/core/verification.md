# Verification

You never run checks or read raw check output. Workers run the cheap checks locally, a script watches a PR's heavy checks, and you read summaries.

## Cheap and heavy checks

- **Cheap:** scoped to what changed (lint, typecheck, tests or formatting of the touched files or packages). They run locally.
- **Heavy:** repository- or graph-wide (`nx affected`, `nx run-many`, full suites other than the fast unit suite below, full builds). They never run locally; only the PR's CI runs them.

Classify each check yourself from the project's instruction files plus this rule. The exception is a repository-wide unit suite that runs in about a minute without a build or browser (such as a unit-only Vitest suite). It counts as cheap: list it in the brief like any other cheap check. Commands a project never runs locally belong in those files, which workers also read.

## Plan

Before delegating implementation, map each criterion in `task.md` to its evidence: a cheap check (exact command and directory), a heavy check in the PR's CI (workflow and job), a behavioral scenario (target, initial state, steps, expected observations, evidence), or your review of one named artifact. Name gaps; never assume lint, types or an existing suite prove the behavior. For a criterion no check covers, ask the user whether to add a check or rely on review, and record the answer in `task.md`.

List the cheap checks in each implementer's brief. Their reports are evidence, spot-checked in review like any report. After more than one change was squashed into the verification worktree, a worker routed by `execute` runs the cheap checks there once, on the combined result.

CI runs only on a PR, and a PR exists only when the task's outcome is a PR; never open one just to run CI. A local-outcome task reports its heavy checks as not run, to run when the user opens a PR. For a PR-outcome task, choose the task's remote now (see Integration in [workflow.md](workflow.md#integration)) and run `gh repo view <owner/repo> --json isFork --jq .isFork`: forks are not supported, so `true` is a blocker.

## Watching a PR

Run it yourself, never through a worker, once the PR is open (see Integration in [workflow.md](workflow.md#integration)). Pick the next attempt ID for the work item. `--repo` is the `<owner/repo>` of the task's remote, from `git remote get-url <remote>`; `--out` is an absolute path to the attempt directory:

```sh
node <core>/scripts/watch-pr.ts --repo <owner/repo> --pr <number> --out <attempt-dir>
```

Run it as a background command where the harness file lists one, and continue when it exits. Otherwise run it in the foreground, and whenever the harness's command time limit kills it, rerun the identical command: it reads everything from the PR, so a rerun is harmless. If your session cannot reach GitHub, report a blocker asking the user to approve the command or to start the session with network.

The script waits up to five minutes for checks to appear, waits for them to finish (reading again after a pause, so checks that register late are not missed), saves the logs of failing Actions jobs to `failed.log`, and writes `ci.md` beside it. Exit codes: 0 passed, 1 failed, 2 no checks or blocked (the reason is in `ci.md`). Read only `ci.md`: the PR, its head commit and each check's result.

CI evidence covers only its head commit, so watch again after every push; the run on the final head is the final verification.

## Failures

A fix implementer's brief names the failing checks and links `failed.log`; you do not read it. If it reports `blocked` with an infrastructure failure (runner, network, outage), rerun the failed jobs once with `gh run rerun <run-id> -R <owner/repo> --failed` and watch again. Any other failure unrelated to the change goes to the user. Never drop required checks or redefine expected behavior to hide a failure.

## Acceptance

Review each criterion against `ci.md` or the report. A passing check supports only what it exercises, and a success status alone is not a meaningful observation. A failed, skipped, cancelled or unrun required check is a limitation or blocker, never a pass.
