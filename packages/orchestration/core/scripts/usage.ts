#!/usr/bin/env node
// Totals a task's delegation usage for the final report, so no agent adds up
// logs by hand. See the Final report section of workflow.md.
//
//   node usage.ts --task-dir <dir> [--transcript <file-or-dir>]... [--jobs-dir <dir>]
//
// Prints JSON: every agent-dispatch job whose cwd or writable dirs lie inside
// the task directory (its ID, label, state, requested and observed model,
// effort and sandbox, any deviation, and usage), their totals, and the totals
// of each Claude Code transcript given (a file, or a directory searched for
// .jsonl files, such as a session's subagents directory). Exit code 0, or 1
// on bad arguments.
//
// Notes:
// - The jobs directory defaults to agent-dispatch's: $XDG_STATE_HOME (when
//   absolute) or ~/.local/state, then agent-dispatch/jobs.
// - Token fields follow agent-dispatch's meta.json: input includes cached
//   input. A Claude Code transcript repeats an assistant message once per
//   content block with the same usage, so each message ID counts once.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

export interface Tokens {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}
export interface JobUsage {
  jobId: string;
  label: string;
  state: string;
  requested: Record<string, string | undefined>;
  observed: Record<string, string | undefined>;
  deviations: string[];
  usage: Tokens;
}
export interface TranscriptUsage {
  path: string;
  messages: number;
  models: string[];
  usage: Tokens;
}
export interface Report {
  jobs: JobUsage[];
  jobTotals: Tokens & { jobs: number };
  transcripts: TranscriptUsage[];
}

const tokenKeys = [
  "inputTokens",
  "cachedInputTokens",
  "cacheWriteInputTokens",
  "outputTokens",
  "reasoningOutputTokens",
] as const;
const compared = ["model", "effort", "sandbox"] as const;

const zero = (): Tokens => ({
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
});

function add(total: Tokens, part: Partial<Record<keyof Tokens, unknown>>): void {
  for (const key of tokenKeys) {
    const value = part[key];
    if (typeof value === "number") total[key] += value;
  }
}

export function defaultJobsDir(env: NodeJS.ProcessEnv = process.env): string {
  const state = env["XDG_STATE_HOME"];
  const base = state && isAbsolute(state) ? state : join(homedir(), ".local", "state");
  return join(base, "agent-dispatch", "jobs");
}

// Resolves symlinks in the nearest existing ancestor, so a removed worktree
// still matches its task directory when either path goes through a symlink
// (e.g. /var and /private/var on macOS).
function real(path: string): string {
  const full = resolve(path);
  if (existsSync(full)) return realpathSync(full);
  const parent = dirname(full);
  return parent === full ? full : join(real(parent), basename(full));
}

function inside(path: unknown, dir: string): boolean {
  if (typeof path !== "string") return false;
  const rel = relative(dir, real(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function jobUsage(taskDir: string, jobsDir: string): JobUsage[] {
  if (!existsSync(jobsDir)) return [];
  const dir = real(taskDir);
  const jobs: JobUsage[] = [];
  for (const name of readdirSync(jobsDir).sort()) {
    const meta = readJson(join(jobsDir, name, "meta.json")) as
      | {
          jobId?: string;
          state?: string;
          request?: Record<string, unknown>;
          observed?: Record<string, unknown>;
          usage?: Partial<Record<keyof Tokens, unknown>>;
        }
      | undefined;
    const request = meta?.request;
    if (!request) continue;
    const dirs = [request["cwd"], ...((request["writableDirs"] as unknown[]) ?? [])];
    if (!dirs.some((path) => inside(path, dir))) continue;
    const pick = (record: Record<string, unknown> | undefined) =>
      Object.fromEntries(
        compared.map((key) => [key, typeof record?.[key] === "string" ? record[key] : undefined]),
      ) as Record<string, string | undefined>;
    const requested = pick(request);
    const observed = pick(meta.observed);
    const usage = zero();
    add(usage, meta.usage ?? {});
    jobs.push({
      jobId: meta.jobId ?? name,
      label: typeof request["label"] === "string" ? request["label"] : "",
      state: meta.state ?? "unknown",
      requested,
      observed,
      // A field the harness did not report is unknown, not a deviation.
      deviations: compared.filter(
        (key) => observed[key] !== undefined && observed[key] !== requested[key],
      ),
      usage,
    });
  }
  return jobs;
}

function jsonlFiles(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .map((name) => join(path, name));
}

export function transcriptUsage(path: string): TranscriptUsage[] {
  return jsonlFiles(path).map((file) => {
    const messages = new Map<
      string,
      { model: string | undefined; usage: Record<string, unknown> }
    >();
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let entry: { type?: string; message?: Record<string, unknown> };
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const message = entry.message;
      if (entry.type !== "assistant" || !message || typeof message["id"] !== "string") continue;
      const usage = message["usage"];
      if (typeof usage !== "object" || usage === null) continue;
      messages.set(message["id"], {
        model: typeof message["model"] === "string" ? message["model"] : undefined,
        usage: usage as Record<string, unknown>,
      });
    }
    const total = zero();
    const models = new Set<string>();
    for (const { model, usage } of messages.values()) {
      if (model) models.add(model);
      const n = (key: string) => (typeof usage[key] === "number" ? (usage[key] as number) : 0);
      const details = usage["output_tokens_details"] as Record<string, unknown> | undefined;
      add(total, {
        inputTokens:
          n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens"),
        cachedInputTokens: n("cache_read_input_tokens"),
        cacheWriteInputTokens: n("cache_creation_input_tokens"),
        outputTokens: n("output_tokens"),
        reasoningOutputTokens:
          typeof details?.["thinking_tokens"] === "number" ? details["thinking_tokens"] : 0,
      });
    }
    return { path: file, messages: messages.size, models: [...models].sort(), usage: total };
  });
}

export function report(taskDir: string, transcripts: string[], jobsDir: string): Report {
  const jobs = jobUsage(taskDir, jobsDir);
  const jobTotals = { jobs: jobs.length, ...zero() };
  for (const job of jobs) add(jobTotals, job.usage);
  return { jobs, jobTotals, transcripts: transcripts.flatMap(transcriptUsage) };
}

if (import.meta.main) {
  let values: { "task-dir"?: string; transcript?: string[]; "jobs-dir"?: string };
  try {
    ({ values } = parseArgs({
      options: {
        "task-dir": { type: "string" },
        transcript: { type: "string", multiple: true },
        "jobs-dir": { type: "string" },
      },
    }));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
  const taskDir = values["task-dir"];
  if (!taskDir || !existsSync(taskDir)) {
    console.error(
      "usage: usage.ts --task-dir <existing dir> [--transcript <path>]... [--jobs-dir <dir>]",
    );
    process.exit(1);
  }
  const missing = (values.transcript ?? []).filter((path) => !existsSync(path));
  if (missing.length > 0) {
    for (const path of missing) console.error(`${path}: no such transcript`);
    process.exit(1);
  }
  const result = report(taskDir, values.transcript ?? [], values["jobs-dir"] ?? defaultJobsDir());
  console.log(JSON.stringify(result, null, 2));
}
