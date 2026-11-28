import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  watchPr,
  type Clock,
  type Gh,
  type GhResult,
  type Options,
} from "../core/scripts/watch-pr.ts";

const ok = (stdout = ""): GhResult => ({ status: 0, stdout, stderr: "" });
const bad = (stderr: string, status = 1): GhResult => ({ status, stdout: "", stderr });
const json = (value: unknown): GhResult => ok(JSON.stringify(value));
const noChecks = bad("no checks reported on the 'feature' branch");

const job = (name: string, bucket: string, run = "100", id = name.length) => ({
  name,
  state: bucket.toUpperCase(),
  bucket,
  link: `https://github.com/o/r/actions/runs/${run}/job/${id}`,
  workflow: "CI",
});

// A scripted gh: each handler claims calls whose arguments start with its
// prefix, and returns the next of its results (the last repeats).
type Script = Array<[prefix: string[], ...results: GhResult[]]>;

const checks = (...rest: string[]) => ["pr", "checks", "7", "-R", "o/r", ...rest];
const read = checks("--json", "name,state,bucket,link,workflow");
const watch = checks("--watch", "--interval", "30");
const head = ["pr", "view", "7", "-R", "o/r", "--json", "headRefOid"];
const logs = (id: string) => ["run", "view", id, "-R", "o/r", "--log-failed"];
const auth: Script[number] = [["auth", "status"], ok()];
const sha: Script[number] = [head, json({ headRefOid: "abc123" })];

