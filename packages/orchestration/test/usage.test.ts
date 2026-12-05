import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultJobsDir, report } from "../core/scripts/usage.ts";

const script = join(import.meta.dirname, "..", "core", "scripts", "usage.ts");

function sandbox(t: { after(fn: () => void): void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "usage-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const taskDir = join(root, "project", ".scratch", "20261128-task");
  const jobsDir = join(root, "jobs");
  mkdirSync(join(taskDir, "attempts", "a-1"), { recursive: true });
  mkdirSync(jobsDir);
  const job = (id: string, meta: Record<string, unknown>) => {
    mkdirSync(join(jobsDir, id));
    writeFileSync(join(jobsDir, id, "meta.json"), JSON.stringify({ jobId: id, ...meta }));
  };
  return { root, taskDir, jobsDir, job };
}

const request = (cwd: string, extra: Record<string, unknown> = {}) => ({
  harness: "codex",
  model: "m1",
  effort: "high",
  sandbox: "workspace-write",
  cwd,
  label: "a-1",
  ...extra,
});

const usage = (input: number, output: number) => ({
  source: "reported",
  inputTokens: input,
  cachedInputTokens: input - 1,
  cacheWriteInputTokens: 0,
  outputTokens: output,
  reasoningOutputTokens: 1,
});

test("selects the task's jobs by cwd or writable dir and totals them", (t) => {
  const { root, taskDir, jobsDir, job } = sandbox(t);
  job("j1", {
    state: "completed",
    request: request(join(root, "project.20261128-task.a-1"), {
      writableDirs: [join(taskDir, "attempts", "a-1")],
    }),
    observed: { model: "m1", effort: "high", sandbox: "workspace-write" },
    usage: usage(10, 2),
  });
  job("j2", {
    state: "failed",
    request: request(join(root, "elsewhere"), { writableDirs: [join(taskDir, "attempts", "a-1")] }),
    usage: usage(5, 1),
  });
  job("j3", {
    state: "completed",
    request: request(join(root, "other-task")),
    usage: usage(99, 9),
  });
  mkdirSync(join(jobsDir, "broken"));
  writeFileSync(join(jobsDir, "broken", "meta.json"), "{not json");

  const result = report(taskDir, [], jobsDir);
  assert.deepEqual(
    result.jobs.map((j) => [j.jobId, j.state]),
    [
      ["j1", "completed"],
      ["j2", "failed"],
    ],
  );
  assert.equal(result.jobTotals.jobs, 2);
  assert.equal(result.jobTotals.inputTokens, 15);
  assert.equal(result.jobTotals.cachedInputTokens, 13);
  assert.equal(result.jobTotals.outputTokens, 3);
  assert.equal(result.jobTotals.reasoningOutputTokens, 2);
});

test("matches a removed attempt directory reached through a symlinked prefix", (t) => {
  const { root, taskDir, jobsDir, job } = sandbox(t);
  const alias = join(root, "alias");
  symlinkSync(join(root, "project"), alias);
  job("j1", {
    state: "completed",
    request: request(join(root, "project.20261128-task.gone"), {
      writableDirs: [join(alias, ".scratch", "20261128-task", "attempts", "gone")],
    }),
    usage: usage(2, 1),
  });
  assert.equal(report(taskDir, [], jobsDir).jobs.length, 1);
});

test("reports observed fields that differ from the request, ignoring unreported ones", (t) => {
  const { taskDir, jobsDir, job } = sandbox(t);
  job("j1", {
    state: "completed",
    request: request(taskDir),
    observed: { model: "m2", effort: "high" },
    usage: usage(1, 1),
  });
  const [only] = report(taskDir, [], jobsDir).jobs;
  assert.deepEqual(only?.deviations, ["model"]);
  assert.equal(only?.observed["sandbox"], undefined);
});

test("counts each Claude Code message once and searches directories for transcripts", (t) => {
  const { root, taskDir, jobsDir } = sandbox(t);
  const sessions = join(root, "session", "subagents");
  mkdirSync(sessions, { recursive: true });
  const message = (id: string, model: string, usageFields: Record<string, unknown>) =>
    JSON.stringify({ type: "assistant", message: { id, model, usage: usageFields } });
  const first = {
    input_tokens: 2,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 10,
    output_tokens: 7,
    output_tokens_details: { thinking_tokens: 3 },
  };
  writeFileSync(
    join(root, "session.jsonl"),
    [
      message("m1", "opus", first),
      message("m1", "opus", first),
      JSON.stringify({ type: "user", message: { id: "u1", usage: { input_tokens: 999 } } }),
      "not json",
      message("m2", "opus", { input_tokens: 1, output_tokens: 1 }),
      "",
    ].join("\n"),
  );
  writeFileSync(join(sessions, "agent-1.jsonl"), message("s1", "haiku", { input_tokens: 4 }));
  writeFileSync(join(sessions, "agent-1.meta.json"), "{}");

  const result = report(taskDir, [join(root, "session.jsonl"), sessions], jobsDir);
  const [main, sub] = result.transcripts;
  assert.equal(main?.messages, 2);
  assert.deepEqual(main?.models, ["opus"]);
  assert.deepEqual(main?.usage, {
    inputTokens: 113,
    cachedInputTokens: 100,
    cacheWriteInputTokens: 10,
    outputTokens: 8,
    reasoningOutputTokens: 3,
  });
  assert.equal(sub?.messages, 1);
  assert.equal(sub?.usage.inputTokens, 4);
  assert.equal(result.transcripts.length, 2);
});

test("defaults to agent-dispatch's jobs directory, honoring only an absolute XDG_STATE_HOME", () => {
  assert.equal(defaultJobsDir({ XDG_STATE_HOME: "/state" }), "/state/agent-dispatch/jobs");
  assert.match(
    defaultJobsDir({ XDG_STATE_HOME: "relative" }),
    /\.local\/state\/agent-dispatch\/jobs$/,
  );
});

test("the command prints JSON and rejects missing arguments", (t) => {
  const { taskDir, jobsDir, job } = sandbox(t);
  job("j1", { state: "completed", request: request(taskDir), usage: usage(3, 1) });
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

  const okRun = run("--task-dir", taskDir, "--jobs-dir", jobsDir);
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.equal(JSON.parse(okRun.stdout).jobTotals.inputTokens, 3);

  assert.equal(run().status, 1);
  assert.equal(run("--task-dir", join(taskDir, "missing")).status, 1);
  assert.equal(run("--task-dir", taskDir, "--transcript", join(taskDir, "nope.jsonl")).status, 1);
  assert.equal(run("--bogus").status, 1);
});
