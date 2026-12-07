#!/usr/bin/env node
// Prints, as JSON, the review feedback on a pull request that waits for triage,
// from trusted authors only; other authors appear under `notRead`. Records what
// was decided in a local ledger, so decided items stay out of the inventory. The
// rules are in ../SKILL.md (Feedback inventory).
//
//   node feedback.ts [<pr number or URL>]
//   node feedback.ts ask <pr> <key>...     record open Asks
//   node feedback.ts done <pr> <key>...    record decided items
//
// A key is a review thread's id or a top-level item's URL, as the inventory
// prints them. Run it in a checkout of the pull request's repository. Exit codes:
// 0 done; 1 failed (one problem per line on stderr); 2 bad arguments; 3 no
// settings entry for this checkout (stdout holds what Setup needs). An
// unexpected error (a bug) is thrown with a stack trace.
//
// Notes:
// - Needs `gh` authenticated and network access, but only after the settings
//   are valid: invalid settings fail before any `gh` call.
// - A thread shows its last 50 comments.
// - Write access is the collaborator permission endpoint's `permission` field
//   being `admin` or `write`. GitHub documents that `maintain` reports as
//   `write` (reported, not verified: open until a repository with a maintainer
//   is at hand). Lookups run at most 8 at a time. A 404 from the lookup means no access. A 403 that says the viewer
//   lacks push access (verified with gh 2.106.0 for a pull request from a fork;
//   no gh version recorded for the public repository case) switches to the
//   reviews' authorCanPushToRepository, which needs no push access, and the
//   output's `trust` is "reviews". Any other failure of the lookup exits 1.
// - A gh call that runs for 2 minutes is stopped and fails.
// - The ledger holds one file per pull request under
//   $XDG_STATE_HOME/babysit (default ~/.local/state/babysit). An entry records
//   what it saw: a thread's last comment, a top-level item's last edit. A new
//   comment on a thread, or an edit of a top-level item, brings the item back;
//   an edit of a thread comment does not. Missing entries count as undecided,
//   so deleting the ledger only repeats triage. Writes replace the file
//   atomically; two writers at once can lose an entry, which only brings an item
//   back. Nothing deletes old ledgers.
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface GhResult {
  status: number;
  stdout: string;
  stderr: string;
}
export type Gh = (args: string[]) => Promise<GhResult>;
export interface Env {
  home: string;
  xdgConfigHome?: string | undefined;
  xdgStateHome?: string | undefined;
}
export interface Outcome {
  exitCode: 0 | 1 | 2 | 3;
  stdout: string;
  stderr: string;
}

// Review bots trusted everywhere when Setup creates the settings file. The
// logins are GitHub's, without the "[bot]" suffix.
export const defaultBots = [
  "chatgpt-codex-connector",
  "claude",
  "coderabbitai",
  "copilot-pull-request-reviewer",
  "cursor",
  "devin-ai-integration",
  "greptile-apps",
];

const botLogin = /^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/;

class Problems extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join("\n"));
    this.problems = problems;
  }
}

// Problems with the invocation itself, such as a key the pull request lacks.
class BadArguments extends Problems {}

// Logins compare without case and without the "[bot]" suffix.
const norm = (login: string) => login.toLowerCase().replace(/\[bot\]$/, "");

// Settings

type Settings =
  | { kind: "entry"; project: string; bots: Set<string> }
  | {
      kind: "none";
      settingsPath: string;
      project: string;
      // The top-level bots in effect here, or the defaults when there is no file.
      trusted: string[];
      // Set only when the settings file does not exist yet.
      defaults?: string[];
    };

// An XDG base directory: the variable when absolute (the specification says to
// ignore a relative one), else the default under the home directory.
const xdgDir = (value: string | undefined, home: string, fallback: string) =>
  value !== undefined && isAbsolute(value) ? value : join(home, fallback);

function settingsPath(env: Env): string {
  return join(xdgDir(env.xdgConfigHome, env.home, ".config"), "babysit", "settings.json");
}

