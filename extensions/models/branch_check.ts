/**
 * @puddleworks/branch-check — GitHub branch and delivery verification
 *
 * For one branch on one GitHub repo, report whether it exists, its head SHA,
 * commits ahead of and behind the default branch, the pull request from it
 * with its state and merge commit, the CI result on its head, and, given a
 * claimed SHA, whether it matches the head and is in the default branch.
 *
 * Output: one answer for the branch when it is on the remote or a pull
 * request came from it, with one line of text per fact, which the recipe
 * shows. Several pull requests from the branch: the open one, else the latest
 * merged, else the latest closed. Branch deleted but a pull request came from
 * it: the CI result and the claimed-SHA match use the pull request's last
 * head commit, labelled as that, and there are no ahead or behind counts. CI:
 * failed if any check run or status failed, was cancelled or timed out;
 * pending if any is still running; passed if all finished and passed (skipped
 * and neutral count as passed); none if there are none. No answer when the
 * branch is not on the remote and no pull request came from it. A repo that
 * does not exist or cannot be read fails the run with that message.
 *
 * It only reads: every call is a `gh api` GET with gh's own sign-in.
 *
 * Out of scope:
 * - Restoring or pushing branches (see #124)
 * - Listing or comparing all branches in a repo (see #109)
 * - Local working tree state, stashes and worktrees
 * - Release and registry status (see #99)
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  DEFAULT_TIMEOUT_MS,
  type Gh,
  type GhResult,
  makeRealGh,
} from "./_lib/gh.ts";

/** Settings fixed once per model instance by the builder: none. */
export const GlobalArgsSchema = z.object({});
/** The settings, as the run method receives them. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `run` — one per specification input. */
export const RunArgsSchema = z.object({
  repo: z.string().min(1).describe(
    "The GitHub repo, as owner/name (puddle-works/builder-workbench)",
  ),
  branch: z.string().min(1).describe(
    "The branch name on that repo (orb-setup)",
  ),
  claimedSha: z.string().default("").describe(
    "A commit SHA someone claims is the branch head or was delivered: full, or short with at least 7 hex characters; empty to skip the claim check",
  ),
});
/** The inputs of one run. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** The pull request whose head is the branch. */
export const PullRequestSchema = z.object({
  number: z.number().int(),
  state: z.enum(["open", "closed", "merged"]),
  /** The merge commit, only for a merged pull request. */
  mergeCommit: z.string().nullable(),
  url: z.string(),
  /** The pull request's last head commit. */
  headSha: z.string().nullable(),
});
/** The pull request part of an answer. */
export type PullRequest = z.infer<typeof PullRequestSchema>;

/** The one answer for a branch. */
export const BranchAnswerSchema = z.object({
  repo: z.string(),
  branch: z.string(),
  defaultBranch: z.string(),
  /** Whether the branch is on the remote now. */
  exists: z.boolean(),
  /** The branch's head, or with the branch gone the pull request's last head. */
  headSha: z.string().nullable(),
  /** Where `headSha` came from. */
  headSource: z.enum(["branch", "pr-last-head"]).nullable(),
  /**
   * Commits on the branch that the default branch lacks; null with the branch
   * gone or with no history in common.
   */
  ahead: z.number().int().nullable(),
  /** Commits on the default branch that the branch lacks; null with the branch gone. */
  behind: z.number().int().nullable(),
  pullRequest: PullRequestSchema.nullable(),
  /** The CI result on `headSha`; null when there is no head to check. */
  ci: z.object({
    sha: z.string(),
    result: z.enum(["passed", "failed", "pending", "none"]),
  }).nullable(),
  /** The claimed SHA's check; null when no SHA was claimed. */
  claim: z.object({
    sha: z.string(),
    matchesHead: z.boolean().nullable(),
    inDefaultBranch: z.union([z.boolean(), z.literal("not-found")]),
  }).nullable(),
  /** One line per fact, the recipe's answer. */
  text: z.string(),
});
/** The one answer for a branch. */
export type BranchAnswer = z.infer<typeof BranchAnswerSchema>;

/**
 * One run's result: at most one answer, none when the branch is not on the
 * remote and no pull request came from it.
 */
export const ResultSchema = z.object({
  args: RunArgsSchema,
  items: z.array(BranchAnswerSchema),
  ranAt: z.iso.datetime(),
});
/** One run's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

/** What `run` reaches the world through. Tests pass a fake gh. */
export interface Deps {
  gh: Gh;
}

// ------------------------------------------------------------------ inputs

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{7,40}$/;

