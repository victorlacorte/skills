import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  watchCi,
  type Clock,
  type Gh,
  type GhResult,
  type Options,
} from "../core/scripts/watch-ci.ts";

const ok = (stdout = ""): GhResult => ({ status: 0, stdout, stderr: "" });
const bad = (stderr: string): GhResult => ({ status: 1, stdout: "", stderr });
const json = (value: unknown): GhResult => ok(JSON.stringify(value));

// A scripted gh: each handler claims calls whose arguments start with its
// prefix, and returns the next of its results (the last repeats).
type Script = Array<[prefix: string[], ...results: GhResult[]]>;

function fixture(t: { after(fn: () => void): void }, script: Script) {
  const out = mkdtempSync(join(tmpdir(), "watch-ci-"));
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
  const options: Options = {
    repo: "o/r",
    branch: "feature",
    commit: "abc123",
    workflow: "ci.yml",
    target: "main",
    out,
  };
  const count = (...prefix: string[]) =>
    calls.filter((call) => prefix.every((word, index) => call[index] === word)).length;
  const ci = () => readFileSync(join(out, "ci.md"), "utf8");
  // The clock reading when the first call with this prefix was made.
  const timeOf = (...prefix: string[]) =>
    times[calls.findIndex((call) => prefix.every((word, index) => call[index] === word))];
  return { gh, clock, options, out, calls, count, ci, timeOf, elapsed: () => time };
}

const run = {
  databaseId: 7,
  status: "completed",
  createdAt: "2026-01-01T00:00:00Z",
  url: "https://example.test/run/7",
};
const completed = (conclusion: string, jobs: Array<[string, string]>, extra: object = {}) =>
  json({
    status: "completed",
    conclusion,
    url: run.url,
    headSha: "abc123",
    attempt: 1,
    jobs: jobs.map(([name, result]) => ({ name, conclusion: result, status: "completed" })),
    ...extra,
  });

test("gh is not authenticated: exit 2, blocked, no run looked up", async (t) => {
  const f = fixture(t, [[["auth", "status"], bad("not logged in")]]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 2);
  assert.match(f.ci(), /Result: blocked/);
  assert.match(f.ci(), /gh auth status failed.*not logged in/);
  assert.equal(f.count("run"), 0);
});

test("run found, then pass: exit 0, nothing triggered, ci.md written", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [
      ["run", "list", "-R", "o/r", "--commit"],
      json([{ ...run, createdAt: "2025-12-31T00:00:00Z", databaseId: 3 }, run]),
    ],
    [
      ["run", "view", "7", "-R", "o/r", "--json"],
      json({ status: "in_progress", jobs: [] }),
      completed("success", [
        ["build", "success"],
        ["lint", "skipped"],
      ]),
    ],
  ]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 0);
  assert.equal(f.count("workflow"), 0);
  assert.equal(f.count("run", "view", "7"), 2);
  const ci = f.ci();
  assert.match(ci, /- Result: passed/);
  assert.match(ci, /- Run: https:\/\/example\.test\/run\/7/);
  assert.match(ci, /- Head commit: abc123/);
  assert.match(ci, /^\| build \| success \|  \|$/m);
  assert.match(ci, /^\| lint \| skipped \|  \|$/m);
  assert.equal(existsSync(join(f.out, "failed.log")), false);
});

test("no run on push: triggers the workflow once, then finds the run", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [
      ["run", "list", "-R", "o/r", "--commit"],
      json([]),
      json([]),
      json([]),
      json([]),
      json([]),
      json([]),
      json([run]),
    ],
    [["workflow", "run"], ok()],
    [["run", "view", "7"], completed("success", [["build", "success"]])],
  ]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 0);
  assert.equal(f.count("workflow", "run"), 1);
  // Five empty lookups at 0, 15, 30, 45 and 60 seconds; the trigger waits 60 s.
  assert.equal(f.timeOf("workflow", "run"), 60_000);
  assert.deepEqual(
    f.calls.find((call) => call[0] === "workflow"),
    ["workflow", "run", "ci.yml", "-R", "o/r", "--ref", "feature"],
  );
});

