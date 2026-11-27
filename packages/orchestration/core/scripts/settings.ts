#!/usr/bin/env node
// Prints the orchestrate settings entry of the checkout containing the current
// directory, as JSON. Exit codes: 0 valid; 1 invalid (one problem per line on
// stderr); 3 no entry for this checkout (stdout names the settings file and the
// key to add). The settings and their meaning are described in workflow.md.
// It does not check that the agent-dispatch tools exist.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const coreDir = join(import.meta.dirname, "..");
const harnessesDir = join(coreDir, "harnesses");
const keys = ["explore", "execute", "localChecks", "verificationBranch", "verificationPush"];
const localChecks = ["auto", "ask", "never"];
const verificationPush = ["auto", "ask"];

function settingsPath(): string {
  const base = process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config");
  return join(base, "orchestrate", "settings.json");
}

// The main worktree of the checkout, so every worktree resolves to one project.
function mainWorktree(cwd: string): string | undefined {
  try {
    const common = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return realpathSync(dirname(common));
  } catch {
    return undefined;
  }
}

function normalize(path: string): string {
  const home = homedir();
  const expanded = path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
  const absolute = resolve(expanded);
  return existsSync(absolute) ? realpathSync(absolute) : absolute;
}

function abbreviate(path: string): string {
  const home = homedir();
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

// The dispatch value of each harness, from the Harnesses table in roles.md (the
// one list of them).
function dispatchValues(): Map<string, string> {
  const values = new Map<string, string>();
  const table = readFileSync(join(coreDir, "roles.md"), "utf8");
  for (const line of table.split("\n")) {
    const row = /\(harnesses\/([a-z0-9-]+)\.md\)\s*\|[^|]*\|\s*`?([a-z0-9-]+)`?\s*\|/.exec(line);
    if (row) values.set(row[1] as string, row[2] as string);
  }
  return values;
}

function routeProblem(name: string, value: unknown): string | undefined {
  if (value === "subagent") return undefined;
  const wrong = `${name}: ${JSON.stringify(value)} must be "subagent" or "dispatch:<harness>"`;
  if (typeof value !== "string" || !value.startsWith("dispatch:")) return wrong;
  const harness = value.slice("dispatch:".length);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(harness)) return wrong;
  if (!existsSync(join(harnessesDir, `${harness}.md`))) {
    return `${name}: no harness file for "${harness}"`;
  }
  const dispatch = dispatchValues().get(harness);
  if (dispatch === undefined || dispatch === "none") {
    return `${name}: "${harness}" cannot be dispatched to (its dispatch value in roles.md is ${dispatch ?? "missing"})`;
  }
  return undefined;
}

function entryProblems(entry: unknown): string[] {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return ["the entry must be an object"];
  }
  const fields = entry as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of Object.keys(fields)) {
    if (!keys.includes(key)) problems.push(`unknown key "${key}"`);
  }
  for (const key of keys) {
    if (!(key in fields)) problems.push(`missing key "${key}"`);
  }
  for (const key of ["explore", "execute"]) {
    if (key in fields) {
      const problem = routeProblem(key, fields[key]);
      if (problem) problems.push(problem);
    }
  }
  if ("localChecks" in fields && !localChecks.includes(fields["localChecks"] as string)) {
    problems.push(
      `localChecks: ${JSON.stringify(fields["localChecks"])} must be auto, ask or never`,
    );
  }
  const branch = fields["verificationBranch"];
  if (
    "verificationBranch" in fields &&
    (typeof branch !== "string" || !branch.includes("{slug}"))
  ) {
    problems.push(
      `verificationBranch: ${JSON.stringify(branch)} must be a string containing {slug}`,
    );
  }
  if (
    "verificationPush" in fields &&
    !verificationPush.includes(fields["verificationPush"] as string)
  ) {
    problems.push(
      `verificationPush: ${JSON.stringify(fields["verificationPush"])} must be auto or ask`,
    );
  }
  return problems;
}

function fail(problems: string[]): never {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}

const root = mainWorktree(process.cwd());
if (root === undefined) fail([`${process.cwd()}: not inside a Git repository`]);

const path = settingsPath();
const noEntry = () => {
  console.log(JSON.stringify({ settingsPath: path, project: abbreviate(root) }, null, 2));
  process.exit(3);
};
if (!existsSync(path)) noEntry();

let settings: unknown;
try {
  settings = JSON.parse(readFileSync(path, "utf8"));
} catch (error) {
  fail([`${path}: invalid JSON (${(error as Error).message})`]);
}
const projects = (settings as { projects?: unknown } | null)?.projects;
if (typeof projects !== "object" || projects === null || Array.isArray(projects)) {
  fail([`${path}: "projects" must be an object`]);
}

const relative = Object.keys(projects).filter(
  (key) => !(isAbsolute(key) || key === "~" || key.startsWith("~/")),
);
if (relative.length > 0) {
  fail(
    relative.map(
      (key) => `${path}: the project key ${JSON.stringify(key)} must be absolute or start with ~`,
    ),
  );
}

const matches = Object.keys(projects).filter((key) => normalize(key) === root);
if (matches.length === 0) noEntry();
if (matches.length > 1) {
  fail([
    `${path}: the keys ${matches.map((key) => JSON.stringify(key)).join(" and ")} are the same checkout`,
  ]);
}
const key = matches[0] as string;
const entry = (projects as Record<string, unknown>)[key];
const problems = entryProblems(entry);
if (problems.length > 0) fail(problems.map((problem) => `${key}: ${problem}`));
console.log(JSON.stringify({ project: key, ...(entry as object) }, null, 2));
