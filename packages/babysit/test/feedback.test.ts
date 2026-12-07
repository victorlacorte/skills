import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import {
  defaultBots,
  inventory,
  parseCommand,
  realGh,
  run,
  type Author,
  type Entry,
  type Env,
  type Gh,
  type GhResult,
  type Raw,
} from "../babysit/scripts/feedback.ts";

// Git reads these variables, so the sandbox's repositories must not see the
// caller's configuration or an enclosing repository.
delete process.env["GIT_DIR"];
delete process.env["GIT_WORK_TREE"];
process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
process.env["GIT_CONFIG_NOSYSTEM"] = "1";
process.env["GIT_CEILING_DIRECTORIES"] = tmpdir();

const script = join(import.meta.dirname, "..", "babysit", "scripts", "feedback.ts");
const prUrl = "https://github.com/o/r/pull/7";
const at = (n: number) => `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`;

// A temporary home, XDG config and state directories and Git repository: the
// real home and network are never touched.
function sandbox(t: { after(fn: () => void): void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "babysit-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const config = join(root, "config");
  const state = join(root, "state");
  const repo = join(home, "repo");
  const env: Env = { home, xdgConfigHome: config, xdgStateHome: state };
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  return {
    root,
    home,
    config,
    state,
    repo,
    settingsPath: join(config, "babysit", "settings.json"),
    ledgerPath: join(state, "babysit", "github.com", "o", "r", "7.json"),
    write(settings: unknown) {
      mkdirSync(join(config, "babysit"), { recursive: true });
      const text = typeof settings === "string" ? settings : JSON.stringify(settings);
      writeFileSync(join(config, "babysit", "settings.json"), text);
    },
    run(gh: Gh, cwd = repo) {
      return run({ kind: "inventory", pr: "7" }, { gh, env, cwd });
    },
    record(kind: "ask" | "done", keys: string[], gh: Gh, options: { env?: Env } = {}) {
      return run({ kind, pr: "7", keys }, { gh, env: options.env ?? env, cwd: repo });
    },
  };
}

function git(cwd: string, ...args: string[]) {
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
    { cwd, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
}

// An executable with a shebang for this Node, standing in for a command.
function program(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!${process.execPath}\n${body}`, { mode: 0o755 });
  return path;
}

const ok = (stdout = ""): GhResult => ({ status: 0, stdout, stderr: "" });

// A gh that answers the pull request and user calls, and the GraphQL calls with
// the given output.
const graphqlAnswers =
  (graphql: string): Gh =>
  async (args) => {
    if (args[0] === "pr") return ok(JSON.stringify({ url: prUrl }));
    if (args[1] === "user") return ok("me\n");
    return ok(graphql);
  };

const reviewThread = (id: string, body: string, n: number) => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "a.ts",
  line: 3,
  comments: {
    nodes: [
      {
        author: graphAuthor(human("rev")),
        body,
        url: `${prUrl}#discussion_r${n}`,
        createdAt: at(n),
      },
    ],
  },
});
const notFound: GhResult = {
  status: 1,
  stdout: "",
  stderr: "gh: Not Found (HTTP 404)",
};
const human = (login: string): Author => ({ login, bot: false });
const bot = (login: string): Author => ({ login, bot: true });
const graphAuthor = (a: Author) => ({
  __typename: a.bot ? "Bot" : "User",
  login: a.login,
});

function page(connection: string, nodes: unknown[]) {
  return { data: { repository: { pullRequest: { [connection]: { nodes } } } } };
}

const urls = (items: Array<{ url: string }>) => items.map((item) => item.url.split("#")[1]);

// A scripted gh for one pull request: the viewer is "me", each connection's
// pages are given, and permissions are "write" for "rev" unless overridden.
// Every other human gets a 404.
function fakeGh(
  pages: {
    reviewThreads?: unknown[][];
    comments?: unknown[][];
    reviews?: unknown[][];
  },
  options: { url?: string; permissions?: Record<string, string> } = {},
): Gh & { calls: string[][] } {
  const calls: string[][] = [];
  const permissions = options.permissions ?? {};
  const gh = async (args: string[]): Promise<GhResult> => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") {
      return ok(JSON.stringify({ url: options.url ?? prUrl }));
    }
    if (args[0] === "api" && args[1] === "user") return ok("me\n");
    if (args[0] === "api" && args[1] === "graphql") {
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      for (const connection of ["reviewThreads", "comments", "reviews"] as const) {
        if (query.includes(`${connection}(first: 100`)) {
          const list = pages[connection] ?? [[]];
          return ok(JSON.stringify(list.map((nodes) => page(connection, nodes))));
        }
      }
    }
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    const permission = /^repos\/o\/r\/collaborators\/([^/]+)\/permission$/.exec(path);
    if (permission) {
      const login = permission[1] as string;
      const value = permissions[login] ?? (login === "rev" ? "write" : undefined);
      return value === undefined ? notFound : ok(`${value}\n`);
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return Object.assign(gh, { calls });
}