/** Whether git would take this as a branch name (git check-ref-format). */
function validBranch(b: string): boolean {
  if (b.length === 0 || b.length > 255 || b === "@") return false;
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(b)) return false;
  if (b.includes("..") || b.includes("@{") || b.includes("//")) return false;
  if (b.startsWith("-") || b.startsWith("/") || b.endsWith("/")) return false;
  if (b.endsWith(".") || b.endsWith(".lock")) return false;
  return b.split("/").every((part) =>
    !part.startsWith(".") && !part.endsWith(".lock")
  );
}

/** Encodes a ref for a URL path, keeping its slashes. */
function refPath(ref: string): string {
  return ref.split("/").map(encodeURIComponent).join("/");
}

// --------------------------------------------------------------------- gh

/** A failed gh call, with its HTTP status when gh printed one. */
class GhFailure extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly reason = "",
  ) {
    super(message);
  }
}

function httpStatus(r: GhResult): number | null {
  const m = r.stderr.match(/\(HTTP (\d{3})\)/);
  return m ? Number(m[1]) : null;
}

function firstLine(text: string): string {
  return text.trim().split("\n").map((l) => l.trim()).filter(Boolean)[0] ??
    "";
}

/** Runs one `gh api` GET and parses its JSON, or throws a GhFailure. */
async function api(gh: Gh, path: string, paginate = false): Promise<unknown> {
  const args = paginate
    ? ["api", "--paginate", "--slurp", path]
    : ["api", path];
  const r = await gh(args);
  const shown = `gh api ${path}`;
  if (r.timedOut) {
    throw new GhFailure(
      `${shown} took longer than ${DEFAULT_TIMEOUT_MS / 1000} s.`,
      null,
    );
  }
  if (r.code === null) {
    throw new GhFailure(firstLine(r.stderr) || `${shown} did not run.`, null);
  }
  if (r.code !== 0) {
    throw new GhFailure(
      `${shown} failed: ${firstLine(r.stderr) || `exit code ${r.code}`}`,
      httpStatus(r),
      firstLine(r.stderr),
    );
  }
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new GhFailure(`${shown} did not answer with JSON.`, null);
  }
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Error(`gh api ${what} did not answer with the object expected.`);
  }
  return v as Record<string, unknown>;
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string" || v === "") {
    throw new Error(`gh api ${what} did not answer with the value expected.`);
  }
  return v;
}

/** The pages of a --slurp answer, flattened, each page's list taken by `pick`. */
function pages(
  v: unknown,
  what: string,
  pick: (page: unknown) => unknown,
): Record<string, unknown>[] {
  if (!Array.isArray(v)) {
    throw new Error(`gh api ${what} did not answer with pages.`);
  }
  return v.flatMap((page) => {
    const list = pick(page);
    if (!Array.isArray(list)) {
      throw new Error(`gh api ${what} did not answer with a list.`);
    }
    return list.map((x) => obj(x, what));
  });
}

// ---------------------------------------------------------------- choices

/** The open pull request, else the latest merged, else the latest closed. */
function choosePr(prs: Record<string, unknown>[]): PullRequest | null {
  const time = (p: Record<string, unknown>, k: string) =>
    typeof p[k] === "string" ? Date.parse(p[k] as string) || 0 : 0;
  const latest = (list: Record<string, unknown>[], k: string) =>
    list.reduce<Record<string, unknown> | null>(
      (best, p) => (!best || time(p, k) > time(best, k) ? p : best),
      null,
    );
  const open = prs.filter((p) => p.state === "open");
  const merged = prs.filter((p) => p.state !== "open" && p.merged_at);
  const closed = prs.filter((p) => p.state !== "open" && !p.merged_at);
  const p = latest(open, "created_at") ?? latest(merged, "merged_at") ??
    latest(closed, "closed_at");
  if (!p) return null;
  const state = p.state === "open" ? "open" : p.merged_at ? "merged" : "closed";
  const head = typeof p.head === "object" && p.head !== null
    ? p.head as Record<string, unknown>
    : {};
  return {
    number: Number(p.number),
    state,
    mergeCommit: state === "merged" && typeof p.merge_commit_sha === "string"
      ? p.merge_commit_sha
      : null,
    url: String(p.html_url ?? ""),
    headSha: typeof head.sha === "string" ? head.sha : null,
  };
}

const FAILED_RUN = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "startup_failure",
]);
const PASSED_RUN = new Set(["success", "skipped", "neutral"]);

/** The CI result from check runs and commit statuses, as agreed. */
function ciResult(
  runs: Record<string, unknown>[],
  statuses: Record<string, unknown>[],
): "passed" | "failed" | "pending" | "none" {
  if (runs.length === 0 && statuses.length === 0) return "none";
  const failed =
    runs.some((r) =>
      r.status === "completed" && FAILED_RUN.has(String(r.conclusion))
    ) || statuses.some((s) => s.state === "failure" || s.state === "error");
  if (failed) return "failed";
  const passed =
    runs.every((r) =>
      r.status === "completed" && PASSED_RUN.has(String(r.conclusion))
    ) && statuses.every((s) => s.state === "success");
  return passed ? "passed" : "pending";
}

