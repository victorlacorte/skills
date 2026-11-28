#!/usr/bin/env node
// Waits for a pull request's checks to finish, saves the failed Actions jobs'
// logs and writes a summary, so no agent has to watch CI. See verification.md.
//
//   node watch-pr.ts --repo <owner/repo> --pr <number> --out <dir>
//
// Writes <dir>/ci.md, and <dir>/failed.log when a failing check is a GitHub
// Actions job. Exit codes: 0 passed, 1 failed, 2 no checks or blocked (the
// reason is in ci.md).
//
// Notes:
// - Needs `gh` authenticated and network access. Everything is read from the
//   PR, so a command time limit that kills the script is no harm: rerun the
//   identical command.
// - `gh pr checks --watch` waits for the checks to finish. Its own exit status
//   is ignored: the result comes from `gh pr checks --json`.
// - A failing check whose link is not an Actions job (an external app) has no
//   log here; ci.md notes it and its link.
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
  pr: string;
  out: string;
}
export interface Timing {
  appearPollMs: number;
  appearTimeoutMs: number;
  // After a watch ends, wait this long and read again: checks that register
  // late (such as Actions jobs behind a fast app check) must not be missed.
  settleMs: number;
  maxWatches: number;
}
export const defaultTiming: Timing = {
  appearPollMs: 15_000,
  appearTimeoutMs: 5 * 60_000,
  settleMs: 30_000,
  maxWatches: 10,
};
export interface Outcome {
  exitCode: 0 | 1 | 2;
  ci: string;
}

interface Check {
  name: string;
  state: string;
  bucket: string;
  link: string;
  workflow: string;
}
interface Summary {
  result: "passed" | "failed" | "no checks" | "blocked";
  reason?: string;
  headSha?: string;
  failedLog?: string;
  checks: Check[];
  notes: string[];
}

const checkFields = "name,state,bucket,link,workflow";
const failing = new Set(["fail", "cancel"]);
const settled = new Set(["pass", "fail", "skipping", "cancel"]);
// A job (or run) of GitHub Actions: https://<host>/<owner>/<repo>/actions/runs/<id>[/job/<id>]
const actionsRun = /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/actions\/runs\/(\d+)(?:\/|$)/;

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

const cell = (text: string) => text.replaceAll("|", "\\|");
const minutes = (ms: number) => `${Math.round(ms / 60_000)} minutes`;

function render(options: Options, summary: Summary): string {
  const lines = ["# CI", "", `- Result: ${summary.result}`];
  if (summary.reason) lines.push(`- Reason: ${summary.reason}`);
  lines.push(`- PR: ${options.repo}#${options.pr}`);
  if (summary.headSha) lines.push(`- Head commit: ${summary.headSha}`);
  if (summary.failedLog) lines.push(`- Failed logs: ${summary.failedLog}`);
  if (summary.checks.length > 0) {
    lines.push(
      "",
      "## Checks",
      "",
      "| Check | Workflow | Result | Link |",
      "| --- | --- | --- | --- |",
    );
    for (const check of summary.checks) {
      lines.push(
        `| ${cell(check.name)} | ${cell(check.workflow)} | ${check.bucket} | ${check.link} |`,
      );
    }
  }
  if (summary.notes.length > 0)
    lines.push("", "## Notes", "", ...summary.notes.map((n) => `- ${n}`));
  return `${lines.join("\n")}\n`;
}