// The main worktree of the checkout, so every worktree resolves to one project.
// A linked worktree's Git directory differs from the common one, which lies in
// the main worktree's .git. Any other checkout, including a submodule (whose Git
// directory lies under its superproject's), is its own top level.
function mainWorktree(cwd: string): string {
  const notRepository = new Problems([`${cwd}: not inside a Git repository`]);
  let lines: string[];
  try {
    lines = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).split("\n");
  } catch {
    throw notRepository;
  }
  const [top = "", gitDir = "", common = ""] = lines;
  if (top === "") throw notRepository;
  return realpathSync(gitDir === common ? top : dirname(common));
}

function normalizePath(path: string, home: string): string {
  const expanded = path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
  const absolute = resolve(expanded);
  return existsSync(absolute) ? realpathSync(absolute) : absolute;
}

function abbreviate(path: string, home: string): string {
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function botsProblems(where: string, value: unknown): string[] {
  if (!Array.isArray(value)) return [`${where}: "bots" must be an array of logins`];
  return value
    .filter((login) => typeof login !== "string" || !botLogin.test(login))
    .map((login) => `${where}: ${JSON.stringify(login)} is not a GitHub login`);
}

function keyProblems(where: string, value: Record<string, unknown>, keys: string[]): string[] {
  const problems = Object.keys(value)
    .filter((key) => !keys.includes(key))
    .map((key) => `${where}: unknown key "${key}"`);
  for (const key of keys) {
    if (!(key in value)) problems.push(`${where}: missing key "${key}"`);
  }
  return problems;
}

export function loadSettings(env: Env, cwd: string): Settings {
  const root = mainWorktree(cwd);
  const path = settingsPath(env);
  const project = abbreviate(root, env.home);
  if (!existsSync(path)) {
    return {
      kind: "none",
      settingsPath: path,
      project,
      trusted: defaultBots,
      defaults: defaultBots,
    };
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Problems([`${path}: cannot read (${(error as Error).message})`]);
  }
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch (error) {
    throw new Problems([`${path}: invalid JSON (${(error as Error).message})`]);
  }
  if (!isObject(settings)) throw new Problems([`${path}: must be a JSON object`]);
  const problems = keyProblems(path, settings, ["bots", "projects"]);
  if ("bots" in settings) problems.push(...botsProblems(path, settings["bots"]));
  const projects = settings["projects"];
  if ("projects" in settings && !isObject(projects)) {
    problems.push(`${path}: "projects" must be an object`);
  }
  if (problems.length > 0) throw new Problems(problems);
  const entries = projects as Record<string, unknown>;
  for (const key of Object.keys(entries)) {
    if (!(isAbsolute(key) || key === "~" || key.startsWith("~/"))) {
      problems.push(
        `${path}: the project key ${JSON.stringify(key)} must be absolute or start with ~`,
      );
    }
    const entry = entries[key];
    if (!isObject(entry)) {
      problems.push(`${key}: the entry must be an object`);
    } else {
      problems.push(
        ...keyProblems(key, entry, ["bots"]),
        ...("bots" in entry ? botsProblems(key, entry["bots"]) : []),
      );
    }
  }
  if (problems.length > 0) throw new Problems(problems);
  const topLevel = settings["bots"] as string[];
  const matches = Object.keys(entries).filter((key) => normalizePath(key, env.home) === root);
  if (matches.length === 0) return { kind: "none", settingsPath: path, project, trusted: topLevel };
  if (matches.length > 1) {
    const keys = matches.map((key) => JSON.stringify(key)).join(" and ");
    throw new Problems([`${path}: the keys ${keys} are the same checkout`]);
  }
  const key = matches[0] as string;
  const entry = entries[key] as Record<string, unknown>;
  const bots = [...topLevel, ...(entry["bots"] as string[])];
  return { kind: "entry", project: key, bots: new Set(bots.map(norm)) };
}

// What GitHub holds

export interface Author {
  login: string;
  bot: boolean;
}
interface RawComment {
  author: Author;
  body: string;
  url: string;
  createdAt: string;
  // When the body was last edited, or "" if never.
  editedAt: string;
}
interface RawThread {
  id: string;
  isResolved: boolean;
  // Who resolved it, or "" if it is unresolved.
  resolvedBy: string;
  isOutdated: boolean;
  path: string;
  line: number | null;
  comments: RawComment[];
}
interface RawReview extends RawComment {
  state: string;
  // Whether the review's author can push to the repository.
  canPush: boolean;
}
export interface Raw {
  url: string;
  viewer: string;
  threads: RawThread[];
  comments: RawComment[];
  reviews: RawReview[];
}

interface GraphAuthor {
  __typename?: string;
  login?: string;
}
interface GraphComment {
  author: GraphAuthor | null;
  body: string;
  url: string;
  createdAt?: string;
  submittedAt?: string | null;
  lastEditedAt?: string | null;
  state?: string;
  authorCanPushToRepository?: boolean;
}

const comment = (node: GraphComment): RawComment => ({
  author: {
    login: node.author?.login ?? "ghost",
    bot: node.author?.__typename === "Bot",
  },
  body: node.body,
  url: node.url,
  createdAt: node.createdAt ?? node.submittedAt ?? "",
  editedAt: node.lastEditedAt ?? "",
});

const pageInfo = "pageInfo { hasNextPage endCursor }";
const authorFields = "author { __typename login }";
const queries = {
  reviewThreads: `nodes { id isResolved resolvedBy { login } isOutdated path line comments(last: 50) { nodes { ${authorFields} body url createdAt } } }`,
  comments: `nodes { ${authorFields} body url createdAt lastEditedAt }`,
  reviews: `nodes { ${authorFields} body url submittedAt lastEditedAt state authorCanPushToRepository }`,
};
type Connection = keyof typeof queries;

function query(connection: Connection): string {
  return `query($owner: String!, $repo: String!, $pr: Int!, $endCursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $pr) {
      ${connection}(first: 100, after: $endCursor) { ${pageInfo} ${queries[connection]} }
    }
  }
}`;
}

// gh's output is not what was asked for: say so, naming what was read.
const notJson = (what: string) => new Problems([`${what}: output is not JSON`]);
const unexpected = (connection: string) =>
  new Problems([`gh api graphql (${connection}): unexpected response`]);

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw notJson(what);
  }
}

