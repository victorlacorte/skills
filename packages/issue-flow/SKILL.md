---
name: issue-flow
description: Plan work as GitHub issues (one issue, or a parent with leaf sub-issues linked by blocked-by), pick up ready leaves, and deliver each leaf as one reviewable pull request, stacking dependent leaves with gh-stack.
disable-model-invocation: true
---

# Issue flow

GitHub issues are the plan and the board. Use the repository the user names, otherwise the current one, and the base branch the user names, otherwise the default branch. Follow the user's cadence: plan only, deliver named issues, or both; ask only when it implies a review gate between leaves without defining one. Never merge. This skill does not rescue an existing oversized branch or pull request.

## Shape

- **Leaf**: one outcome, one pull request, completable in one agent session. Small work is one standalone leaf. A foundation leaf with no user-facing behavior needs checks showing it is ready for its dependents.
- **Parent**: a feature that needs several leaves. It holds the spec; its leaves are native sub-issues.
- **Big work**: when a parent would pass about eight leaves, or splits into outcomes that ship separately, make a top parent whose sub-issues are feature parents. Go no deeper.

When a leaf proves too big or its diff covers several concerns, keep one concern in its pull request, narrow the leaf's body to it, and file the rest as new leaves. If no single concern remains, make the leaf a parent of the new leaves; in big work, add them to its feature parent instead. Treat diff size as a warning, not a limit.

## Plan

1. Inspect the request, repository conventions and open issues. Reuse or extend an existing issue rather than duplicating it.
2. Map every leaf before creating anything: its outcome, acceptance criteria, checks and blockers. Keep leaves within the request: no unrelated cleanup or speculative abstractions.
3. Add a blocked-by link whenever a leaf needs another leaf's code or decision, including leaves that will start early as stack layers. Ordering preference is not a dependency: unblocked leaves are worked in parallel.
4. Write bodies to files outside the worktree. Create the parent (for big work, the top parent, then each feature parent with `--parent <top>`), then leaves in dependency order, so blockers exist first. Titles state the outcome in the imperative.

   ```sh
   gh issue create --title "..." --body-file <tmp>/parent.md
   gh issue create --title "..." --body-file <tmp>/leaf.md --parent <parent> --blocked-by <n>,<m>
   ```

5. Verify with `gh issue view <n> --json parent,blockedBy,subIssues`, then report the map: each issue with its blockers.

The native links are the only record of hierarchy and blocking. Do not repeat them in bodies.

Parent body:

```markdown
## Outcome

## Why

## Scope

In: ... Out: ...

## Decisions

<!-- One line each: a choice later leaves must follow, and its source. -->

## Done when

<!-- Observable conditions for closing the parent. -->
```

Leaf body:

```markdown
## Outcome

## Acceptance criteria

- [ ] ...

## Checks

<!-- Commands that demonstrate the outcome. -->
```

## Pick up

The session that received the request is the coordinator. Claims are not atomic and agents usually share one account, so only the coordinator claims leaves and closes parents; workers it hands an issue number to do neither.

Work from a scope the user gave: named issues, or a feature parent. Scope a query with `parent-issue:<owner>/<repo>#<n>`, which sees direct children only, so for big work query each feature parent. Before claiming from an unscoped query, show the candidates to the user.

```sh
gh issue list --limit 100 --search "is:open -is:blocked -has:sub-issue no:assignee"  # ready
gh issue list --limit 100 --search "is:open is:blocked -has:sub-issue no:assignee"   # stack candidates
```

Before starting a leaf, check each blocker with `gh issue view <m> --json state,stateReason,closedByPullRequestsReferences`. A blocker is done only when closed as `COMPLETED`. Closing as not planned or duplicate also clears search's blocked state, so a leaf with such a blocker needs re-planning: remove or replace the link, or ask the user.

A blocked leaf starts early as the next stack layer only when exactly one blocker is not done, that blocker has an open pull request (from `closedByPullRequestsReferences`, then `gh pr view <p> --json state,headRefName`), and no open pull request is based on its head branch (`gh pr list --base <branch>`). Otherwise it waits.

Claim with `gh issue edit <n> --add-assignee @me`; release a leaf you will not finish with `--remove-assignee @me`.

## Deliver

Preserve unrelated worktree changes: use isolated worktrees or stage only the leaf's files.

- Leaf with every blocker done: fetch the base, branch `<issue>-<slug>` from it, pull request into it.
- Leaf starting early: the next `gh stack` layer on its blocker's branch (a branch not yet in a stack becomes its bottom), one leaf per layer. Never hand-build parent-branch chains or combine leaves on a shared branch.

Before stacking, confirm the `gh-stack` extension is installed and its `gh-stack` skill is readable, then follow that skill for repository support and all stack mechanics, publishing non-interactively when the cadence calls for it and then setting each body with `gh pr edit <p> --body-file <tmp>/pr.md`. If either is missing or the repository rejects stacks (including exit code 9), report the blocker, release the claims of leaves that cannot start, and stop stack work; do not install anything. Unstacked leaves still proceed.

Per leaf:

1. Implement only the outcome and run its checks.
2. Diff against the leaf's base (the blocker's branch for a stack layer) and remove scope drift (see Shape for a leaf that proves too big).
3. File work you discover outside the leaf as a new issue: a sub-issue of the feature parent when it belongs to that feature, otherwise standalone. Mention it in the pull request. Never fold it in. If this leaf cannot be done without it, link it as this leaf's blocker, release the claim, and stop without opening a pull request.
4. Write the description after verification: `Closes #<n>` for its own leaf only, the behavior, the reason, the base and the checks. Open the pull request ready for review (`gh stack submit --open` for layers) unless the user asks for drafts.
5. On review feedback, change the affected leaf and rerun its checks. The reviewer decides approval.

Merging a pull request into the default branch, or a stack with `gh stack merge`, closes its leaves; after any other merge, such as a layer merged into its parent branch, the leaf stays open until its code reaches the default branch: leave it and report it. Parents never close themselves: find open ones with `gh issue list --search "is:open has:sub-issue"`, and when `subIssuesSummary` shows every direct sub-issue closed, check its Done when, then `gh issue close <n>` or file the missing leaf.
