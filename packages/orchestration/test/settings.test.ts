import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "..", "core", "scripts", "settings.ts");

const entry = {
  explore: "subagent",
  execute: "dispatch:codex",
  prBranch: "{slug}",
};

interface Sandbox {
  home: string;
  config: string;
  repo: string;
  git(cwd: string, ...args: string[]): string;
  write(settings: unknown): void;
  run(
    cwd?: string,
    env?: Record<string, string | undefined>,
  ): { status: number | null; stdout: string; stderr: string };
}

// A temporary home, XDG config directory and Git repository: the real home and
// network are never touched.
function sandbox(t: { after(fn: () => void): void }): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "settings-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const config = join(root, "config");
  const repo = join(home, "repo");
  mkdirSync(repo, { recursive: true });
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: config };
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "protocol.file.allow=always",
        ...args,
      ],
      { cwd, env, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  return {
    home,
    config,
    repo,
    git,
    write(settings) {
      mkdirSync(join(config, "orchestrate"), { recursive: true });
      const text = typeof settings === "string" ? settings : JSON.stringify(settings);
      writeFileSync(join(config, "orchestrate", "settings.json"), text);
    },
    run(cwd = repo, overrides = {}) {
      const result = spawnSync("node", [script], {
        cwd,
        env: { ...env, ...overrides },
        encoding: "utf8",
      });
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
}

test("no settings file: exit 3 with the file and the key to add", (t) => {
  const box = sandbox(t);
  const result = box.run();
  assert.equal(result.status, 3);
  assert.deepEqual(JSON.parse(result.stdout), {
    settingsPath: join(box.config, "orchestrate", "settings.json"),
    project: "~/repo",
  });
});

test("the settings file defaults to ~/.config when XDG_CONFIG_HOME is unset", (t) => {
  const box = sandbox(t);
  mkdirSync(join(box.home, ".config", "orchestrate"), { recursive: true });
  writeFileSync(
    join(box.home, ".config", "orchestrate", "settings.json"),
    JSON.stringify({ projects: { [box.repo]: entry } }),
  );
  const result = box.run(box.repo, { XDG_CONFIG_HOME: "" });
  assert.equal(result.status, 0, result.stderr);
});

test("no entry for this checkout: exit 3", (t) => {
  const box = sandbox(t);
  box.write({ projects: { [join(box.home, "other")]: entry } });
  assert.equal(box.run().status, 3);
});

test("valid entry: exit 0 with the entry and the matched key", (t) => {
  const box = sandbox(t);
  box.write({ projects: { [box.repo]: entry } });
  const result = box.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { project: box.repo, ...entry });
});

test("a linked worktree and a subdirectory resolve to the main worktree's entry", (t) => {
  const box = sandbox(t);
  box.write({ projects: { [box.repo]: entry } });
  const linked = join(box.home, "linked");
  box.git(box.repo, "worktree", "add", "-q", "--detach", linked);
  mkdirSync(join(linked, "sub"));
  for (const cwd of [linked, join(linked, "sub")]) {
    const result = box.run(cwd);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).project, box.repo);
  }
});

test("a submodule resolves to its own checkout, not to its parent's Git directory", (t) => {
  const box = sandbox(t);
  const lib = join(box.home, "lib");
  mkdirSync(lib);
  box.git(lib, "init", "-q");
  box.git(lib, "commit", "-q", "--allow-empty", "-m", "init");
  box.git(box.repo, "submodule", "add", "-q", lib, "vendor/lib");
  const result = box.run(join(box.repo, "vendor", "lib"));
  assert.equal(result.status, 3, result.stderr);
  assert.equal(JSON.parse(result.stdout).project, "~/repo/vendor/lib");
});

test("~ in a project key expands to the home directory", (t) => {
  const box = sandbox(t);
  box.write({ projects: { "~/repo": entry } });
  const result = box.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).project, "~/repo");
});

test("outside a Git repository: exit 1", (t) => {
  const box = sandbox(t);
  box.write({ projects: { [box.repo]: entry } });
  const result = box.run(box.config);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not inside a Git repository/);
});

function invalid(name: string, change: Record<string, unknown>, expected: RegExp) {
  test(`invalid entry (${name}): exit 1 with a line per problem`, (t) => {
    const box = sandbox(t);
    box.write({ projects: { [box.repo]: { ...entry, ...change } } });
    const result = box.run();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, expected);
  });
}

invalid("unknown key", { extra: "x" }, /unknown key "extra"/);
invalid(
  "bad route",
  { explore: "codex" },
  /explore: "codex" must be "subagent" or "dispatch:<harness>"/,
);
invalid("empty harness", { execute: "dispatch:" }, /execute: "dispatch:" must be/);
invalid("unknown harness", { execute: "dispatch:nope" }, /execute: no harness file for "nope"/);
for (const harness of ["claude-code", "cursor"]) {
  invalid(
    `harness with dispatch value none (${harness})`,
    { execute: `dispatch:${harness}` },
    new RegExp(
      `execute: "${harness}" cannot be dispatched to \\(its dispatch value in roles.md is none\\)`,
    ),
  );
}
invalid(
  "prBranch without {slug}",
  { prBranch: "work" },
  /prBranch: "work" must be a string containing \{slug\}/,
);

test("invalid entry (missing key): one line for each missing key", (t) => {
  const box = sandbox(t);
  box.write({ projects: { [box.repo]: { explore: "subagent", execute: "subagent" } } });
  const result = box.run();
  assert.equal(result.status, 1);
  assert.deepEqual(result.stderr.trim().split("\n"), [`${box.repo}: missing key "prBranch"`]);
});

test("invalid JSON: exit 1", (t) => {
  const box = sandbox(t);
  box.write("{ not json");
  const result = box.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /invalid JSON/);
});

test("a settings file without projects: exit 1", (t) => {
  const box = sandbox(t);
  box.write({});
  assert.equal(box.run().status, 1);
});

test("dispatch:codex is accepted for explore and execute", (t) => {
  const box = sandbox(t);
  box.write({ projects: { [box.repo]: { ...entry, explore: "dispatch:codex" } } });
  assert.equal(box.run().status, 0);
});

test("two keys for one checkout: exit 1 naming both", (t) => {
  const box = sandbox(t);
  box.write({ projects: { [box.repo]: entry, "~/repo": entry } });
  const result = box.run();
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /are the same checkout/);
  assert.ok(result.stderr.includes(JSON.stringify(box.repo)));
  assert.ok(result.stderr.includes('"~/repo"'));
});

for (const [name, value] of [
  ["a string", "subagent"],
  ["an array", [entry]],
  ["null", null],
] as const) {
  test(`a non-object entry (${name}): exit 1`, (t) => {
    const box = sandbox(t);
    box.write({ projects: { [box.repo]: value } });
    const result = box.run();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), `${box.repo}: the entry must be an object`);
  });
}

test("a relative project key: exit 1, even when another key matches", (t) => {
  const box = sandbox(t);
  box.write({ projects: { [box.repo]: entry, repo: entry, "./repo": entry } });
  const result = box.run();
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /the project key "repo" must be absolute or start with ~/);
  assert.match(result.stderr, /the project key ".\/repo" must be absolute or start with ~/);
});

test("a key relative to the current directory is not resolved against it", (t) => {
  const box = sandbox(t);
  box.write({ projects: { ".": entry } });
  assert.equal(box.run().status, 1);
});