// Maps a response whose shape is wrong (a TypeError while reading it) to a problem.
function shaped<T>(connection: string, map: () => T): T {
  try {
    return map();
  } catch (error) {
    if (error instanceof TypeError) throw unexpected(connection);
    throw error;
  }
}

async function call(gh: Gh, args: string[]): Promise<string> {
  const result = await gh(args);
  if (result.status !== 0) {
    const reason = result.stderr.trim() || `exit ${result.status}`;
    throw new Problems([`gh ${args.slice(0, 2).join(" ")} failed: ${reason}`]);
  }
  return result.stdout;
}

interface Target {
  url: string;
  host: string;
  owner: string;
  repo: string;
  number: number;
}

async function target(gh: Gh, pr: string | undefined): Promise<Target> {
  const args = ["pr", "view", ...(pr === undefined ? [] : [pr]), "--json", "url"];
  const parsed = parseJson(await call(gh, args), "gh pr view");
  const url = isObject(parsed) && typeof parsed["url"] === "string" ? parsed["url"] : "";
  const match = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(url);
  if (!match) throw new Problems([`unexpected pull request URL: ${url}`]);
  const [, host, owner, repo, number] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  return { url, host, owner, repo, number: Number(number) };
}

const hostArgs = (t: Target) => (t.host === "github.com" ? [] : ["--hostname", t.host]);

type Page = {
  data?: {
    repository?: { pullRequest?: Record<string, { nodes?: unknown } | null> | null } | null;
  } | null;
};