test("a workflow that cannot be triggered: exit 2, not run", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [["run", "list", "-R", "o/r", "--commit"], json([])],
    [["workflow", "run"], bad("no workflow_dispatch trigger")],
  ]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 2);
  assert.match(f.ci(), /Result: not run/);
  assert.match(f.ci(), /no workflow_dispatch trigger/);
});

test("no run within the wait: exit 2, not run, after five minutes", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [["run", "list", "-R", "o/r", "--commit"], json([])],
    [["workflow", "run"], ok()],
  ]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 2);
  assert.equal(f.count("workflow", "run"), 1);
  assert.ok(f.elapsed() >= 5 * 60_000);
  assert.match(f.ci(), /Result: not run/);
  assert.match(f.ci(), /within 5 minutes \(triggered once\)/);
  assert.equal(f.count("run", "view"), 0);
});

test("fail with new and pre-existing jobs: exit 1, failed.log saved, jobs classified", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [["run", "list", "-R", "o/r", "--commit"], json([run])],
    [
      ["run", "view", "7", "-R", "o/r", "--json"],
      completed("failure", [
        ["build", "success"],
        ["lint", "failure"],
        ["test | unit", "failure"],
        ["e2e", "cancelled"],
      ]),
    ],
    [["run", "view", "7", "-R", "o/r", "--log-failed"], ok("lint: error here\n")],
    [
      ["run", "list", "-R", "o/r", "--branch", "main"],
      json([
        {
          databaseId: 5,
          headSha: "def",
          status: "completed",
          conclusion: "failure",
          url: "https://example.test/run/5",
        },
      ]),
    ],
    [
      ["run", "view", "5", "-R", "o/r", "--json"],
      completed("failure", [
        ["build", "success"],
        ["lint", "failure"],
        ["test | unit", "success"],
      ]),
    ],
  ]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 1);
  assert.equal(readFileSync(join(f.out, "failed.log"), "utf8"), "lint: error here\n");
  const ci = f.ci();
  assert.match(ci, /- Result: failed/);
  assert.match(ci, /^\| build \| success \|  \|$/m);
  assert.match(ci, /\| lint \| failure \| pre-existing \|/);
  assert.match(ci, /\| test \\\| unit \| failure \| new \|/);
  assert.match(ci, /\| e2e \| cancelled \| new \|/);
  assert.match(ci, /- Target branch: main \(latest run https:\/\/example\.test\/run\/5, failure\)/);
  assert.match(
    ci,
    new RegExp(`- Failed logs: ${join(f.out, "failed.log").replaceAll(".", "\\.")}`),
  );
});

test("a failure with no target run: every failed job is new, with a note", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [["run", "list", "-R", "o/r", "--commit"], json([run])],
    [["run", "view", "7", "-R", "o/r", "--json"], completed("failure", [["lint", "failure"]])],
    [["run", "view", "7", "-R", "o/r", "--log-failed"], ok("x\n")],
    [["run", "list", "-R", "o/r", "--branch", "main"], json([])],
  ]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 1);
  assert.match(f.ci(), /\| lint \| failure \| new \|/);
  assert.match(f.ci(), /no baseline on main/);
});

test("a pass on a rerun: exit 0 with the job marked flaky", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [["run", "list", "-R", "o/r", "--commit"], json([run])],
    [
      ["run", "view", "7", "-R", "o/r", "--json"],
      completed(
        "success",
        [
          ["build", "success"],
          ["e2e", "success"],
        ],
        { attempt: 2 },
      ),
    ],
    [
      ["api", "repos/o/r/actions/runs/7/attempts/1/jobs?per_page=100"],
      json({
        jobs: [
          { name: "build", conclusion: "success" },
          { name: "e2e", conclusion: "failure" },
        ],
      }),
    ],
  ]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 0);
  assert.match(f.ci(), /- Result: passed/);
  assert.match(
    f.ci(),
    /\| e2e \| success \| flaky: failed on an earlier attempt, passed on rerun \|/,
  );
  assert.match(f.ci(), /^\| build \| success \|  \|$/m);
});