const noGh: Gh = async (args) => {
  throw new Error(`gh must not be called: ${args.join(" ")}`);
};

const failingGh: Gh = async () => ({
  status: 1,
  stdout: "",
  stderr: "no pull requests found",
});

// Settings

test("no settings file: exit 3 with the defaults, the project key and the bots seen", async (t) => {
  const box = sandbox(t);
  const gh = fakeGh({
    comments: [
      [
        {
          author: graphAuthor(bot("coderabbitai")),
          body: "x",
          url: `${prUrl}#issuecomment-1`,
          createdAt: "1",
        },
        {
          author: graphAuthor(bot("sonarqubecloud")),
          body: "y",
          url: `${prUrl}#issuecomment-2`,
          createdAt: "2",
        },
      ],
    ],
  });
  const outcome = await box.run(gh);
  assert.equal(outcome.exitCode, 3, outcome.stderr);
  assert.deepEqual(JSON.parse(outcome.stdout), {
    settingsPath: box.settingsPath,
    project: "~/repo",
    defaultBots,
    botsSeen: ["sonarqubecloud"],
  });
});

test("a settings file without this project: exit 3 without defaults", async (t) => {
  const box = sandbox(t);
  box.write({ bots: ["coderabbitai"], projects: { "~/other": { bots: [] } } });
  const outcome = await box.run(fakeGh({}));
  assert.equal(outcome.exitCode, 3, outcome.stderr);
  assert.deepEqual(JSON.parse(outcome.stdout), {
    settingsPath: box.settingsPath,
    project: "~/repo",
    botsSeen: [],
  });
});

test("bots trusted at top level are not listed as seen when the project has no entry", async (t) => {
  const box = sandbox(t);
  box.write({ bots: ["coderabbitai"], projects: {} });
  const gh = fakeGh({
    comments: [
      [
        {
          author: graphAuthor(bot("coderabbitai")),
          body: "x",
          url: `${prUrl}#issuecomment-1`,
          createdAt: "1",
        },
        {
          author: graphAuthor(bot("sonarqubecloud")),
          body: "y",
          url: `${prUrl}#issuecomment-2`,
          createdAt: "2",
        },
      ],
    ],
  });
  const outcome = await box.run(gh);
  assert.equal(outcome.exitCode, 3, outcome.stderr);
  assert.deepEqual(JSON.parse(outcome.stdout), {
    settingsPath: box.settingsPath,
    project: "~/repo",
    botsSeen: ["sonarqubecloud"],
  });
});

test("invalid settings: exit 1 with every problem, before any gh call", async (t) => {
  const box = sandbox(t);
  const cases: Array<[unknown, RegExp[]]> = [
    ["{", [/invalid JSON/]],
    [[], [/must be a JSON object/]],
    [{ projects: {} }, [/missing key "bots"/]],
    [{ bots: "x", projects: {}, extra: 1 }, [/"bots" must be an array/, /unknown key "extra"/]],
    [{ bots: ["bad login!"], projects: {} }, [/"bad login!" is not a GitHub login/]],
    [{ bots: [], projects: { repo: { bots: [] } } }, [/must be absolute or start with ~/]],
    [{ bots: [], projects: { "~/repo": { bots: [], x: 1 } } }, [/~\/repo: unknown key "x"/]],
    [{ bots: [], projects: { "~/repo": {} } }, [/~\/repo: missing key "bots"/]],
    [
      { bots: [], projects: { "~/repo": { bots: ["bad login!"] } } },
      [/~\/repo: "bad login!" is not a GitHub login/],
    ],
    [{ bots: [], projects: { "~/other": "junk" } }, [/~\/other: the entry must be an object/]],
    [{ bots: [], projects: { "~/other": { bots: [], x: 1 } } }, [/~\/other: unknown key "x"/]],
    [
      {
        bots: [],
        projects: {
          "~/repo": { bots: [] },
          [join(box.home, "repo")]: { bots: [] },
        },
      },
      [/are the same checkout/],
    ],
  ];
  for (const [settings, patterns] of cases) {
    box.write(settings);
    const outcome = await box.run(noGh);
    assert.equal(outcome.exitCode, 1, JSON.stringify(settings));
    for (const pattern of patterns) assert.match(outcome.stderr, pattern, JSON.stringify(settings));
  }
});