function fixture(t: { after(fn: () => void): void }, script: Script) {
  const out = mkdtempSync(join(tmpdir(), "watch-pr-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  let time = 0;
  const calls: string[][] = [];
  const times: number[] = [];
  const used = new Map<Script[number], number>();
  const gh: Gh = async (args) => {
    calls.push(args);
    times.push(time);
    const handler = script.find(([prefix]) => prefix.every((word, index) => args[index] === word));
    if (!handler) throw new Error(`unexpected gh call: ${args.join(" ")}`);
    const index = used.get(handler) ?? 0;
    used.set(handler, index + 1);
    const results = handler.slice(1) as GhResult[];
    return results[Math.min(index, results.length - 1)] as GhResult;
  };
  const clock: Clock = {
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
  };
  const options: Options = { repo: "o/r", pr: "7", out };
  const count = (...prefix: string[]) =>
    calls.filter((call) => prefix.every((word, index) => call[index] === word)).length;
  const ci = () => readFileSync(join(out, "ci.md"), "utf8");
  const failedLog = () => join(out, "failed.log");
  return { gh, clock, options, out, calls, count, ci, failedLog, elapsed: () => time };
}

test("gh not authenticated: exit 2, blocked, nothing else called", async (t) => {
  const f = fixture(t, [[["auth", "status"], bad("not logged in")]]);
  const { exitCode } = await watchPr(f.options, f);
  assert.equal(exitCode, 2);
  assert.match(f.ci(), /- Result: blocked/);
  assert.match(f.ci(), /gh auth status failed \(exit 1: not logged in\)/);
  assert.equal(f.calls.length, 1);
});

test("no checks within the wait: exit 2 after five minutes, with the note", async (t) => {
  const f = fixture(t, [auth, [read, noChecks]]);
  const { exitCode } = await watchPr(f.options, f);
  assert.equal(exitCode, 2);
  assert.equal(f.elapsed(), 5 * 60_000);
  assert.match(f.ci(), /- Result: no checks/);
  assert.match(f.ci(), /no checks ran within 5 minutes/);
  assert.match(f.ci(), /the workflows may not run on this PR/);
  assert.equal(f.count(...watch), 0);
});

test("checks that appear late are watched", async (t) => {
  const f = fixture(t, [
    auth,
    [read, noChecks, noChecks, json([job("build", "pending")]), json([job("build", "pass")])],
    [watch, ok()],
    sha,
  ]);
  const { exitCode } = await watchPr(f.options, f);
  assert.equal(exitCode, 0);
  // Two 15-second polls until checks appear, then the 30-second settle pause.
  assert.equal(f.elapsed(), 60_000);
  assert.match(f.ci(), /\| build \| CI \| pass \|/);
});

test("a check that registers after the first watch ends is watched too", async (t) => {
  // A fast app check appears and passes first; the Actions job registers later.
  const f = fixture(t, [
    auth,
    [
      read,
      json([job("cla", "pass")]),
      json([job("cla", "pass"), job("build", "pending")]),
      json([job("cla", "pass"), job("build", "fail")]),
    ],
    [watch, ok(), bad("checks failed")],
    sha,
    [logs("100"), ok("build log")],
  ]);
  const { exitCode } = await watchPr(f.options, f);
  assert.equal(exitCode, 1);
  assert.equal(f.count(...watch), 2);
  assert.match(f.ci(), /- Result: failed/);
  assert.match(f.ci(), /\| build \| CI \| fail \|/);
});

test("pass: exit 0, ci.md has the PR, head commit and a row per check, no failed.log", async (t) => {
  const f = fixture(t, [
    auth,
    [read, json([job("build", "pass"), job("e2e", "skipping")])],
    [watch, ok()],
    sha,
  ]);
  const { exitCode, ci } = await watchPr(f.options, f);
  assert.equal(exitCode, 0);
  assert.equal(ci, f.ci());
  assert.match(f.ci(), /- Result: passed/);
  assert.match(f.ci(), /- PR: o\/r#7/);
  assert.match(f.ci(), /- Head commit: abc123/);
  assert.match(
    f.ci(),
    /\| build \| CI \| pass \| https:\/\/github\.com\/o\/r\/actions\/runs\/100\/job\/5 \|/,
  );
  assert.match(f.ci(), /\| e2e \| CI \| skipping \|/);
  assert.equal(existsSync(f.failedLog()), false);
  assert.equal(f.count(...watch), 1);
});

test("fail with Actions logs: exit 1, one log fetch per run", async (t) => {
  const f = fixture(t, [
    auth,
    [
      read,
      json([
        job("lint", "fail", "100", 1),
        job("unit", "fail", "100", 2),
        job("e2e", "fail", "200", 3),
        job("build", "pass", "100", 4),
      ]),
    ],
    [watch, bad("", 1)],
    sha,
    [logs("100"), ok("lint\tstep\tboom\n")],
    [logs("200"), ok("e2e\tstep\tbang\n")],
  ]);
  const { exitCode } = await watchPr(f.options, f);
  assert.equal(exitCode, 1);
  assert.equal(f.count(...logs("100")), 1);
  assert.equal(f.count(...logs("200")), 1);
  const log = readFileSync(f.failedLog(), "utf8");
  assert.match(log, /## run 100\nlint\tstep\tboom/);
  assert.match(log, /## run 200\ne2e\tstep\tbang/);
  assert.match(f.ci(), /- Result: failed/);
  assert.match(f.ci(), /- Failed logs: .*failed\.log/);
  assert.match(f.ci(), /\| lint \| CI \| fail \|/);
  assert.match(f.ci(), /\| build \| CI \| pass \|/);
});

test("a failing check that is not an Actions job: exit 1, noted, no log", async (t) => {
  const external = {
    name: "deploy-preview",
    state: "FAILURE",
    bucket: "fail",
    link: "https://app.example.com/builds/9",
    workflow: "",
  };
  const f = fixture(t, [auth, [read, json([external, job("build", "pass")])], [watch, ok()], sha]);
  const { exitCode } = await watchPr(f.options, f);
  assert.equal(exitCode, 1);
  assert.equal(existsSync(f.failedLog()), false);
  assert.equal(f.count("run"), 0);
  assert.match(
    f.ci(),
    /"deploy-preview" failed with no Actions log \(see https:\/\/app\.example\.com\/builds\/9\)/,
  );
  assert.doesNotMatch(f.ci(), /Failed logs/);
});

test("a --log-failed failure: still exit 1, with a note and a marker in failed.log", async (t) => {
  const f = fixture(t, [
    auth,
    [read, json([job("lint", "fail", "100")])],
    [watch, ok()],
    sha,
    [logs("100"), bad("HTTP 410: logs expired")],
  ]);
  const { exitCode } = await watchPr(f.options, f);
  assert.equal(exitCode, 1);
  assert.match(f.ci(), /failed logs of run 100 not fetched \(exit 1: HTTP 410: logs expired\)/);
  assert.match(readFileSync(f.failedLog(), "utf8"), /log-failed failed/);
});

test("gh pr checks --json failing before the watch: exit 2, blocked", async (t) => {
  const f = fixture(t, [auth, [read, bad("HTTP 502: bad gateway")]]);
  const { exitCode } = await watchPr(f.options, f);
  assert.equal(exitCode, 2);
  assert.match(f.ci(), /- Result: blocked/);
  assert.match(f.ci(), /gh pr checks --json failed \(exit 1: HTTP 502: bad gateway\)/);
  assert.equal(f.count(...watch), 0);
});

test("gh pr checks --json failing after the watch: exit 2, blocked", async (t) => {
  const f = fixture(t, [
    auth,
    [read, json([job("build", "pending")]), bad("HTTP 502: bad gateway")],
    [watch, ok()],
    sha,
  ]);
  const { exitCode } = await watchPr(f.options, f);
  assert.equal(exitCode, 2);
  assert.match(f.ci(), /gh pr checks --json failed/);
});

test("checks still pending after every watch: exit 2, blocked after ten watches", async (t) => {
  const f = fixture(t, [
    auth,
    [read, json([job("build", "pending"), job("lint", "pass")])],
    [watch, bad("interrupted", 130)],
    sha,
  ]);
  const { exitCode } = await watchPr(f.options, f);
  assert.equal(exitCode, 2);
  assert.equal(f.count(...watch), 10);
  assert.match(f.ci(), /1 check\(s\) still pending after 10 watches/);
});

test("an unreadable head commit is noted, not fatal", async (t) => {
  const f = fixture(t, [
    auth,
    [read, json([job("build", "pass")])],
    [watch, ok()],
    [head, bad("boom")],
  ]);
  const { exitCode } = await watchPr(f.options, f);
  assert.equal(exitCode, 0);
  assert.match(f.ci(), /head commit not read \(exit 1: boom\)/);
  assert.doesNotMatch(f.ci(), /Head commit:/);
});

test("rerunning the identical command replaces the previous results", async (t) => {
  const failing = fixture(t, [
    auth,
    [read, json([job("lint", "fail", "100")])],
    [watch, ok()],
    sha,
    [logs("100"), ok("boom\n")],
  ]);
  assert.equal((await watchPr(failing.options, failing)).exitCode, 1);
  assert.equal(existsSync(failing.failedLog()), true);
  const passing = fixture(t, [
    auth,
    [read, json([job("lint", "pass", "101")])],
    [watch, ok()],
    sha,
  ]);
  const options = { ...passing.options, out: failing.out };
  assert.equal((await watchPr(options, passing)).exitCode, 0);
  assert.equal(existsSync(failing.failedLog()), false);
  assert.match(readFileSync(join(failing.out, "ci.md"), "utf8"), /- Result: passed/);
});

const script = join(import.meta.dirname, "..", "core", "scripts", "watch-pr.ts");
const usage = /usage: watch-pr\.ts --repo <owner\/repo> --pr <number> --out <dir>/;

function cli(args: string[], entry = script) {
  // Every case here ends before the first gh call, so no network is reached.
  const result = spawnSync("node", [entry, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const allArgs = ["--repo", "o/r", "--pr", "7", "--out", "/nonexistent/out"];

test("CLI: no arguments exit 2 with the usage", () => {
  const result = cli([]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /missing --repo, --pr, --out/);
  assert.match(result.stderr, usage);
});

test("CLI: one missing argument is named", () => {
  const result = cli(allArgs.filter((_, i) => i !== 2 && i !== 3));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /missing --pr\n/);
});

test("CLI: an unknown option or a stray positional exits 2", () => {
  assert.equal(cli([...allArgs, "--nope", "x"]).status, 2);
  const stray = cli([...allArgs, "extra"]);
  assert.equal(stray.status, 2);
  assert.match(stray.stderr, usage);
});

test("CLI: an empty value counts as missing", () => {
  const result = cli(["--repo", "", ...allArgs.slice(2)]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /missing --repo\n/);
});

test("CLI: a malformed repo or PR number exits 2", () => {
  for (const repo of ["repo", "a/b/c", "o /r"]) {
    const result = cli(["--repo", repo, ...allArgs.slice(2)]);
    assert.equal(result.status, 2, repo);
    assert.match(result.stderr, /--repo must be <owner\/repo>/);
  }
  for (const pr of ["x", "0", "1.5", "#7"]) {
    const result = cli([...allArgs.slice(0, 2), "--pr", pr, ...allArgs.slice(4)]);
    assert.equal(result.status, 2, pr);
    assert.match(result.stderr, /--pr must be a number/);
  }
});

test("the entry guard runs main when the script is reached through a symlink", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "watch-pr-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "linked.ts");
  symlinkSync(script, link);
  const result = cli([], link);
  assert.equal(result.status, 2);
  assert.match(result.stderr, usage);
});

test("importing the module runs nothing", () => {
  const result = spawnSync(
    "node",
    ["--input-type=module", "-e", `await import(${JSON.stringify(script)}); console.log("loaded")`],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "loaded\n");
});