test("repeated gh run view failures: exit 2, blocked", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [["run", "list", "-R", "o/r", "--commit"], json([run])],
    [["run", "view"], bad("network down")],
  ]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 2);
  assert.equal(f.count("run", "view"), 3);
  assert.match(f.ci(), /Result: blocked/);
  assert.match(f.ci(), /network down/);
});

test("a run that never completes: exit 2, blocked, after the run timeout", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [["run", "list", "-R", "o/r", "--commit"], json([run])],
    [["run", "view"], json({ status: "in_progress", jobs: [] })],
  ]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 2);
  assert.match(f.ci(), /did not complete within 120 minutes/);
});

// A failed run of one lint job, compared with the target branch's latest run.
function failedAgainst(targetList: GhResult, targetView?: GhResult, extra: Script = []) {
  return [
    [["auth", "status"], ok()],
    [["run", "list", "-R", "o/r", "--commit"], json([run])],
    [["run", "view", "7", "-R", "o/r", "--json"], completed("failure", [["lint", "failure"]])],
    [["run", "view", "7", "-R", "o/r", "--log-failed"], ok("lint: error here\n")],
    [["run", "list", "-R", "o/r", "--branch", "main"], targetList],
    ...(targetView ? ([[["run", "view", "5", "-R", "o/r", "--json"], targetView]] as Script) : []),
    ...extra,
  ] as Script;
}
const targetRun = (status: string, conclusion: string) =>
  json([{ databaseId: 5, headSha: "def", status, conclusion, url: "https://example.test/run/5" }]);

test("a target run still in progress gives no baseline: every failed job is new", async (t) => {
  const f = fixture(t, failedAgainst(targetRun("in_progress", "")));
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 1);
  assert.equal(f.count("run", "view", "5"), 0);
  assert.match(f.ci(), /\| lint \| failure \| new \|/);
  assert.match(f.ci(), /no baseline on main \(its latest run is not completed\)/);
  assert.match(
    f.ci(),
    /- Target branch: main \(latest run https:\/\/example\.test\/run\/5, in_progress\)/,
  );
});

test("a cancelled or unfinished target job is not pre-existing; timed_out is", async (t) => {
  const f = fixture(
    t,
    failedAgainst(
      targetRun("completed", "failure"),
      completed("failure", [
        ["lint", "cancelled"],
        ["build", "timed_out"],
        ["e2e", "startup_failure"],
      ]),
    ),
  );
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 1);
  assert.match(f.ci(), /\| lint \| failure \| new \|/);
  assert.doesNotMatch(f.ci(), /no baseline/);
});

test("target jobs that are queued or in progress are not pre-existing", async (t) => {
  const f = fixture(
    t,
    failedAgainst(
      targetRun("completed", "failure"),
      json({ jobs: [{ name: "lint", status: "in_progress", conclusion: "" }] }),
    ),
  );
  await watchCi(f.options, f);
  assert.match(f.ci(), /\| lint \| failure \| new \|/);
});

test("timed_out and startup_failure target jobs are pre-existing", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [["run", "list", "-R", "o/r", "--commit"], json([run])],
    [
      ["run", "view", "7", "-R", "o/r", "--json"],
      completed("failure", [
        ["build", "failure"],
        ["e2e", "failure"],
      ]),
    ],
    [["run", "view", "7", "-R", "o/r", "--log-failed"], ok("x\n")],
    [["run", "list", "-R", "o/r", "--branch", "main"], targetRun("completed", "failure")],
    [
      ["run", "view", "5", "-R", "o/r", "--json"],
      completed("failure", [
        ["build", "timed_out"],
        ["e2e", "startup_failure"],
      ]),
    ],
  ]);
  await watchCi(f.options, f);
  assert.match(f.ci(), /\| build \| failure \| pre-existing \|/);
  assert.match(f.ci(), /\| e2e \| failure \| pre-existing \|/);
});