async function nodes(gh: Gh, t: Target, connection: Connection): Promise<unknown[]> {
  const stdout = await call(gh, [
    "api",
    "graphql",
    ...hostArgs(t),
    "--paginate",
    "--slurp",
    "-f",
    `query=${query(connection)}`,
    "-f",
    `owner=${t.owner}`,
    "-f",
    `repo=${t.repo}`,
    "-F",
    `pr=${t.number}`,
  ]);
  const pages = parseJson(stdout, `gh api graphql (${connection})`);
  if (!Array.isArray(pages)) throw unexpected(connection);
  return (pages as Array<Page | null>).flatMap((page) => {
    const list = page?.data?.repository?.pullRequest?.[connection]?.nodes;
    if (!Array.isArray(list)) throw unexpected(connection);
    return list as unknown[];
  });
}

export async function fetchRaw(
  gh: Gh,
  pr: string | undefined,
): Promise<{ raw: Raw; target: Target }> {
  const t = await target(gh, pr);
  const viewer = (await call(gh, ["api", "user", ...hostArgs(t), "--jq", ".login"])).trim();
  const [threads, comments, reviews] = await Promise.all([
    nodes(gh, t, "reviewThreads"),
    nodes(gh, t, "comments"),
    nodes(gh, t, "reviews"),
  ]);
  type GraphThread = Omit<RawThread, "comments" | "resolvedBy"> & {
    resolvedBy: { login: string } | null;
    comments: { nodes: GraphComment[] };
  };
  return {
    target: t,
    raw: {
      url: t.url,
      viewer,
      threads: shaped("reviewThreads", () =>
        (threads as GraphThread[]).map((thread) => ({
          id: thread.id,
          isResolved: thread.isResolved,
          resolvedBy: thread.resolvedBy?.login ?? "",
          isOutdated: thread.isOutdated,
          path: thread.path,
          line: thread.line,
          comments: thread.comments.nodes.map(comment),
        })),
      ),
      comments: shaped("comments", () => (comments as GraphComment[]).map(comment)),
      reviews: shaped("reviews", () =>
        (reviews as GraphComment[]).map((node) => ({
          ...comment(node),
          state: node.state ?? "",
          canPush: node.authorCanPushToRepository === true,
        })),
      ),
    },
  };
}

// Humans other than the viewer, whose write access decides whether they count.
export function humans(raw: Raw): string[] {
  const all = [
    ...raw.threads.flatMap((thread) => thread.comments),
    ...raw.comments,
    ...raw.reviews,
  ];
  const logins = all
    .filter((item) => !item.author.bot && norm(item.author.login) !== norm(raw.viewer))
    .map((item) => item.author.login);
  return [...new Set(logins)].toSorted();
}

// The logins with write access. When the viewer may not read permissions
// (GitHub answers 403 without push access to the base repository, as for a pull
// request from a fork), only review authors can be judged, by their reviews'
// authorCanPushToRepository: an author of top-level comments alone is not read.
export interface Writers {
  trust: "permission" | "reviews";
  logins: Set<string>;
}

const forbidden = Symbol("forbidden");
const lookupLimit = 8;

// `work` over `items`, at most `limit` at a time, results in order.
async function mapLimited<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function writers(gh: Gh, t: Target, raw: Raw): Promise<Writers> {
  const logins = humans(raw);
  const results = await mapLimited(logins, lookupLimit, async (login) => {
    if (login === "ghost") return undefined;
    const args = [
      "api",
      ...hostArgs(t),
      `repos/${t.owner}/${t.repo}/collaborators/${login}/permission`,
      "--jq",
      ".permission",
    ];
    const result = await gh(args);
    if (result.status !== 0) {
      if (/HTTP 404/.test(result.stderr)) return undefined;
      // Only the push-access refusal switches trust; a rate limit is a failure.
      if (/HTTP 403/.test(result.stderr) && /push access/i.test(result.stderr)) return forbidden;
      throw new Problems([`gh api (permission of ${login}) failed: ${result.stderr.trim()}`]);
    }
    return ["admin", "write"].includes(result.stdout.trim()) ? norm(login) : undefined;
  });
  if (results.includes(forbidden)) {
    const pushers = raw.reviews.filter((review) => review.canPush && !review.author.bot);
    return {
      trust: "reviews",
      logins: new Set(pushers.map((review) => norm(review.author.login))),
    };
  }
  const allowed = results.filter((login): login is string => typeof login === "string");
  return { trust: "permission", logins: new Set(allowed) };
}