test("outside a Git repository: exit 1", async (t) => {
  const box = sandbox(t);
  const outcome = await box.run(noGh, box.root);
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.stderr, /not inside a Git repository/);
});

test("a worktree resolves to its main checkout's entry", async (t) => {
  const box = sandbox(t);
  git(box.repo, "commit", "-q", "--allow-empty", "-m", "init");
  const worktree = join(box.home, "wt");
  git(box.repo, "worktree", "add", "-q", worktree);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const outcome = await box.run(fakeGh({}), worktree);
  assert.equal(outcome.exitCode, 0, outcome.stderr);
});

test("a submodule resolves to its own checkout's entry", async (t) => {
  const box = sandbox(t);
  const lib = join(box.home, "lib");
  mkdirSync(lib);
  git(lib, "init", "-q");
  git(lib, "commit", "-q", "--allow-empty", "-m", "init");
  git(box.repo, "commit", "-q", "--allow-empty", "-m", "init");
  git(box.repo, "submodule", "add", "-q", lib, "sub");
  box.write({ bots: [], projects: { "~/repo/sub": { bots: [] } } });
  const outcome = await box.run(fakeGh({}), join(box.repo, "sub"));
  assert.equal(outcome.exitCode, 0, outcome.stderr);
});

// The inventory, end to end through a scripted gh

test("trusted feedback is shown, others are listed as not read, and permissions are looked up once", async (t) => {
  const box = sandbox(t);
  box.write({
    bots: ["coderabbitai"],
    projects: { "~/repo": { bots: ["sonarqubecloud[bot]"] } },
  });
  const c = (a: Author, id: number, body = `c${id}`) => ({
    author: graphAuthor(a),
    body,
    url: `${prUrl}#issuecomment-${id}`,
    createdAt: `2026-01-0${id}T00:00:00Z`,
  });
  const gh = fakeGh({
    comments: [
      [c(human("rev"), 1), c(human("stranger"), 2)],
      [c(bot("SonarQubeCloud"), 3), c(bot("spambot"), 4), c(human("rev"), 5)],
    ],
    reviews: [
      [
        {
          ...c(bot("coderabbitai"), 6),
          url: `${prUrl}#pullrequestreview-6`,
          submittedAt: "6",
          state: "COMMENTED",
        },
        {
          ...c(human("rev"), 7, ""),
          url: `${prUrl}#pullrequestreview-7`,
          submittedAt: "7",
          state: "APPROVED",
        },
      ],
    ],
  });
  const outcome = await box.run(gh);
  assert.equal(outcome.exitCode, 0, outcome.stderr);
  const result = JSON.parse(outcome.stdout);
  assert.equal(result.pr, prUrl);
  assert.equal(result.viewer, "me");
  assert.deepEqual(
    result.comments.map((item: { url: string }) => item.url.split("#")[1]),
    ["issuecomment-1", "issuecomment-3", "issuecomment-5", "pullrequestreview-6"],
  );
  assert.deepEqual(result.notRead, [
    { author: "stranger", url: `${prUrl}#issuecomment-2` },
    { author: "spambot", url: `${prUrl}#issuecomment-4` },
  ]);
  const lookups = gh.calls.filter((args) => args[1]?.startsWith("repos/"));
  assert.deepEqual(
    lookups.map((args) => args[1]),
    ["repos/o/r/collaborators/rev/permission", "repos/o/r/collaborators/stranger/permission"],
  );
});

test("review threads are read page by page", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const gh = fakeGh({
    reviewThreads: [[reviewThread("t1", "one", 1)], [reviewThread("t2", "two", 2)]],
  });
  const outcome = await box.run(gh);
  assert.equal(outcome.exitCode, 0, outcome.stderr);
  const result = JSON.parse(outcome.stdout);
  assert.deepEqual(
    result.threads.map((item: { id: string }) => item.id),
    ["t1", "t2"],
  );
  assert.equal(result.threads[0].path, "a.ts");
  assert.equal(result.threads[0].line, 3);
  assert.deepEqual(
    result.threads[1].comments.map((item: { body: string }) => item.body),
    ["two"],
  );
});

