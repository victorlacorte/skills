# Verification

You never run checks or read raw check output. CI runs the checks and a script that you run watches the run; local checks follow the project's `localChecks` setting: you decide whether one runs, and a worker routed by `execute` runs it.

## Plan

Before delegating implementation or verification, map each criterion in `task.md` to its evidence: a CI job (workflow and job), a behavioral scenario (target, initial state, steps, expected observations, evidence), or your review of one named artifact. Name gaps; never assume lint, types or an existing suite prove the behavior. When no CI workflow runs for a pushed branch (on push or `workflow_dispatch`), or a criterion lacks CI coverage, the options are to add it to CI, run a local check (exact command and directory), or rely on your review. Local runs load the user's machine heavily. By `localChecks`:

- `auto`: choose a local check yourself when it beats CI, and record the decision in `task.md`. When a local check is not chosen, ask the user to choose between CI and review.
- `ask`: ask the user, and record the answer in `task.md`.
- `never`: offer only CI and review.

Implementer self-checks are not evidence (see the [worker contract](worker-contract.md)).

## Running CI

Verify the pushed verification branch (see Integration in [workflow.md](workflow.md)). Pick the next attempt ID for the work item and run it yourself, never through a worker. The arguments: `--repo` is the `<owner/repo>` of the task's remote, from `git remote get-url <remote>` (the repository the branch was pushed to, which on a fork differs from `gh repo view`); `--branch` is the verification branch and `--commit` its pushed head commit; `--workflow` is the workflow the verification plan in `task.md` names; `--target` is the target branch in `task.md` Status; `--out` is an absolute path to the attempt directory:

```sh
node <core>/scripts/watch-ci.ts --repo <owner/repo> --branch <b> --commit <sha> --workflow <w> --target <t> --out <attempt-dir>
```

Run it as a background command where the harness file lists one, and continue when it exits. Otherwise run it in the foreground, and whenever the harness's command time limit kills it, rerun the identical command: the script finds the existing run by commit and triggers no other. The same rerun recovers a watch lost to a restart. If your session cannot reach GitHub, report a blocker asking the user to approve the command or to start the session with network. The script checks `gh` authentication, finds the run or triggers it once, waits for it, saves `failed.log`, compares each failed job with the target branch's latest run, and writes `ci.md` beside it. Exit codes: 0 passed, 1 failed, 2 not run or blocked (the reason is in `ci.md`).

Read only `ci.md`: the run, head commit, each job's result, and each failed job as new or pre-existing. A job that passed only on rerun is flaky: a limitation for the user to decide. A fix implementer's brief links `failed.log`; you do not read it. CI evidence covers only its commit, so verify again after every change; when the task delivers a PR, its run on the final head commit is the final verification.

No CI run is made before the change. Fix every failure, except a pre-existing one outside the task's scope, which goes to the user. Never drop required checks or redefine expected behavior to hide a failure.

## Acceptance

Review each criterion against `ci.md` or the report. A passing job supports only what it exercises, and a success status alone is not a meaningful observation. A failed, skipped, cancelled or unrun required check is a limitation or blocker, never a pass.