export async function watchPr(
  options: Options,
  deps: { gh: Gh; clock: Clock },
  timing: Timing = defaultTiming,
): Promise<Outcome> {
  const { gh, clock } = deps;
  const { repo, pr } = options;
  const out = resolve(options.out);
  mkdirSync(out, { recursive: true });
  rmSync(join(out, "failed.log"), { force: true });

  const finish = (
    exitCode: 0 | 1 | 2,
    summary: Omit<Summary, "checks" | "notes"> & Partial<Summary>,
  ) => {
    const ci = render(options, { checks: [], notes: [], ...summary });
    writeFileSync(join(out, "ci.md"), ci);
    return { exitCode, ci };
  };

  const auth = await gh(["auth", "status"]);
  if (auth.status !== 0) {
    return finish(2, { result: "blocked", reason: `gh auth status failed (${why(auth)})` });
  }

  const checksArgs = ["pr", "checks", pr, "-R", repo];
  const readChecks = async (): Promise<Check[] | GhResult> => {
    const result = await gh([...checksArgs, "--json", checkFields]);
    const parsed = parse(result);
    return Array.isArray(parsed) ? (parsed as Check[]) : result;
  };

  // Wait for the checks to appear. gh exits 1 with "no checks reported" until
  // then, and that is the only failure that is waited out.
  const started = clock.now();
  for (;;) {
    const read = await readChecks();
    if (Array.isArray(read)) {
      if (read.length > 0) break;
    } else if (!/no checks reported/.test(`${read.stderr}${read.stdout}`)) {
      return finish(2, {
        result: "blocked",
        reason: `gh pr checks --json failed (${why(read)})`,
      });
    }
    if (clock.now() - started >= timing.appearTimeoutMs) {
      return finish(2, {
        result: "no checks",
        reason: `no checks ran within ${minutes(timing.appearTimeoutMs)}`,
        notes: [
          "the workflows may not run on this PR (for example a draft, a branch or path filter, or a trigger other than pull_request)",
        ],
      });
    }
    await clock.sleep(timing.appearPollMs);
  }

  // Wait for them to finish, then read again after a pause; watch again while
  // any check is pending. The watch's exit status is not the result.
  const notes: string[] = [];
  let checks: Array<Required<Check>> = [];
  for (let watches = 1; ; watches += 1) {
    await gh([...checksArgs, "--watch", "--interval", "30"]);
    await clock.sleep(timing.settleMs);
    const read = await readChecks();
    if (!Array.isArray(read)) {
      return finish(2, { result: "blocked", reason: `gh pr checks --json failed (${why(read)})` });
    }
    checks = read.map((check) => ({
      name: check.name,
      state: check.state,
      bucket: check.bucket,
      link: check.link ?? "",
      workflow: check.workflow ?? "",
    }));
    const pending = checks.filter((check) => !settled.has(check.bucket));
    if (pending.length === 0) break;
    if (watches >= timing.maxWatches) {
      return finish(2, {
        result: "blocked",
        reason: `${pending.length} check(s) still pending after ${watches} watches`,
        checks,
      });
    }
  }
  if (checks.length === 0) {
    return finish(2, { result: "no checks", reason: "the PR has no checks" });
  }

  let headSha: string | undefined;
  const head = await gh(["pr", "view", pr, "-R", repo, "--json", "headRefOid"]);
  const headParsed = parse(head) as { headRefOid?: string } | undefined;
  if (headParsed?.headRefOid) headSha = headParsed.headRefOid;
  else notes.push(`head commit not read (${why(head)})`);
  const base = { notes, ...(headSha ? { headSha } : {}) };

  const failed = checks.filter((check) => failing.has(check.bucket));
  if (failed.length === 0) return finish(0, { result: "passed", checks, ...base });

  // One fetch per Actions run; other failing checks have no log here.
  const logs: string[] = [];
  const runs = new Set<string>();
  for (const check of failed) {
    const id = actionsRun.exec(check.link)?.[1];
    if (id === undefined) {
      notes.push(`"${check.name}" failed with no Actions log (see ${check.link || "its details"})`);
      continue;
    }
    if (runs.has(id)) continue;
    runs.add(id);
    const log = await gh(["run", "view", id, "-R", repo, "--log-failed"]);
    if (log.status === 0) {
      logs.push(`## run ${id}\n${log.stdout}`);
    } else {
      logs.push(`## run ${id}\ngh run view --log-failed failed (${why(log)})\n`);
      notes.push(`failed logs of run ${id} not fetched (${why(log)}); see ${check.link}`);
    }
  }
  let failedLog: string | undefined;
  if (logs.length > 0) {
    failedLog = join(out, "failed.log");
    writeFileSync(failedLog, logs.join("\n"));
  }
  return finish(1, {
    result: "failed",
    reason: `${failed.length} failing check(s)`,
    checks,
    ...(failedLog ? { failedLog } : {}),
    ...base,
  });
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

if (import.meta.main) {
  let options: Options;
  try {
    const { values } = parseArgs({
      options: {
        repo: { type: "string" },
        pr: { type: "string" },
        out: { type: "string" },
      },
      strict: true,
    });
    const missing = ["repo", "pr", "out"].filter((name) => !values[name as keyof typeof values]);
    if (missing.length > 0) throw new Error(`missing --${missing.join(", --")}`);
    options = values as Options;
    if (!/^[^/\s]+\/[^/\s]+$/.test(options.repo)) {
      throw new Error(`--repo must be <owner/repo>, got ${JSON.stringify(options.repo)}`);
    }
    if (!/^[1-9][0-9]*$/.test(options.pr)) {
      throw new Error(`--pr must be a number, got ${JSON.stringify(options.pr)}`);
    }
  } catch (error) {
    console.error(`watch-pr: ${(error as Error).message}`);
    console.error("usage: watch-pr.ts --repo <owner/repo> --pr <number> --out <dir>");
    process.exit(2);
  }
  const { exitCode } = await watchPr(options, { gh: realGh, clock: realClock });
  console.log(`ci: exit ${exitCode}, summary in ${join(resolve(options.out), "ci.md")}`);
  process.exit(exitCode);
}