test("reviews are read page by page", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const gh = fakeGh({
    reviews: [
      [
        {
          ...topLevel("rev", 1),
          url: `${prUrl}#pullrequestreview-1`,
          state: "COMMENTED",
          submittedAt: "1",
          authorCanPushToRepository: true,
        },
      ],
      [
        {
          ...topLevel("rev", 2),
          url: `${prUrl}#pullrequestreview-2`,
          state: "COMMENTED",
          submittedAt: "2",
          authorCanPushToRepository: true,
        },
      ],
    ],
  });
  const outcome = await box.run(gh);
  assert.equal(outcome.exitCode, 0, outcome.stderr);
  assert.deepEqual(urls(JSON.parse(outcome.stdout).comments), [
    "pullrequestreview-1",
    "pullrequestreview-2",
  ]);
});

test("permission lookups run at most 8 at a time", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const c = (n: number) => ({
    author: graphAuthor(human(`u${n}`)),
    body: `c${n}`,
    url: `${prUrl}#issuecomment-${n}`,
    createdAt: at(n),
  });
  const inner = fakeGh({ comments: [Array.from({ length: 20 }, (_, n) => c(n + 1))] });
  let active = 0;
  let most = 0;
  const gh: Gh = async (args) => {
    if (!args.some((arg) => arg.endsWith("/permission"))) return inner(args);
    active += 1;
    most = Math.max(most, active);
    await new Promise((wake) => setTimeout(wake, 5));
    active -= 1;
    return inner(args);
  };
  const outcome = await box.run(gh);
  assert.equal(outcome.exitCode, 0, outcome.stderr);
  assert.equal(JSON.parse(outcome.stdout).notRead.length, 20);
  assert.equal(most, 8);
});

test("a GitHub Enterprise host is passed to every api call, and only admin and write count", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const gh = fakeGh(
    { comments: [[topLevel("admin-user", 1), topLevel("reader", 2)]] },
    {
      url: "https://ghe.example/o/r/pull/7",
      permissions: { "admin-user": "admin", reader: "read" },
    },
  );
  const outcome = await box.run(gh);
  assert.equal(outcome.exitCode, 0, outcome.stderr);
  const result = JSON.parse(outcome.stdout);
  assert.deepEqual(urls(result.comments), ["issuecomment-1"]);
  assert.deepEqual(urls(result.notRead), ["issuecomment-2"]);
  const apiCalls = gh.calls.filter((args) => args[0] === "api");
  assert.ok(apiCalls.length > 0);
  for (const args of apiCalls) {
    assert.ok(args.join(" ").includes("--hostname ghe.example"), args.join(" "));
  }
});

test("a deleted account is listed as not read and never looked up", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const gh = fakeGh({
    comments: [[{ author: null, body: "gone", url: `${prUrl}#issuecomment-1`, createdAt: at(1) }]],
  });
  const outcome = await box.run(gh);
  assert.equal(outcome.exitCode, 0, outcome.stderr);
  const result = JSON.parse(outcome.stdout);
  assert.deepEqual(result.notRead, [{ author: "ghost", url: `${prUrl}#issuecomment-1` }]);
  assert.deepEqual(
    gh.calls.filter((args) => args.some((arg) => arg.startsWith("repos/"))),
    [],
  );
});

test("a failed gh call: exit 1 naming it", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const outcome = await box.run(failingGh);
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.stderr, /gh pr view failed: no pull requests found/);
});

test("a response of unexpected shape or not JSON: exit 1 naming the connection", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const shapedOutcome = await box.run(
    graphqlAnswers(JSON.stringify([{ data: { repository: null } }])),
  );
  assert.equal(shapedOutcome.exitCode, 1);
  assert.match(shapedOutcome.stderr, /gh api graphql \(reviewThreads\): unexpected response/);

  const notJsonOutcome = await box.run(graphqlAnswers("<html>"));
  assert.equal(notJsonOutcome.exitCode, 1);
  assert.match(notJsonOutcome.stderr, /gh api graphql \(reviewThreads\): output is not JSON/);
});

test("a permission lookup failing other than 404: exit 1", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const base = fakeGh({
    comments: [
      [
        {
          author: graphAuthor(human("x")),
          body: "b",
          url: `${prUrl}#issuecomment-1`,
          createdAt: "1",
        },
      ],
    ],
  });
  const gh: Gh = async (args) =>
    args[1]?.startsWith("repos/")
      ? { status: 1, stdout: "", stderr: "HTTP 502: bad gateway" }
      : base(args);
  const outcome = await box.run(gh);
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.stderr, /permission of x\) failed: HTTP 502/);
});

