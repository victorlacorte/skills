#!/usr/bin/env node
// Finds or triggers a GitHub Actions run for a commit, waits for it, saves the
// failed jobs' logs, classifies each failed job as new or pre-existing, and
// writes a summary, so no agent has to watch CI. See verification.md.
//
//   node watch-ci.ts --repo <owner/repo> --branch <b> --commit <sha> \
//     --workflow <w> --target <t> --out <dir>
//
// Writes <dir>/ci.md, and <dir>/failed.log when the run failed. Exit codes:
// 0 passed, 1 failed, 2 not run or blocked (the reason is in ci.md).
//
// Notes:
// - Needs `gh` authenticated and network access. A command time limit that
//   kills it is no harm: rerun the identical command, which finds the existing
//   run by commit and triggers no other.
// - A run that did not start on push is triggered once with `gh workflow run`,
//   which needs a `workflow_dispatch` trigger.
// - A job that failed on an earlier attempt of the run and passed on the latest
//   is marked flaky. A failed job is pre-existing only when the same job failed
//   (failure, timed_out or startup_failure) in the target branch's latest
//   completed run.
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export interface GhResult {
  status: number;
  stdout: string;
  stderr: string;
}
export type Gh = (args: string[]) => Promise<GhResult>;
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
export interface Options {
  repo: string;
  branch: string;
  commit: string;
  workflow: string;
  target: string;
  out: string;
}
export interface Timing {
  appearPollMs: number;
  // Wait this long for a run started by the push before triggering one.
  appearGraceMs: number;
  appearTimeoutMs: number;
  runPollMs: number;
  runTimeoutMs: number;
  maxViewFailures: number;
}
export const defaultTiming: Timing = {
  appearPollMs: 15_000,
  appearGraceMs: 60_000,
  appearTimeoutMs: 5 * 60_000,
  runPollMs: 30_000,
  runTimeoutMs: 2 * 60 * 60_000,
  maxViewFailures: 3,
};
export interface Outcome {
  exitCode: 0 | 1 | 2;
  ci: string;
}

interface Job {
  name: string;
  conclusion: string;
  note: string;
}
interface Summary {
  result: "passed" | "failed" | "not run" | "blocked";
  reason?: string;
  url?: string;
  headSha?: string;
  attempt?: number;
  failedLog?: string;
  target?: string;
  jobs: Job[];
  notes: string[];
}

const passing = new Set(["success", "skipped", "neutral"]);
// The only conclusions of a target job that make the same job's failure on the
// branch pre-existing; cancelled, queued or running jobs prove nothing.
const brokenConclusions = new Set(["failure", "timed_out", "startup_failure"]);

function parse(result: GhResult): unknown {
  if (result.status !== 0) return undefined;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
}

function why(result: GhResult): string {
  const text = (result.stderr.trim() || result.stdout.trim()).split("\n")[0] ?? "";
  return `exit ${result.status}${text === "" ? "" : `: ${text}`}`;
}

interface RunView {
  status?: string;
  conclusion?: string;
  url?: string;
  headSha?: string;
  attempt?: number;
  jobs?: Array<{ name: string; conclusion?: string; status?: string }>;
}

function jobsOf(view: RunView): Array<{ name: string; conclusion: string }> {
  return (view.jobs ?? []).map((job) => ({
    name: job.name,
    conclusion: job.conclusion || job.status || "unknown",
  }));
}

const minutes = (ms: number) => `${Math.round(ms / 60_000)} minutes`;

function render(options: Options, summary: Summary): string {
  const lines = ["# CI", "", `- Result: ${summary.result}`];
  if (summary.reason) lines.push(`- Reason: ${summary.reason}`);
  if (summary.url) lines.push(`- Run: ${summary.url}`);
  lines.push(`- Head commit: ${summary.headSha ?? options.commit}`);
  lines.push(`- Workflow: ${options.workflow}`, `- Branch: ${options.branch}`);
  lines.push(`- Target branch: ${options.target}${summary.target ? ` (${summary.target})` : ""}`);
  if (summary.attempt !== undefined) lines.push(`- Run attempt: ${summary.attempt}`);
  if (summary.failedLog) lines.push(`- Failed logs: ${summary.failedLog}`);
  if (summary.jobs.length > 0) {
    lines.push("", "## Jobs", "", "| Job | Result | Note |", "| --- | --- | --- |");
    for (const job of summary.jobs) {
      lines.push(`| ${job.name.replaceAll("|", "\\|")} | ${job.conclusion} | ${job.note} |`);
    }
  }
  if (summary.notes.length > 0)
    lines.push("", "## Notes", "", ...summary.notes.map((n) => `- ${n}`));
  return `${lines.join("\n")}\n`;
}