// -------------------------------------------------------------------- text

const short = (sha: string) => sha.slice(0, 7);

function describe(a: Omit<BranchAnswer, "text">): string {
  const pr = a.pullRequest;
  const lines = [
    a.exists
      ? `${a.branch} on ${a.repo}: head ${short(a.headSha ?? "")}.`
      : `${a.branch} on ${a.repo}: not on the remote.`,
  ];
  if (a.exists) {
    lines.push(
      a.ahead === null
        ? `Against ${a.defaultBranch}: no history in common.`
        : `Against ${a.defaultBranch}: ${a.ahead} ahead, ${a.behind} behind.`,
    );
  }
  lines.push(
    !pr
      ? "PR: none."
      : pr.state === "merged"
      ? `PR #${pr.number}: merged as ${
        short(pr.mergeCommit ?? "")
      } (${pr.url}).`
      : pr.state === "open"
      ? `PR #${pr.number}: open (${pr.url}).`
      : `PR #${pr.number}: closed without merging (${pr.url}).`,
  );
  const fromPr = a.headSource === "pr-last-head" && pr;
  const headName = fromPr ? `PR #${pr.number}'s last head` : "the head";
  if (a.ci) {
    lines.push(
      fromPr
        ? `CI on ${headName} ${short(a.ci.sha)}: ${a.ci.result}.`
        : `CI on ${short(a.ci.sha)}: ${a.ci.result}.`,
    );
  }
  if (a.claim) {
    const c = a.claim;
    const match = c.matchesHead === null
      ? "no head to match"
      : c.matchesHead
      ? `matches ${headName}`
      : `doesn't match ${headName} ${short(a.headSha ?? "")}`;
    const inDefault = c.inDefaultBranch === "not-found"
      ? "not found in the repo"
      : c.inDefaultBranch
      ? `in ${a.defaultBranch}`
      : `not in ${a.defaultBranch}`;
    lines.push(`Claimed ${short(c.sha)}: ${match}; ${inDefault}.`);
  }
  return lines.join("\n");
}

// --------------------------------------------------------------------- run

/**
 * For one branch on one GitHub repo, report whether it exists, its head SHA,
 * commits ahead of and behind the default branch, the pull request from it
 * with its state and merge commit, the CI result on its head, and, given a
 * claimed SHA, whether it matches the head and is in the default branch.
 *
 * Returns no answer when the branch is not on the remote and no pull request
 * came from it. Throws, with a message for the person, on a bad input, a repo
 * that can't be read, or any gh call that fails.
 */