test("a rate limit answered with 403 is a failure, not a fallback to reviews", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const base = fakeGh({ comments: [[topLevel("maintainer", 1)]] });
  const gh: Gh = async (args) =>
    args[1]?.startsWith("repos/")
      ? { status: 1, stdout: "", stderr: "gh: API rate limit exceeded (HTTP 403)" }
      : base(args);
  const outcome = await box.run(gh);
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.stderr, /permission of maintainer\) failed: .*rate limit/);
});

const topLevel = (login: string, n: number) => ({
  author: graphAuthor(human(login)),
  body: `c${n}`,
  url: `${prUrl}#issuecomment-${n}`,
  createdAt: String(n),
});
const review = (login: string, n: number, canPush: boolean) => ({
  author: graphAuthor(human(login)),
  body: `r${n}`,
  url: `${prUrl}#pullrequestreview-${n}`,
  submittedAt: String(n),
  state: "COMMENTED",
  authorCanPushToRepository: canPush,
});

test("no push access to read permissions: reviews decide, top-level-only authors are not read", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const base = fakeGh({
    comments: [[topLevel("maintainer", 1), topLevel("commenter", 2)]],
    reviews: [[review("maintainer", 3, true), review("reader", 4, false)]],
  });
  const forbidden = {
    status: 1,
    stdout: "",
    stderr: "gh: Must have push access to view collaborator permission. (HTTP 403)",
  };
  const gh: Gh = async (args) => (args[1]?.startsWith("repos/") ? forbidden : base(args));
  const outcome = await box.run(gh);
  assert.equal(outcome.exitCode, 0, outcome.stderr);
  const result = JSON.parse(outcome.stdout);
  assert.equal(result.trust, "reviews");
  assert.deepEqual(urls(result.comments), ["issuecomment-1", "pullrequestreview-3"]);
  assert.deepEqual(urls(result.notRead), ["issuecomment-2", "pullrequestreview-4"]);
});

// The inventory rules, on raw data

const note = (a: Author, n: number, body = `n${n}`) => ({
  author: a,
  body,
  url: `${prUrl}#discussion_r${n}`,
  createdAt: at(n),
  editedAt: "",
});
const thread = (
  id: string,
  isResolved: boolean,
  comments: ReturnType<typeof note>[],
  resolvedBy = isResolved ? "rev" : "",
) => ({
  id,
  isResolved,
  resolvedBy,
  isOutdated: false,
  path: "a.ts",
  line: 1,
  comments,
});
const raw = (parts: Partial<Raw>): Raw => ({
  url: prUrl,
  viewer: "Me",
  threads: [],
  comments: [],
  reviews: [],
  ...parts,
});
const writers = { trust: "permission" as const, logins: new Set(["rev"]) };
const bots = new Set(["coderabbitai"]);
const me = human("me");
const rev = human("rev");

test("threads: open when the latest trusted comment is not yours, and unresolved or yours to follow", () => {
  const result = inventory(
    raw({
      threads: [
        thread("unresolved-new", false, [note(rev, 1)]),
        thread("answered", false, [note(rev, 2), note(me, 3)]),
        thread("answered-then-reply", false, [note(rev, 4), note(me, 5), note(rev, 6)]),
        thread("resolved-by-you-then-reply", true, [note(rev, 7), note(me, 8), note(rev, 9)]),
        thread("resolved-without-you", true, [note(rev, 10)]),
        thread("stranger-after-your-reply", false, [
          note(rev, 11),
          note(me, 12),
          note(human("x"), 13),
        ]),
        thread("bot-trusted", false, [note(bot("coderabbitai[bot]"), 14)]),
        thread("bot-untrusted", false, [note(bot("other"), 15)]),
      ],
    }),
    bots,
    writers,
  );
  assert.deepEqual(
    result.threads.map((item) => item.id),
    ["unresolved-new", "answered-then-reply", "resolved-by-you-then-reply", "bot-trusted"],
  );
  const followUp = result.threads[2];
  assert.deepEqual(
    followUp?.comments.map((item) => [item.author, item.yours]),
    [
      ["rev", false],
      ["me", true],
      ["rev", false],
    ],
  );
  assert.deepEqual(
    result.notRead.map((item) => item.author),
    ["x", "other"],
  );
});

test("an unresolved thread with only untrusted comments is not listed, and its comments are not read", () => {
  const result = inventory(
    raw({ threads: [thread("stranger", false, [note(human("x"), 1)])] }),
    bots,
    writers,
  );
  assert.deepEqual(result.threads, []);
  assert.deepEqual(
    result.notRead.map((item) => item.author),
    ["x"],
  );
});