test("a failing gh run list for the baseline: every failed job is new, with the cause", async (t) => {
  const f = fixture(t, failedAgainst(bad("rate limited")));
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 1);
  assert.match(f.ci(), /\| lint \| failure \| new \|/);
  assert.match(f.ci(), /no baseline on main \(gh run list failed: exit 1: rate limited\)/);
});

test("target jobs that cannot be read: every failed job is new, with a note", async (t) => {
  const f = fixture(t, failedAgainst(targetRun("completed", "failure"), bad("boom")));
  await watchCi(f.options, f);
  assert.match(f.ci(), /\| lint \| failure \| new \|/);
  assert.match(f.ci(), /no baseline on main \(its jobs could not be read\)/);
});

test("a failing --log-failed: failed.log and ci.md both say so", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [["run", "list", "-R", "o/r", "--commit"], json([run])],
    [["run", "view", "7", "-R", "o/r", "--json"], completed("failure", [["lint", "failure"]])],
    [["run", "view", "7", "-R", "o/r", "--log-failed"], bad("logs expired")],
    [["run", "list", "-R", "o/r", "--branch", "main"], json([])],
  ]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 1);
  assert.match(
    readFileSync(join(f.out, "failed.log"), "utf8"),
    /--log-failed failed \(exit 1: logs expired\)/,
  );
  assert.match(f.ci(), /failed logs not fetched \(exit 1: logs expired\)/);
});

test("a failing flaky-attempt lookup: the pass stands, with a note", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [["run", "list", "-R", "o/r", "--commit"], json([run])],
    [
      ["run", "view", "7", "-R", "o/r", "--json"],
      completed("success", [["build", "success"]], { attempt: 3 }),
    ],
    [["api", "repos/o/r/actions/runs/7/attempts/1/jobs?per_page=100"], bad("not found")],
    [
      ["api", "repos/o/r/actions/runs/7/attempts/2/jobs?per_page=100"],
      json({ jobs: [{ name: "build", conclusion: "failure" }] }),
    ],
  ]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 0);
  assert.match(f.ci(), /- Result: passed/);
  assert.match(f.ci(), /attempt 1: flaky jobs not checked \(exit 1: not found\)/);
  assert.match(f.ci(), /\| build \| success \| flaky: failed on an earlier attempt/);
});

test("a failed run with no jobs: exit 1, with a note that there are no job results", async (t) => {
  const f = fixture(t, [
    [["auth", "status"], ok()],
    [["run", "list", "-R", "o/r", "--commit"], json([run])],
    [["run", "view", "7", "-R", "o/r", "--json"], completed("startup_failure", [])],
    [["run", "view", "7", "-R", "o/r", "--log-failed"], bad("no logs")],
    [["run", "list", "-R", "o/r", "--branch", "main"], json([])],
  ]);
  const { exitCode } = await watchCi(f.options, f);
  assert.equal(exitCode, 1);
  assert.match(f.ci(), /- Result: failed/);
  assert.match(f.ci(), /run conclusion: startup_failure/);
  assert.match(f.ci(), /the run has no jobs/);
  assert.doesNotMatch(f.ci(), /## Jobs/);
});

const script = join(import.meta.dirname, "..", "core", "scripts", "watch-ci.ts");
const usage = /usage: watch-ci\.ts --repo/;

function cli(args: string[], entry = script) {
  // Every case here ends before the first gh call, so no network is reached.
  const result = spawnSync("node", [entry, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const allArgs = [
  "--repo",
  "o/r",
  "--branch",
  "b",
  "--commit",
  "abc",
  "--workflow",
  "ci.yml",
  "--target",
  "main",
  "--out",
  "/nonexistent/out",
];

test("CLI: no arguments exit 2 with the usage", () => {
  const result = cli([]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /missing --repo, --branch, --commit, --workflow, --target, --out/);
  assert.match(result.stderr, usage);
});

test("CLI: one missing argument is named", () => {
  const index = allArgs.indexOf("--workflow");
  const result = cli(allArgs.filter((_, i) => i !== index && i !== index + 1));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /missing --workflow\n/);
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

test("the entry guard runs main when the script is reached through a symlink", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "watch-ci-link-"));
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