// The ledger

export interface Entry {
  state: "ask" | "done";
  // What the entry saw: a thread's last comment URL, a top-level item's editedAt.
  seen: string;
}
export type Ledger = Map<string, Entry>;

function stateRoot(env: Env): string {
  return join(xdgDir(env.xdgStateHome, env.home, join(".local", "state")), "babysit");
}

function ledgerPath(env: Env, t: Target): string {
  const [owner, repo] = [t.owner.toLowerCase(), t.repo.toLowerCase()];
  return join(stateRoot(env), t.host.toLowerCase(), owner, repo, `${t.number}.json`);
}

export function loadLedger(path: string): Ledger {
  if (!existsSync(path)) return new Map();
  const invalid = (why: string) =>
    new Problems([`${path}: ${why}; delete the file to triage this pull request afresh`]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw invalid(`unreadable ledger (${(error as Error).message})`);
  }
  const items = isObject(parsed) ? parsed["items"] : undefined;
  if (!isObject(items)) throw invalid('the ledger must be {"items": {...}}');
  const ledger: Ledger = new Map();
  for (const [key, entry] of Object.entries(items)) {
    if (
      !isObject(entry) ||
      (entry["state"] !== "ask" && entry["state"] !== "done") ||
      typeof entry["seen"] !== "string"
    ) {
      throw invalid(
        `the entry ${JSON.stringify(key)} must be {"state": "ask" or "done", "seen": "..."}`,
      );
    }
    ledger.set(key, { state: entry["state"], seen: entry["seen"] });
  }
  return ledger;
}

function saveLedger(path: string, ledger: Ledger): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, json({ items: Object.fromEntries(ledger) }));
  renameSync(temporary, path);
}

// The inventory

export interface Inventory {
  pr: string;
  viewer: string;
  trust: Writers["trust"];
  // `ask` marks a thread with an open Ask that trusted authors commented on since.
  threads: Array<{
    id: string;
    path: string;
    line: number | null;
    isResolved: boolean;
    isOutdated: boolean;
    ask?: true;
    comments: Array<{
      author: string;
      yours: boolean;
      body: string;
      url: string;
      createdAt: string;
    }>;
  }>;
  // `edited` marks an item edited since it was recorded in the ledger.
  comments: Array<{
    kind: "comment" | "review";
    author: string;
    bot: boolean;
    state?: string;
    edited?: true;
    body: string;
    url: string;
    createdAt: string;
  }>;
  // Open Asks: waiting for the user's decision, so not in threads or comments.
  // A thread Ask's `url` is the thread's first comment.
  asks: Array<
    | {
        kind: "thread";
        id: string;
        path: string;
        line: number | null;
        isResolved: boolean;
        url: string;
      }
    | { kind: "top"; url: string }
  >;
  notRead: Array<{ author: string; url: string }>;
}

