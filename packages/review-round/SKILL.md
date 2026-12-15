---
name: review-round
description: Review a branch's commits with cheap read-only subagent reviewers, triage their reports, and decide whether another round is worth running. Use when reviewing local changes, or verifying fixes for pull request review comments, with subagents.
disable-model-invocation: true
---

# Review round

Terms follow [GLOSSARY.md](GLOSSARY.md). A review round reviews and triages; fixing findings is outside it. Before spawning reviewers, confirm their agent type and reasoning level with the user unless both are given.

## Cost rules

Rounds run one after another, and each waits on its slowest reviewer, so wall time is the main cost.

- **One reviewer per review unit.** A small diff is one review unit and one reviewer. Split only when the changed paths are unrelated and large enough that one reviewer would be slower than waiting for the slowest of several.
- **Run the narrowest check.** Run a single test file with the test runner directly (for example `npx jest -c <project>/jest.config.ts <file>`), not through a task runner whose file filter may be ignored. Confirm the filter worked: the run should report one suite, not the whole project. Briefs for reviewers and fixers both carry the exact command.
- **Bound the depth.** Reviewers trace dependency source only to confirm or rule out a specific finding, never as a general audit.

## Brief

Each reviewer's brief states:

1. The worktree, the diff command for its review unit, and that it is read-only: no edits, commits or posts.
2. The intent of the change, and decisions already made that it must not relitigate.
3. Known and accepted items not to report (findings dismissed in earlier rounds, tracked follow-ups).
4. The focused test command from the cost rules.
5. The report path, and its format: verified findings only, each with `file:line`, a concrete failure scenario, a suggested fix and a severity (must-fix or nit). An empty report says so plainly.

From the second round on, give the reviewer the code, not the previous round's conclusions, so its read is not anchored on them.

## Triage

Merge duplicates, check each finding against the code, and give it an outcome: Fix, Dismiss (with evidence) or Ask.

## Stopping

- Run another round only when the last triage has a must-fix finding with outcome Fix.
- When only nits remain, apply the worthwhile ones once and stop: they get no further review round.
- Report to the user what each round found and what was left as is, with the reason.