export async function run(
  args: RunArgs,
  _settings: GlobalArgs,
  deps: Deps = { gh: makeRealGh() },
): Promise<BranchAnswer[]> {
  const repo = args.repo.trim();
  const branch = args.branch.trim();
  const claimed = args.claimedSha.trim().toLowerCase();
  const [owner, name] = repo.split("/");
  if (!REPO.test(repo) || name === "." || name === "..") {
    throw new Error(
      `"${repo}" isn't a GitHub repo: give it as owner/name, such as puddle-works/builder-workbench.`,
    );
  }
  if (!validBranch(branch)) {
    throw new Error(`"${branch}" isn't a valid branch name.`);
  }
  if (claimed !== "" && !SHA.test(claimed)) {
    throw new Error(
      `The claimed SHA "${claimed}" must be 7 to 40 hex characters.`,
    );
  }
  const gh = deps.gh;
  const base = `repos/${repo}`;

  let info: Record<string, unknown>;
  try {
    info = obj(await api(gh, base), base);
  } catch (e) {
    if (e instanceof GhFailure && (e.status === 404 || e.status === 403)) {
      // Keep gh's reason: a rate limit or an SSO block is a 403 too.
      throw new Error(
        `Can't read ${repo}: it doesn't exist or this gh login can't see it.` +
          (e.reason ? ` (${e.reason})` : ""),
      );
    }
    throw e;
  }
  const defaultBranch = str(info.default_branch, `${base} default_branch`);

  const branchPath = `${base}/branches/${refPath(branch)}`;
  const pullsPath = `${base}/pulls?head=${
    encodeURIComponent(`${owner}:${branch}`)
  }&state=all&per_page=100`;
  const [branchInfo, pullPages] = await Promise.all([
    api(gh, branchPath).catch((e) => {
      if (e instanceof GhFailure && e.status === 404) return null;
      throw e;
    }),
    api(gh, pullsPath, true),
  ]);
  const pullRequest = choosePr(pages(pullPages, pullsPath, (p) => p));
  // GitHub answers a renamed branch's old name with the new branch: that
  // name is not on the remote.
  const exists = branchInfo !== null &&
    obj(branchInfo, branchPath).name === branch;
  if (!exists && !pullRequest) return [];

  const branchHead = exists
    ? str(
      obj(obj(branchInfo, branchPath).commit, branchPath).sha,
      `${branchPath} sha`,
    )
    : null;
  const headSha = branchHead ?? pullRequest?.headSha ?? null;
  const headSource = branchHead
    ? "branch" as const
    : headSha
    ? "pr-last-head" as const
    : null;

  const comparePath = `${base}/compare/${refPath(defaultBranch)}...${
    refPath(branch)
  }`;
  const claimPath = `${base}/compare/${refPath(defaultBranch)}...${claimed}`;
  const [divergence, ci, inDefaultBranch] = await Promise.all([
    exists
      ? api(gh, comparePath).catch((e) => {
        // No history in common with the default branch: nothing to count.
        if (e instanceof GhFailure && e.status === 404) return "unrelated";
        throw e;
      })
      : Promise.resolve(null),
    headSha
      ? Promise.all([
        api(gh, `${base}/commits/${headSha}/check-runs?per_page=100`, true),
        api(gh, `${base}/commits/${headSha}/status?per_page=100`, true),
      ])
      : Promise.resolve(null),
    claimed
      ? api(gh, claimPath).then(
        (c) => {
          const s = obj(c, claimPath).status;
          return s === "behind" || s === "identical";
        },
        async (e) => {
          if (
            !(e instanceof GhFailure && (e.status === 404 || e.status === 422))
          ) throw e;
          // A commit with no history in common with the default branch is
          // not in it; only a commit the repo lacks is not found.
          try {
            await api(gh, `${base}/commits/${claimed}`);
            return false;
          } catch (e2) {
            if (
              e2 instanceof GhFailure &&
              (e2.status === 404 || e2.status === 422)
            ) return "not-found" as const;
            throw e2;
          }
        },
      )
      : Promise.resolve(null),
  ]);

  let ahead: number | null = null;
  let behind: number | null = null;
  if (divergence !== null && divergence !== "unrelated") {
    const d = obj(divergence, comparePath);
    if (typeof d.ahead_by !== "number" || typeof d.behind_by !== "number") {
      throw new Error(`gh api ${comparePath} did not give the counts.`);
    }
    ahead = d.ahead_by;
    behind = d.behind_by;
  }

  let ciAnswer: BranchAnswer["ci"] = null;
  if (ci && headSha) {
    const runs = pages(
      ci[0],
      "check-runs",
      (p) => obj(p, "check-runs").check_runs,
    );
    const statuses = pages(
      ci[1],
      "status",
      (p) => obj(p, "status").statuses ?? [],
    );
    ciAnswer = { sha: headSha, result: ciResult(runs, statuses) };
  }

  const answer: Omit<BranchAnswer, "text"> = {
    repo,
    branch,
    defaultBranch,
    exists,
    headSha,
    headSource,
    ahead,
    behind,
    pullRequest,
    ci: ciAnswer,
    claim: claimed && inDefaultBranch !== null
      ? {
        sha: claimed,
        matchesHead: headSha ? headSha.startsWith(claimed) : null,
        inDefaultBranch,
      }
      : null,
  };
  return [{ ...answer, text: describe(answer) }];
}

/** What the run method calls. Tests swap `run` here to check the wiring without the real behaviour. */
export const behaviour = { run };

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

/** The `@puddleworks/branch-check` model: one `run` method that writes one result. */
export const model = {
  type: "@puddleworks/branch-check",
  version: "2026.12.11.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description:
        "One answer for the branch when it is on the remote or a pull request came from it: " +
        "whether it exists, its head, ahead and behind against the default branch, its pull " +
        "request with state and merge commit, CI on its head and, given a claimed SHA, whether " +
        "it matches and is in the default branch, with one line of text per fact. No answer " +
        "when the branch is not on the remote and no pull request came from it.",
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    run: {
      description:
        "For one branch on one GitHub repo, report whether it exists, its head SHA, commits " +
        "ahead of and behind the default branch, the pull request from it with its state and " +
        "merge commit, the CI result on its head, and, given a claimed SHA, whether it matches " +
        "the head and is in the default branch.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        const items = await behaviour.run(args, context.globalArgs);
        const result: Result = { args, items, ranAt: new Date().toISOString() };
        const handle = await context.writeResource("result", "result", result);
        return { dataHandles: [handle] };
      },
    },
  },
};