export function inventory(
  raw: Raw,
  bots: Set<string>,
  access: Writers,
  ledger: Ledger = new Map(),
): Inventory {
  const viewer = norm(raw.viewer);
  const yours = (a: Author) => norm(a.login) === viewer;
  const trusted = (a: Author) =>
    yours(a) || (a.bot ? bots.has(norm(a.login)) : access.logins.has(norm(a.login)));
  const notRead: Inventory["notRead"] = [];
  const skip = (item: RawComment) => notRead.push({ author: item.author.login, url: item.url });

  const threads: Inventory["threads"] = [];
  const asks: Inventory["asks"] = [];
  for (const thread of raw.threads) {
    // New comments are the trusted ones after your last reply and after what the
    // ledger saw. A seen comment no longer among the last 50 counts as unseen.
    const entry = ledger.get(thread.id);
    const lastReply = thread.comments.findLastIndex((item) => yours(item.author));
    const seen = entry ? thread.comments.findIndex((item) => item.url === entry.seen) : -1;
    const fresh = thread.comments
      .slice(Math.max(lastReply, seen) + 1)
      .some((item) => trusted(item.author) && !yours(item.author));
    const involved = lastReply >= 0 || norm(thread.resolvedBy) === viewer || entry !== undefined;
    const open = fresh && (!thread.isResolved || involved);
    // Untrusted comments the ledger saw are not listed again, as for top-level items.
    if (open || !thread.isResolved) {
      thread.comments
        .slice(seen + 1)
        .filter((item) => !trusted(item.author))
        .forEach(skip);
    }
    const ask = entry?.state === "ask";
    if (ask && !open) {
      asks.push({
        kind: "thread",
        id: thread.id,
        path: thread.path,
        line: thread.line,
        isResolved: thread.isResolved,
        url: thread.comments[0]?.url ?? "",
      });
    }
    if (!open) continue;
    threads.push({
      id: thread.id,
      path: thread.path,
      line: thread.line,
      isResolved: thread.isResolved,
      isOutdated: thread.isOutdated,
      ...(ask ? { ask: true as const } : {}),
      comments: thread.comments
        .filter((item) => trusted(item.author))
        .map((item) => ({
          author: item.author.login,
          yours: yours(item.author),
          body: item.body,
          url: item.url,
          createdAt: item.createdAt,
        })),
    });
  }

  // A recorded top-level item stays out until it is edited. An untrusted
  // author's item was taken up on the user's word, which does not cover an edit,
  // so an edited one is listed as not read, and an Ask on it still waits.
  const comments: Inventory["comments"] = [];
  for (const item of topItems(raw)) {
    if (yours(item.author)) continue;
    const entry = ledger.get(item.url);
    const edited = entry !== undefined && entry.seen !== item.editedAt;
    const isTrusted = trusted(item.author);
    if (entry?.state === "ask" && !(edited && isTrusted)) asks.push({ kind: "top", url: item.url });
    if (!isTrusted) {
      if (entry === undefined || edited) skip(item);
      continue;
    }
    if (entry !== undefined && !edited) continue;
    comments.push({
      kind: item.kind,
      author: item.author.login,
      bot: item.author.bot,
      ...("state" in item ? { state: item.state } : {}),
      ...(edited ? { edited: true as const } : {}),
      body: item.body,
      url: item.url,
      createdAt: item.createdAt,
    });
  }
  return { pr: raw.url, viewer: raw.viewer, trust: access.trust, threads, comments, asks, notRead };
}

// Top-level comments and non-empty review bodies, oldest first.
function topItems(raw: Raw) {
  return [
    ...raw.comments.map((item) => ({ ...item, kind: "comment" as const })),
    ...raw.reviews
      .filter((item) => item.body.trim() !== "")
      .map((item) => ({ ...item, kind: "review" as const })),
  ].toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
}

// What a ledger entry for `key` sees now, or undefined if the pull request has
// no such review thread or top-level item of someone else's.
export function seenNow(raw: Raw, key: string): string | undefined {
  const thread = raw.threads.find((item) => item.id === key);
  if (thread) return thread.comments.at(-1)?.url ?? "";
  const item = topItems(raw).find((top) => top.url === key);
  return item && norm(item.author.login) !== norm(raw.viewer) ? item.editedAt : undefined;
}

// Bot authors on the pull request that are not trusted yet, for Setup.
export function botsSeen(raw: Raw, bots: Set<string>): string[] {
  const all = [
    ...raw.threads.flatMap((thread) => thread.comments),
    ...raw.comments,
    ...raw.reviews,
  ];
  const seen = all.filter((item) => item.author.bot).map((item) => norm(item.author.login));
  return [...new Set(seen)].filter((login) => !bots.has(login)).toSorted();
}

// The command

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export type Command =
  | { kind: "inventory"; pr: string | undefined }
  | { kind: "ask" | "done"; pr: string; keys: string[] };

export const usage = `usage: feedback.ts [<pr number or URL>]
       feedback.ts ask|done <pr number or URL> <key>...`;