const top = (a: Author, n: number, editedAt = "") => ({
  author: a,
  body: `c${n}`,
  url: `${prUrl}#issuecomment-${n}`,
  createdAt: at(n),
  editedAt,
});
const ledger = (entries: Record<string, Entry>) => new Map(Object.entries(entries));
const done = (seen = ""): Entry => ({ state: "done", seen });
const asked = (seen = ""): Entry => ({ state: "ask", seen });
const u = (n: number) => `${prUrl}#issuecomment-${n}`;

test("top-level items: a done entry keeps an item out until it is edited, and an untrusted edit is not read", () => {
  const stranger = human("x");
  const result = inventory(
    raw({
      comments: [
        top(rev, 1),
        top(rev, 2, at(20)),
        top(stranger, 3),
        top(stranger, 4, at(21)),
        top(rev, 5),
        top(me, 6),
      ],
      reviews: [
        {
          ...top(rev, 7),
          url: `${prUrl}#pullrequestreview-7`,
          state: "CHANGES_REQUESTED",
          canPush: true,
        },
        {
          ...top(rev, 8),
          body: "  ",
          url: `${prUrl}#pullrequestreview-8`,
          state: "APPROVED",
          canPush: true,
        },
      ],
    }),
    bots,
    writers,
    ledger({ [u(1)]: done(), [u(2)]: done(), [u(3)]: done(), [u(4)]: done() }),
  );
  assert.deepEqual(
    result.comments.map((item) => [item.url.split("#")[1], item.state, item.edited]),
    [
      ["issuecomment-2", undefined, true],
      ["issuecomment-5", undefined, undefined],
      ["pullrequestreview-7", "CHANGES_REQUESTED", undefined],
    ],
  );
  assert.deepEqual(result.notRead, [{ author: "x", url: u(4) }]);
  assert.deepEqual(result.asks, []);
});

test("an Ask on an untrusted item still waits after an edit, which is not read", () => {
  const stranger = human("x");
  const result = inventory(
    raw({ comments: [top(stranger, 1, at(20)), top(rev, 2, at(21))] }),
    bots,
    writers,
    ledger({ [u(1)]: asked(), [u(2)]: asked() }),
  );
  assert.deepEqual(result.asks, [{ kind: "top", url: u(1) }]);
  assert.deepEqual(result.notRead, [{ author: "x", url: u(1) }]);
  assert.deepEqual(
    result.comments.map((item) => [item.url, item.edited]),
    [[u(2), true]],
  );
});

test("a top-level Ask waits in asks, an untrusted author's included, until done", () => {
  const items = { comments: [top(rev, 1), top(human("x"), 2)] };
  const waiting = inventory(
    raw(items),
    bots,
    writers,
    ledger({ [u(1)]: asked(), [u(2)]: asked() }),
  );
  assert.deepEqual(waiting.comments, []);
  assert.deepEqual(waiting.notRead, []);
  assert.deepEqual(waiting.asks, [
    { kind: "top", url: u(1) },
    { kind: "top", url: u(2) },
  ]);

  const decided = inventory(raw(items), bots, writers, ledger({ [u(1)]: done(), [u(2)]: done() }));
  assert.deepEqual(decided.asks, []);
  assert.deepEqual(decided.comments, []);
});

test("a thread Ask waits in asks, resolved or not, and comes back flagged when a trusted author comments", () => {
  const question = note(rev, 1, "Intentional?");
  const seen = asked(question.url);
  const askFor = (isResolved: boolean) => ({
    kind: "thread" as const,
    id: "t",
    path: "a.ts",
    line: 1,
    isResolved,
    url: question.url,
  });
  const open = inventory(
    raw({ threads: [thread("t", false, [question])] }),
    bots,
    writers,
    ledger({ t: seen }),
  );
  assert.deepEqual(open.threads, []);
  assert.deepEqual(open.asks, [askFor(false)]);

  const resolved = inventory(
    raw({ threads: [thread("t", true, [question])] }),
    bots,
    writers,
    ledger({ t: seen }),
  );
  assert.deepEqual(resolved.threads, []);
  assert.deepEqual(resolved.asks, [askFor(true)]);

  const strangerOnly = [question, note(human("x"), 2)];
  const ignored = inventory(
    raw({ threads: [thread("t", false, strangerOnly)] }),
    bots,
    writers,
    ledger({ t: seen }),
  );
  assert.deepEqual(ignored.asks, [askFor(false)]);

  const again = inventory(
    raw({ threads: [thread("t", true, [question, note(rev, 3, "Still?")])] }),
    bots,
    writers,
    ledger({ t: seen }),
  );
  assert.deepEqual(again.asks, []);
  assert.deepEqual(
    again.threads.map((item) => [item.id, item.ask]),
    [["t", true]],
  );

  const closed = inventory(
    raw({ threads: [thread("t", true, [question])] }),
    bots,
    writers,
    ledger({ t: done(question.url) }),
  );
  assert.deepEqual(closed.asks, []);
  assert.deepEqual(closed.threads, []);
});