export async function watchCi(
  options: Options,
  deps: { gh: Gh; clock: Clock },
  timing: Timing = defaultTiming,
): Promise<Outcome> {
  const { gh, clock } = deps;
  const { repo } = options;
  const out = resolve(options.out);
  mkdirSync(out, { recursive: true });

  const finish = (
    exitCode: 0 | 1 | 2,
    summary: Omit<Summary, "jobs" | "notes"> & Partial<Summary>,
  ) => {
    const ci = render(options, { jobs: [], notes: [], ...summary });
    writeFileSync(join(out, "ci.md"), ci);
    return { exitCode, ci };
  };

  const auth = await gh(["auth", "status"]);
  if (auth.status !== 0) {
    return finish(2, { result: "blocked", reason: `gh auth status failed (${why(auth)})` });
  }

  // Find the run, triggering one if the push started none.
  const listArgs = [
    "run",
    "list",
    "-R",
    repo,
    "--commit",
    options.commit,
    "--workflow",
    options.workflow,
    "--json",
    "databaseId,status,createdAt,url",
  ];
  const started = clock.now();
  let triggered = false;
  let runId: number;
  let runUrl: string | undefined;
  for (;;) {
    const listed = await gh(listArgs);
    const runs = parse(listed) as
      | Array<{ databaseId: number; createdAt?: string; url?: string }>
      | undefined;
    if (runs === undefined) {
      return finish(2, { result: "blocked", reason: `gh run list failed (${why(listed)})` });
    }
    const newest = runs.toSorted((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0];
    if (newest) {
      runId = newest.databaseId;
      runUrl = newest.url;
      break;
    }
    const elapsed = clock.now() - started;
    if (elapsed >= timing.appearTimeoutMs) {
      return finish(2, {
        result: "not run",
        reason: `no run of ${options.workflow} for the commit within ${minutes(timing.appearTimeoutMs)}${triggered ? " (triggered once)" : ""}`,
      });
    }
    if (!triggered && elapsed >= timing.appearGraceMs) {
      triggered = true;
      const trigger = await gh([
        "workflow",
        "run",
        options.workflow,
        "-R",
        repo,
        "--ref",
        options.branch,
      ]);
      if (trigger.status !== 0) {
        return finish(2, {
          result: "not run",
          reason: `the push started no run and gh workflow run failed (${why(trigger)})`,
        });
      }
    }
    await clock.sleep(timing.appearPollMs);
  }

  // Wait for the run to complete.
  const viewArgs = [
    "run",
    "view",
    String(runId),
    "-R",
    repo,
    "--json",
    "status,conclusion,jobs,url,headSha,attempt",
  ];
  const waiting = clock.now();
  let failures = 0;
  let view: RunView;
  for (;;) {
    const viewed = await gh(viewArgs);
    const parsed = parse(viewed) as RunView | undefined;
    if (parsed === undefined) {
      failures += 1;
      if (failures >= timing.maxViewFailures) {
        return finish(2, {
          result: "blocked",
          reason: `gh run view failed ${failures} times (${why(viewed)})`,
          ...(runUrl ? { url: runUrl } : {}),
        });
      }
    } else {
      failures = 0;
      view = parsed;
      if (view.status === "completed") break;
    }
    if (clock.now() - waiting >= timing.runTimeoutMs) {
      return finish(2, {
        result: "blocked",
        reason: `the run did not complete within ${minutes(timing.runTimeoutMs)}`,
        ...(runUrl ? { url: runUrl } : {}),
      });
    }
    await clock.sleep(timing.runPollMs);
  }

  const summary: Summary = {
    result: view.conclusion === "success" ? "passed" : "failed",
    ...((view.url ?? runUrl) ? { url: (view.url ?? runUrl) as string } : {}),
    headSha: view.headSha ?? options.commit,
    attempt: view.attempt ?? 1,
    jobs: jobsOf(view).map((job) => ({ ...job, note: "" })),
    notes: [],
  };
  if (view.conclusion !== "success") {
    summary.reason = `run conclusion: ${view.conclusion ?? "unknown"}`;
    if (summary.jobs.length === 0) {
      summary.notes.push(
        "the run has no jobs (for example a startup failure): no job result or classification, see the run URL",
      );
    }
  }

  // A pass on a rerun hides a failure on an earlier attempt: flaky.
  const earlier = new Set<string>();
  for (let attempt = 1; attempt < (view.attempt ?? 1); attempt += 1) {
    const jobs = await gh([
      "api",
      `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`,
    ]);
    const parsed = parse(jobs) as
      | { jobs?: Array<{ name: string; conclusion?: string }> }
      | undefined;
    if (parsed === undefined) {
      summary.notes.push(`attempt ${attempt}: flaky jobs not checked (${why(jobs)})`);
      continue;
    }
    for (const job of parsed.jobs ?? []) {
      if (job.conclusion && !passing.has(job.conclusion)) earlier.add(job.name);
    }
  }
  for (const job of summary.jobs) {
    if (passing.has(job.conclusion) && earlier.has(job.name)) {
      job.note = "flaky: failed on an earlier attempt, passed on rerun";
    }
  }

  if (summary.result === "passed") return finish(0, summary);

  // Failed: save the logs, then compare with the target branch's latest run.
  const logs = await gh(["run", "view", String(runId), "-R", repo, "--log-failed"]);
  const logPath = join(out, "failed.log");
  writeFileSync(
    logPath,
    logs.status === 0 ? logs.stdout : `gh run view --log-failed failed (${why(logs)})\n`,
  );
  summary.failedLog = logPath;
  if (logs.status !== 0) {
    summary.notes.push(`failed logs not fetched (${why(logs)}); see the run URL`);
  }

  const baseline = new Set<string>();
  const latest = await gh([
    "run",
    "list",
    "-R",
    repo,
    "--branch",
    options.target,
    "--workflow",
    options.workflow,
    "--limit",
    "1",
    "--json",
    "databaseId,headSha,status,conclusion,url",
  ]);
  const runs = parse(latest) as
    | Array<{
        databaseId: number;
        headSha?: string;
        status?: string;
        conclusion?: string;
        url?: string;
      }>
    | undefined;
  const targetRun = runs?.[0];
  let comparable = false;
  let missing = runs ? "no run" : `gh run list failed: ${why(latest)}`;
  if (targetRun && targetRun.status !== "completed") {
    missing = "its latest run is not completed";
    summary.target = `latest run ${targetRun.url ?? targetRun.databaseId}, ${targetRun.status || "not finished"}`;
  } else if (targetRun) {
    missing = "its jobs could not be read";
    const targetView = parse(
      await gh(["run", "view", String(targetRun.databaseId), "-R", repo, "--json", "jobs"]),
    ) as RunView | undefined;
    summary.target = `latest run ${targetRun.url ?? targetRun.databaseId}, ${targetRun.conclusion || "no conclusion"}`;
    if (targetView) {
      comparable = true;
      for (const job of jobsOf(targetView))
        if (brokenConclusions.has(job.conclusion)) baseline.add(job.name);
    }
  }
  if (!comparable) {
    summary.notes.push(
      `no baseline on ${options.target} (${missing}): every failed job is reported as new`,
    );
  }
  for (const job of summary.jobs) {
    if (passing.has(job.conclusion)) continue;
    job.note = baseline.has(job.name) ? "pre-existing" : "new";
  }
  return finish(1, summary);
}

function realGh(args: string[]): Promise<GhResult> {
  return new Promise((done) => {
    const child = spawn("gh", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => done({ status: 127, stdout, stderr: error.message }));
    child.on("close", (code) => done({ status: code ?? 1, stdout, stderr }));
  });
}

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

// The skill is reached through symlinks, so compare real paths.
function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  let options: Options;
  try {
    const { values } = parseArgs({
      options: {
        repo: { type: "string" },
        branch: { type: "string" },
        commit: { type: "string" },
        workflow: { type: "string" },
        target: { type: "string" },
        out: { type: "string" },
      },
      strict: true,
    });
    const missing = ["repo", "branch", "commit", "workflow", "target", "out"].filter(
      (name) => !values[name as keyof typeof values],
    );
    if (missing.length > 0) throw new Error(`missing --${missing.join(", --")}`);
    options = values as Options;
  } catch (error) {
    console.error(`watch-ci: ${(error as Error).message}`);
    console.error(
      "usage: watch-ci.ts --repo <owner/repo> --branch <b> --commit <sha> --workflow <w> --target <t> --out <dir>",
    );
    process.exit(2);
  }
  const { exitCode } = await watchCi(options, { gh: realGh, clock: realClock });
  console.log(`ci: exit ${exitCode}, summary in ${join(resolve(options.out), "ci.md")}`);
  process.exit(exitCode);
}