// The command for the arguments, or undefined when they are bad.
export function parseCommand(args: string[]): Command | undefined {
  if (args.some((arg) => arg.startsWith("-"))) return undefined;
  const [first, pr, ...keys] = args;
  if (first === "ask" || first === "done") {
    return pr === undefined || keys.length === 0 ? undefined : { kind: first, pr, keys };
  }
  return args.length > 1 ? undefined : { kind: "inventory", pr: first };
}

export async function run(
  command: Command,
  options: { gh: Gh; env: Env; cwd: string },
): Promise<Outcome> {
  try {
    return command.kind === "inventory"
      ? await inventoryCommand(command.pr, options)
      : await record(command, options.gh, options.env);
  } catch (error) {
    if (!(error instanceof Problems)) throw error;
    return {
      exitCode: error instanceof BadArguments ? 2 : 1,
      stdout: "",
      stderr: `${error.problems.join("\n")}\n`,
    };
  }
}

async function inventoryCommand(
  pr: string | undefined,
  options: { gh: Gh; env: Env; cwd: string },
): Promise<Outcome> {
  const settings = loadSettings(options.env, options.cwd);
  const { raw, target: t } = await fetchRaw(options.gh, pr);
  if (settings.kind === "none") {
    const setup = {
      settingsPath: settings.settingsPath,
      project: settings.project,
      ...(settings.defaults ? { defaultBots: settings.defaults } : {}),
      botsSeen: botsSeen(raw, new Set(settings.trusted.map(norm))),
    };
    return { exitCode: 3, stdout: json(setup), stderr: "" };
  }
  const ledger = loadLedger(ledgerPath(options.env, t));
  const writerSet = await writers(options.gh, t, raw);
  return {
    exitCode: 0,
    stdout: json(inventory(raw, settings.bots, writerSet, ledger)),
    stderr: "",
  };
}

// Records every key, or none if any is unknown.
async function record(
  command: Extract<Command, { kind: "ask" | "done" }>,
  gh: Gh,
  env: Env,
): Promise<Outcome> {
  const { raw, target: t } = await fetchRaw(gh, command.pr);
  const path = ledgerPath(env, t);
  const ledger = loadLedger(path);
  const unknown: string[] = [];
  for (const key of command.keys) {
    const seen = seenNow(raw, key);
    if (seen === undefined)
      unknown.push(`${key}: not a review thread id or top-level item URL of ${t.url}`);
    else ledger.set(key, { state: command.kind, seen });
  }
  if (unknown.length > 0) throw new BadArguments(unknown);
  saveLedger(path, ledger);
  return { exitCode: 0, stdout: "", stderr: "" };
}

// Runs gh (or `program`, for tests), stopping it after `timeoutMs` with status
// 124. Output is collected as bytes and decoded once, so a character split
// between two reads stays whole.
const decode = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8");

export function realGh(args: string[], program = "gh", timeoutMs = 120_000): Promise<GhResult> {
  return new Promise((done) => {
    const child = spawn(program, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ status: 127, stdout: decode(out), stderr: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done(
        timedOut
          ? {
              status: 124,
              stdout: decode(out),
              stderr: `${program} ${args.join(" ")}: no answer within ${timeoutMs / 1000} s`,
            }
          : { status: code ?? 1, stdout: decode(out), stderr: decode(err) },
      );
    });
  });
}

if (import.meta.main) {
  const command = parseCommand(process.argv.slice(2));
  if (command === undefined) {
    console.error(usage);
    process.exitCode = 2;
  } else {
    const outcome = await run(command, {
      gh: realGh,
      env: {
        home: homedir(),
        xdgConfigHome: process.env["XDG_CONFIG_HOME"],
        xdgStateHome: process.env["XDG_STATE_HOME"],
      },
      cwd: process.cwd(),
    });
    // The exit code is set, not forced, so a large stdout written to a pipe is flushed.
    process.stdout.write(outcome.stdout);
    process.stderr.write(outcome.stderr);
    process.exitCode = outcome.exitCode;
  }
}