test("a thread you resolved without replying: back until done, then back on a follow-up", () => {
  const comments = [note(rev, 1), note(rev, 2)];
  const resolvedByYou = (list: ReturnType<typeof note>[]) =>
    raw({ threads: [thread("t", true, list, "Me")] });
  const ids = (entries: Record<string, Entry>, list = comments) =>
    inventory(resolvedByYou(list), bots, writers, ledger(entries)).threads.map((item) => item.id);

  assert.deepEqual(ids({}), ["t"]);
  assert.deepEqual(ids({ t: done(comments[1]?.url) }), []);
  assert.deepEqual(ids({ t: done(comments[1]?.url) }, [...comments, note(rev, 3)]), ["t"]);
  // A seen comment no longer among those read counts as unseen.
  assert.deepEqual(ids({ t: done(`${prUrl}#discussion_r99`) }), ["t"]);
});

test("an unresolved done thread lists only the untrusted comments after what the ledger saw", () => {
  const comments = [note(rev, 1), note(me, 2), note(bot("newbot"), 3)];
  const notRead = (list: ReturnType<typeof note>[]) =>
    inventory(
      raw({ threads: [thread("t", false, list)] }),
      bots,
      writers,
      ledger({ t: done(comments[2]?.url) }),
    ).notRead.map((item) => item.url);

  assert.deepEqual(notRead(comments), []);
  const later = note(human("x"), 4);
  assert.deepEqual(notRead([...comments, later]), [later.url]);
});

// The ledger, end to end through a scripted gh

const threadNode = (id: string, n: number, resolvedBy: string | null = null) => ({
  ...reviewThread(id, `t${n}`, n),
  isResolved: resolvedBy !== null,
  resolvedBy: resolvedBy === null ? null : { login: resolvedBy },
});
const commentNode = (login: string, n: number, lastEditedAt: string | null = null) => ({
  ...topLevel(login, n),
  lastEditedAt,
});

test("ask and done record what they saw, and the inventory reads it", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const gh = fakeGh({
    reviewThreads: [[threadNode("t1", 1), threadNode("t2", 2)]],
    comments: [[commentNode("rev", 3, at(9)), commentNode("rev", 4), commentNode("me", 5)]],
  });
  assert.deepEqual(await box.record("ask", ["t1", u(3)], gh), {
    exitCode: 0,
    stdout: "",
    stderr: "",
  });
  assert.equal((await box.record("done", ["t2"], gh)).exitCode, 0);
  assert.deepEqual(JSON.parse(readFileSync(box.ledgerPath, "utf8")), {
    items: {
      t1: { state: "ask", seen: `${prUrl}#discussion_r1` },
      [u(3)]: { state: "ask", seen: at(9) },
      t2: { state: "done", seen: `${prUrl}#discussion_r2` },
    },
  });
  const outcome = await box.run(gh);
  assert.equal(outcome.exitCode, 0, outcome.stderr);
  const result = JSON.parse(outcome.stdout);
  assert.deepEqual(urls(result.comments), ["issuecomment-4"]);
  assert.deepEqual(result.threads, []);
  assert.deepEqual(
    result.asks.map((item: { kind: string }) => item.kind),
    ["thread", "top"],
  );
});

test("an unknown key records nothing: exit 2 naming it", async (t) => {
  const box = sandbox(t);
  const gh = fakeGh({ reviewThreads: [[threadNode("t1", 1)]], comments: [[commentNode("me", 2)]] });
  const outcome = await box.record("done", ["t1", "t9", u(2)], gh);
  assert.equal(outcome.exitCode, 2);
  assert.match(outcome.stderr, /^t9: not a review thread id/m);
  assert.match(outcome.stderr, /issuecomment-2: not a review thread id/);
  assert.equal(existsSync(box.ledgerPath), false);
});

