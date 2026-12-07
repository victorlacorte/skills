# GitHub commands

Placeholders: `<pr>` (omit it for the current branch's PR, for `gh pr` commands and the inventory), `<base>`, `<thread-id>` (a thread's `id` from the feedback inventory), and `<tmp>`, a directory outside the repository working tree such as `${TMPDIR:-/tmp}`, so reply bodies are never committed.

## PR state

```sh
gh pr view <pr> --json number,url,state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefName,headRefOid,baseRefName
```

`reviewDecision` is an empty string when there is no decision. The default branch: `gh repo view --json defaultBranchRef --jq .defaultBranchRef.name`.

## Checks

```sh
gh pr checks <pr> --json name,state,bucket,link,workflow
```

`bucket` is one of `pass`, `fail`, `pending`, `skipping`, `cancel`; judge the checks by it, since with `--json` the command exits 0 even when a check fails. Exit 1 with `no checks reported` on stderr and nothing on stdout means the head has no checks yet. To block until they finish:

```sh
gh pr checks <pr> --watch --interval 60
```

Its exit code does not tell a failed check from no checks: once it returns, read the checks again with `--json` and judge by `bucket`. If the harness times it out first, run it again.

## Failing logs and reruns

A check `link` looks like `https://github.com/<owner>/<repo>/actions/runs/<run-id>/job/<job-id>`. Non-Actions checks (external apps) have other links: open their details instead.

```sh
gh run view --job <job-id> --log-failed
gh run rerun <run-id> --job <job-id>
```

`--job` reruns that one job, and the jobs that depend on it. Do not use `gh run rerun <run-id> --failed`: it reruns every failed job of the run, including those already rerun on this head.

## Merge base

```sh
git fetch origin <base>
git merge origin/<base>
git merge --abort   # only per Merge conflicts in SKILL.md
```

## Replies and resolving

Never put reply text on a command line: write each body to a file under `<tmp>` first. Reply to a thread:

```sh
gh api graphql -F body=@<tmp>/reply.md -f threadId=<thread-id> -f query='mutation($threadId: ID!, $body: String!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $threadId, body: $body}) { comment { url } } }'
```

Resolve a thread:

```sh
gh api graphql -f threadId=<thread-id> -f query='mutation($threadId: ID!) { resolveReviewThread(input: {threadId: $threadId}) { thread { isResolved } } }'
```

Reply at the top level (to review bodies and top-level comments):

```sh
gh pr comment <pr> --body-file <tmp>/reply.md
```