test("an invalid ledger: exit 1 naming the file", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  mkdirSync(join(box.ledgerPath, ".."), { recursive: true });
  for (const text of ["{", "[]", '{"items": {"t1": {"state": "maybe", "seen": ""}}}']) {
    writeFileSync(box.ledgerPath, text);
    const outcome = await box.run(fakeGh({}));
    assert.equal(outcome.exitCode, 1, text);
    assert.match(outcome.stderr, /7\.json: .*delete the file/, text);
  }
});

test("a relative XDG_STATE_HOME is ignored for ~/.local/state", async (t) => {
  const box = sandbox(t);
  const env = { home: box.home, xdgConfigHome: box.config, xdgStateHome: "state" };
  const outcome = await box.record(
    "done",
    ["t1"],
    fakeGh({ reviewThreads: [[threadNode("t1", 1)]] }),
    { env },
  );
  assert.equal(outcome.exitCode, 0, outcome.stderr);
  assert.ok(
    existsSync(join(box.home, ".local", "state", "babysit", "github.com", "o", "r", "7.json")),
  );
});

test("parseCommand reads the inventory and record forms", () => {
  assert.deepEqual(parseCommand([]), { kind: "inventory", pr: undefined });
  assert.deepEqual(parseCommand(["7"]), { kind: "inventory", pr: "7" });
  assert.deepEqual(parseCommand(["done", "7", "a", "b"]), {
    kind: "done",
    pr: "7",
    keys: ["a", "b"],
  });
});

// Output and I/O

test("realGh decodes a character split between two reads", async (t) => {
  const box = sandbox(t);
  const bytes = Buffer.from("\u{1F916} done");
  const writer = program(
    box.root,
    "split",
    [
      `const bytes = Buffer.from(${JSON.stringify(bytes.toString("base64"))}, "base64");`,
      "process.stdout.write(bytes.subarray(0, 2));",
      "setTimeout(() => process.stdout.write(bytes.subarray(2)), 100);",
    ].join("\n"),
  );
  const result = await realGh([], writer);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "\u{1F916} done");
});

test("realGh stops a call that does not answer in time: status 124", async (t) => {
  const box = sandbox(t);
  const hang = program(box.root, "hang", "setTimeout(() => {}, 60_000);");
  const result = await realGh(["api", "user"], hang, 200);
  assert.equal(result.status, 124);
  assert.match(result.stderr, /hang api user: no answer within 0\.2 s/);
});

test("the command prints an inventory larger than a pipe buffer whole", async (t) => {
  const box = sandbox(t);
  box.write({ bots: [], projects: { "~/repo": { bots: [] } } });
  const bin = join(box.root, "bin");
  mkdirSync(bin);
  const body = "x".repeat(100_000) + " end";
  program(
    bin,
    "gh",
    [
      "const args = process.argv.slice(2);",
      `const prUrl = ${JSON.stringify(prUrl)};`,
      `const body = ${JSON.stringify(body)};`,
      'if (args[0] === "pr") process.stdout.write(JSON.stringify({ url: prUrl }));',
      'else if (args[1] === "user") process.stdout.write("me\\n");',
      'else if (args[1] === "graphql") {',
      '  const query = args.find((arg) => arg.startsWith("query=")) ?? "";',
      '  const connection = ["reviewThreads", "comments", "reviews"].find((c) => query.includes(c + "(first: 100"));',
      '  const nodes = connection === "comments" ? [{ author: { __typename: "User", login: "rev" }, body, url: prUrl + "#issuecomment-1", createdAt: "1" }] : [];',
      "  process.stdout.write(JSON.stringify([{ data: { repository: { pullRequest: { [connection]: { nodes } } } } }]));",
      '} else if (args.some((arg) => arg.includes("/permission"))) process.stdout.write("write\\n");',
      'else { process.stderr.write("unexpected gh call"); process.exitCode = 1; }',
    ].join("\n"),
  );
  const result = spawnSync(process.execPath, [script], {
    cwd: box.repo,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      HOME: box.home,
      XDG_CONFIG_HOME: box.config,
      XDG_STATE_HOME: box.state,
      PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.comments[0].body, body);
});

// The command line

test("bad arguments: exit 2 with the usage", () => {
  for (const args of [["--help"], ["7", "8"], ["ask", "7"], ["done"], ["ask", "--pr", "7", "k"]]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, /usage: feedback\.ts/);
  }
});

test("importing the module runs nothing", () => {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `await import(${JSON.stringify(script)}); console.log("loaded")`],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "loaded\n");
});
