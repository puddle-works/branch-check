/**
 * Tests of branch-check's behaviour: `run` with a scripted fake `gh`. Each
 * reply has the shape of the real GitHub REST answer for that endpoint, cut
 * down to the fields branch-check reads.
 *
 * Run with: make test
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1";
import {
  type BranchAnswer,
  type Deps,
  model,
  run,
  RunArgsSchema,
} from "./branch_check.ts";
import { type GhResult, makeRealGh } from "./_lib/gh.ts";

// ------------------------------------------------------------------ fake gh

type Reply = GhResult | Record<string, unknown> | unknown[];
type Route = [RegExp, (cmd: string) => Reply];

function ok(out: unknown): GhResult {
  return { code: 0, stdout: JSON.stringify(out), stderr: "", timedOut: false };
}
function http(status: number, message = "Not Found"): GhResult {
  return {
    code: 1,
    stdout: JSON.stringify({ message, status: String(status) }),
    stderr: `gh: ${message} (HTTP ${status})\n`,
    timedOut: false,
  };
}
function isResult(r: Reply): r is GhResult {
  return typeof r === "object" && r !== null && "timedOut" in r;
}

/** A fake gh: the first route whose pattern matches the joined args replies. */
function fake(routes: Route[]) {
  const calls: string[] = [];
  const deps: Deps = {
    gh: (args) => {
      const cmd = args.join(" ");
      calls.push(cmd);
      for (const [re, reply] of routes) {
        if (re.test(cmd)) {
          const r = reply(cmd);
          return Promise.resolve(isResult(r) ? r : ok(r));
        }
      }
      throw new Error(`fake gh has no route for: gh ${cmd}`);
    },
  };
  return { deps, calls };
}

const R = "puddle-works/demo";
const HEAD = "18979fcda9f4885aebe8375f3b3a88607c5aed66";
const PR_HEAD = "9f2e2b3dcb07aa098622dde9e9f0a0d660ce1cf0";
const MERGE = "898afc6d89017ef5ab622117b2f26654ad4e48b3";
const OTHER = "0123456789abcdef0123456789abcdef01234567";

function pr(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 6,
    state: "closed",
    html_url: `https://github.com/${R}/pull/6`,
    merged_at: "2026-11-09T16:17:38Z",
    closed_at: "2026-11-09T16:17:38Z",
    created_at: "2026-11-09T10:00:00Z",
    merge_commit_sha: MERGE,
    head: { sha: PR_HEAD, ref: "feature" },
    ...over,
  };
}
function checkRun(status: string, conclusion: string | null) {
  return { name: "test", status, conclusion };
}

interface World {
  defaultBranch?: string;
  repo?: Reply;
  branch?: Reply | null; // null: 404
  pulls?: Record<string, unknown>[][]; // pages
  compare?: Reply;
  checkRuns?: Record<string, unknown>[][]; // pages, per SHA below
  statuses?: Record<string, unknown>[];
  statusPages?: Record<string, unknown>[][]; // pages of statuses
  combinedState?: string;
  claim?: Reply;
  commit?: Reply;
}

function world(w: World = {}): Route[] {
  const def = w.defaultBranch ?? "main";
  return [
    [
      /^api repos\/[^/ ]+\/[^/ ]+$/,
      () => w.repo ?? { full_name: R, default_branch: def },
    ],
    [
      /^api repos\/[^/ ]+\/[^/ ]+\/branches\//,
      (cmd) =>
        w.branch === null ? http(404, "Branch not found") : w.branch ?? {
          // GitHub answers with the branch's name, decoded.
          name: decodeURIComponent(cmd.replace(/^.*\/branches\//, "")),
          commit: { sha: HEAD },
        },
    ],
    [/^api --paginate --slurp repos\/.*\/pulls\?/, () => w.pulls ?? [[]]],
    [
      /^api --paginate --slurp repos\/.*\/check-runs\?per_page=100$/,
      () =>
        (w.checkRuns ?? [[checkRun("completed", "success")]]).map((runs) => ({
          total_count: runs.length,
          check_runs: runs,
        })),
    ],
    [
      /^api --paginate --slurp repos\/.*\/commits\/[0-9a-f]+\/status\?per_page=100$/,
      () => {
        const pages = w.statusPages ?? [w.statuses ?? []];
        const total = pages.reduce((n, p) => n + p.length, 0);
        return pages.map((statuses) => ({
          state: w.combinedState ?? "pending",
          total_count: total,
          statuses,
        }));
      },
    ],
    [
      /^api repos\/[^ ]+\/commits\/[0-9a-f]{7,40}$/,
      () => w.commit ?? http(422, "No commit found for SHA"),
    ],
    [
      new RegExp(`^api repos/[^ ]+/compare/${def}\\.\\.\\.[0-9a-f]{7,40}$`),
      () => w.claim ?? { status: "behind", ahead_by: 0, behind_by: 3 },
    ],
    [
      /^api repos\/[^ ]+\/compare\//,
      () => w.compare ?? { status: "diverged", ahead_by: 3, behind_by: 40 },
    ],
  ];
}

function args(over: Record<string, unknown> = {}) {
  return RunArgsSchema.parse({ repo: R, branch: "feature", ...over });
}

const WRITE = /(^| )(-X|--method|-f|-F|--field|--raw-field|--input)( |=|$)/;

// ------------------------------------------------------------------ AC1, AC2

Deno.test("AC1/AC2: an existing branch gets every fact, against the repo's own default branch", async () => {
  const f = fake(world({
    defaultBranch: "trunk",
    pulls: [[pr({ head: { sha: HEAD, ref: "feature" } })]],
  }));
  const items = await run(args(), {}, f.deps);
  assertEquals(items.length, 1);
  const a = items[0];
  assertEquals(a.repo, R);
  assertEquals(a.branch, "feature");
  assertEquals(a.defaultBranch, "trunk");
  assertEquals(a.exists, true);
  assertEquals(a.headSha, HEAD);
  assertEquals(a.headSource, "branch");
  assertEquals([a.ahead, a.behind], [3, 40]);
  assertEquals(a.pullRequest, {
    number: 6,
    state: "merged",
    mergeCommit: MERGE,
    url: `https://github.com/${R}/pull/6`,
    headSha: HEAD,
  });
  assertEquals(a.ci, { sha: HEAD, result: "passed" });
  assertEquals(a.claim, null);
  assertEquals(a.text.split("\n"), [
    `feature on ${R}: head 18979fc.`,
    "Against trunk: 3 ahead, 40 behind.",
    `PR #6: merged as 898afc6 (https://github.com/${R}/pull/6).`,
    "CI on 18979fc: passed.",
  ]);
  assert(
    f.calls.some((c) => c === `api repos/${R}/compare/trunk...feature`),
    f.calls.join("\n"),
  );
});

Deno.test("AC1/AC2: a branch with no PR says so", async () => {
  const f = fake(world());
  const [a] = await run(args(), {}, f.deps);
  assertEquals(a.pullRequest, null);
  assert(a.text.split("\n").includes("PR: none."), a.text);
});

Deno.test("AC1/AC2: an open PR is reported open, with no merge commit", async () => {
  const f = fake(world({
    pulls: [[pr({
      number: 9,
      state: "open",
      merged_at: null,
      closed_at: null,
      html_url: `https://github.com/${R}/pull/9`,
      merge_commit_sha: OTHER, // GitHub's test merge: never reported
    })]],
  }));
  const [a] = await run(args(), {}, f.deps);
  assertEquals(a.pullRequest?.state, "open");
  assertEquals(a.pullRequest?.mergeCommit, null);
  assert(
    a.text.includes(`PR #9: open (https://github.com/${R}/pull/9).`),
    a.text,
  );
});

// ---------------------------------------------------------------------- AC3

Deno.test("AC3: a deleted branch with a merged PR names the merge commit, and CI uses the PR's last head", async () => {
  const f = fake(world({ branch: null, pulls: [[pr()]] }));
  const [a] = await run(args(), {}, f.deps);
  assertEquals(a.exists, false);
  assertEquals(a.headSha, PR_HEAD);
  assertEquals(a.headSource, "pr-last-head");
  assertEquals([a.ahead, a.behind], [null, null]);
  assertEquals(a.pullRequest?.state, "merged");
  assertEquals(a.pullRequest?.mergeCommit, MERGE);
  assertEquals(a.ci, { sha: PR_HEAD, result: "passed" });
  assertEquals(a.text.split("\n"), [
    `feature on ${R}: not on the remote.`,
    `PR #6: merged as 898afc6 (https://github.com/${R}/pull/6).`,
    "CI on PR #6's last head 9f2e2b3: passed.",
  ]);
  assert(!f.calls.some((c) => /compare\/main\.\.\.feature/.test(c)));
});

// ---------------------------------------------------------------------- AC4

Deno.test("AC4: a claimed SHA that is the head, full or short, matches", async () => {
  for (
    const claim of [HEAD, HEAD.slice(0, 7), HEAD.slice(0, 7).toUpperCase()]
  ) {
    const f = fake(world());
    const [a] = await run(args({ claimedSha: claim }), {}, f.deps);
    assertEquals(a.claim, {
      sha: claim.toLowerCase(),
      matchesHead: true,
      inDefaultBranch: true,
    }, claim);
    assert(
      a.text.split("\n").includes(
        "Claimed 18979fc: matches the head; in main.",
      ),
      a.text,
    );
  }
});

Deno.test("AC4: a claimed SHA that isn't the head and isn't in the default branch", async () => {
  const f = fake(
    world({ claim: { status: "ahead", ahead_by: 2, behind_by: 0 } }),
  );
  const [a] = await run(args({ claimedSha: OTHER }), {}, f.deps);
  assertEquals(a.claim, {
    sha: OTHER,
    matchesHead: false,
    inDefaultBranch: false,
  });
  assert(
    a.text.split("\n").includes(
      "Claimed 0123456: doesn't match the head 18979fc; not in main.",
    ),
    a.text,
  );
});

Deno.test("AC4: identical to the default branch counts as in it; diverged doesn't", async () => {
  const same = fake(
    world({ claim: { status: "identical", ahead_by: 0, behind_by: 0 } }),
  );
  assertEquals(
    (await run(args({ claimedSha: OTHER }), {}, same.deps))[0].claim
      ?.inDefaultBranch,
    true,
  );
  const div = fake(
    world({ claim: { status: "diverged", ahead_by: 1, behind_by: 1 } }),
  );
  assertEquals(
    (await run(args({ claimedSha: OTHER }), {}, div.deps))[0].claim
      ?.inDefaultBranch,
    false,
  );
});

Deno.test("AC4: a claimed SHA the repo doesn't have is reported not found", async () => {
  for (const reply of [http(404), http(422, "No common ancestor")]) {
    const f = fake(world({ claim: reply }));
    const [a] = await run(args({ claimedSha: OTHER }), {}, f.deps);
    assertEquals(a.claim?.inDefaultBranch, "not-found");
    assert(
      a.text.split("\n").includes(
        "Claimed 0123456: doesn't match the head 18979fc; not found in the repo.",
      ),
      a.text,
    );
  }
});

Deno.test("AC4: with the branch gone the claim is matched against the PR's last head", async () => {
  const f = fake(world({ branch: null, pulls: [[pr()]] }));
  const [a] = await run(args({ claimedSha: PR_HEAD.slice(0, 9) }), {}, f.deps);
  assertEquals(a.claim?.matchesHead, true);
  assert(
    a.text.split("\n").includes(
      "Claimed 9f2e2b3: matches PR #6's last head; in main.",
    ),
    a.text,
  );
  const g = fake(world({ branch: null, pulls: [[pr()]] }));
  const [b] = await run(args({ claimedSha: OTHER }), {}, g.deps);
  assert(
    b.text.split("\n").includes(
      "Claimed 0123456: doesn't match PR #6's last head 9f2e2b3; in main.",
    ),
    b.text,
  );
});

Deno.test("AC4: no claim, no claim call", async () => {
  const f = fake(world());
  const [a] = await run(args(), {}, f.deps);
  assertEquals(a.claim, null);
  assertEquals(f.calls.filter((c) => c.includes("/compare/")).length, 1);
});

// ---------------------------------------------------------------------- AC5

Deno.test("AC5: no branch and no PR gives no answer", async () => {
  const f = fake(world({ branch: null, pulls: [[]] }));
  assertEquals(await run(args({ claimedSha: OTHER }), {}, f.deps), []);
});

Deno.test("AC5: the recipe's empty answer is the agreed one", () => {
  const tag = recipeTag();
  assertEquals(tag.empty, "That branch does not exist on the remote.");
});

// ---------------------------------------------------------------------- AC6

Deno.test("AC6: every gh call is a read (api GET with no body or fields)", async () => {
  const cases: World[] = [
    { pulls: [[pr()]] },
    { branch: null, pulls: [[pr()]] },
    { branch: null, pulls: [[]] },
  ];
  for (const w of cases) {
    const f = fake(world(w));
    await run(args({ claimedSha: OTHER }), {}, f.deps);
    assert(f.calls.length > 0);
    for (const c of f.calls) {
      assert(c.startsWith("api "), c);
      assert(!WRITE.test(c), c);
    }
  }
});

Deno.test("AC6: the method writes only its own result resource", async () => {
  const f = fake(world({ pulls: [[pr()]] }));
  const writes: string[] = [];
  // Run the method itself with the fake injected through behaviour.
  const items = await run(args(), {}, f.deps);
  const { behaviour } = await import("./branch_check.ts");
  const original = behaviour.run;
  behaviour.run = () => Promise.resolve(items);
  try {
    await model.methods.run.execute(args(), {
      globalArgs: {},
      writeResource: (specName: string, name: string) => {
        writes.push(`${specName}/${name}`);
        return Promise.resolve({ name });
      },
    });
  } finally {
    behaviour.run = original;
  }
  assertEquals(writes, ["result/result"]);
});

Deno.test("AC6: the tests run without write permission, so run can't write a file", async () => {
  assertEquals(
    (await Deno.permissions.query({ name: "write" })).state,
    "prompt",
  );
});

// --------------------------------------------------------------- edge cases

Deno.test("a renamed branch (GitHub follows the redirect to the new name) counts as not on the remote", async () => {
  const f = fake(world({
    branch: { name: "renamed", commit: { sha: HEAD } },
    pulls: [[]],
  }));
  assertEquals(await run(args(), {}, f.deps), []);
  const g = fake(world({
    branch: { name: "renamed", commit: { sha: HEAD } },
    pulls: [[pr()]],
  }));
  const [a] = await run(args(), {}, g.deps);
  assertEquals(a.exists, false);
  assertEquals(a.headSource, "pr-last-head");
});

Deno.test("a branch with no history in common with the default branch says so, with no counts", async () => {
  const f = fake(world({ compare: http(404, "Not Found") }));
  const [a] = await run(args(), {}, f.deps);
  assertEquals([a.ahead, a.behind], [null, null]);
  assert(
    a.text.split("\n").includes("Against main: no history in common."),
    a.text,
  );
});

Deno.test("AC4: a claimed commit that exists but shares no history with the default branch is not in it", async () => {
  const f = fake([
    [/^api repos\/[^ ]+\/commits\/0123456789/, () => ({ sha: OTHER })],
    ...world({ claim: http(404, "Not Found") }),
  ]);
  const [a] = await run(args({ claimedSha: OTHER }), {}, f.deps);
  assertEquals(a.claim?.inDefaultBranch, false);
  const g = fake([
    [
      /^api repos\/[^ ]+\/commits\/0123456789/,
      () => http(422, "No commit found"),
    ],
    ...world({ claim: http(404, "Not Found") }),
  ]);
  const [b] = await run(args({ claimedSha: OTHER }), {}, g.deps);
  assertEquals(b.claim?.inDefaultBranch, "not-found");
});

// ------------------------------------------------------------------ PR choice

Deno.test("PR choice: the open PR beats merged and closed ones", async () => {
  const f = fake(world({
    pulls: [[
      pr({ number: 1 }),
      pr({ number: 2, merged_at: null, closed_at: "2026-12-01T00:00:00Z" }),
      pr({ number: 3, state: "open", merged_at: null, closed_at: null }),
    ]],
  }));
  assertEquals((await run(args(), {}, f.deps))[0].pullRequest?.number, 3);
});

Deno.test("PR choice: the latest merged beats an older merged and any closed, across pages", async () => {
  const f = fake(world({
    pulls: [
      [pr({ number: 1, merged_at: "2026-10-01T00:00:00Z" })],
      [
        pr({ number: 2, merged_at: "2026-11-01T00:00:00Z" }),
        pr({
          number: 4,
          merged_at: null,
          closed_at: "2026-12-05T00:00:00Z",
          merge_commit_sha: OTHER,
        }),
      ],
    ],
  }));
  const [a] = await run(args(), {}, f.deps);
  assertEquals(a.pullRequest?.number, 2);
  assertEquals(a.pullRequest?.state, "merged");
});

Deno.test("PR choice: with none merged, the latest closed, whose merge commit is never reported", async () => {
  const f = fake(world({
    pulls: [[
      pr({ number: 1, merged_at: null, closed_at: "2026-10-01T00:00:00Z" }),
      pr({
        number: 2,
        merged_at: null,
        closed_at: "2026-11-01T00:00:00Z",
        html_url: `https://github.com/${R}/pull/2`,
      }),
    ]],
  }));
  const [a] = await run(args(), {}, f.deps);
  assertEquals(a.pullRequest, {
    number: 2,
    state: "closed",
    mergeCommit: null,
    url: `https://github.com/${R}/pull/2`,
    headSha: PR_HEAD,
  });
  assert(
    a.text.includes(
      `PR #2: closed without merging (https://github.com/${R}/pull/2).`,
    ),
    a.text,
  );
});

Deno.test("PR choice: PRs are looked up by owner:branch, every state", async () => {
  const f = fake(world());
  await run(args({ branch: "puck/standin-tests" }), {}, f.deps);
  assert(
    f.calls.includes(
      `api --paginate --slurp repos/${R}/pulls?head=puddle-works%3Apuck%2Fstandin-tests&state=all&per_page=100`,
    ),
    f.calls.join("\n"),
  );
});

// ------------------------------------------------------------------ CI rules

async function ciOf(w: World): Promise<string | undefined> {
  const f = fake(world(w));
  return (await run(args(), {}, f.deps))[0].ci?.result;
}

Deno.test("CI: failed when any check run failed, was cancelled, timed out or failed to start", async () => {
  for (const c of ["failure", "cancelled", "timed_out", "startup_failure"]) {
    assertEquals(
      await ciOf({
        checkRuns: [[
          checkRun("completed", "success"),
          checkRun("completed", c),
        ]],
      }),
      "failed",
      c,
    );
  }
});

Deno.test("CI: failed when any status is failure or error", async () => {
  for (const s of ["failure", "error"]) {
    assertEquals(
      await ciOf({ statuses: [{ context: "x", state: s }] }),
      "failed",
      s,
    );
  }
});

Deno.test("CI: failed beats pending", async () => {
  assertEquals(
    await ciOf({
      checkRuns: [[
        checkRun("in_progress", null),
        checkRun("completed", "failure"),
      ]],
    }),
    "failed",
  );
});

Deno.test("CI: pending while a run isn't finished, needs action, or a status is pending", async () => {
  for (
    const s of ["queued", "in_progress", "waiting", "requested", "pending"]
  ) {
    assertEquals(
      await ciOf({ checkRuns: [[checkRun(s, null)]] }),
      "pending",
      s,
    );
  }
  assertEquals(
    await ciOf({ checkRuns: [[checkRun("completed", "action_required")]] }),
    "pending",
  );
  assertEquals(
    await ciOf({ statuses: [{ context: "x", state: "pending" }] }),
    "pending",
  );
});

Deno.test("CI: a conclusion that isn't success, skipped or neutral never counts as passed", async () => {
  for (const c of ["stale", "something_new"]) {
    assertEquals(
      await ciOf({
        checkRuns: [[
          checkRun("completed", "success"),
          checkRun("completed", c),
        ]],
      }),
      "pending",
      c,
    );
  }
});

Deno.test("CI: passed when everything finished well; skipped and neutral count as passed", async () => {
  assertEquals(
    await ciOf({
      checkRuns: [[
        checkRun("completed", "success"),
        checkRun("completed", "skipped"),
        checkRun("completed", "neutral"),
      ], [checkRun("completed", "success")]],
      statuses: [{ context: "x", state: "success" }],
    }),
    "passed",
  );
});

Deno.test("CI: a failing or pending status on a later page still counts", async () => {
  const page = (n: number) =>
    Array.from(
      { length: n },
      (_, i) => ({ context: `c${i}`, state: "success" }),
    );
  assertEquals(
    await ciOf({
      statusPages: [page(100), [{ context: "late", state: "failure" }]],
    }),
    "failed",
  );
  assertEquals(
    await ciOf({
      statusPages: [page(100), [{ context: "late", state: "pending" }]],
    }),
    "pending",
  );
  const f = fake(world());
  await run(args(), {}, f.deps);
  assert(
    f.calls.includes(
      `api --paginate --slurp repos/${R}/commits/${HEAD}/status?per_page=100`,
    ),
    f.calls.join("\n"),
  );
});

Deno.test("CI: none when there are no check runs and no statuses, whatever the combined state says", async () => {
  assertEquals(
    await ciOf({ checkRuns: [[]], statuses: [], combinedState: "pending" }),
    "none",
  );
  const f = fake(world({ checkRuns: [[]] }));
  const [a] = await run(args(), {}, f.deps);
  assert(a.text.split("\n").includes("CI on 18979fc: none."), a.text);
});

Deno.test("CI: a run later pages has still counts", async () => {
  assertEquals(
    await ciOf({
      checkRuns: [[checkRun("completed", "success")], [
        checkRun("completed", "failure"),
      ]],
    }),
    "failed",
  );
});

// ------------------------------------------------------------- input checks

Deno.test("inputs: a bad repo, branch or claim fails before any gh call", async () => {
  const bad: Array<[Record<string, unknown>, string]> = [
    [{ repo: "builder-workbench" }, "owner/name"],
    [{ repo: "puddle-works/a b" }, "owner/name"],
    [{ repo: "puddle-works/.." }, "owner/name"],
    [{ repo: "a/b/c" }, "owner/name"],
    [{ branch: "a..b" }, "isn't a valid branch name"],
    [{ branch: "a b" }, "isn't a valid branch name"],
    [{ branch: "-x" }, "isn't a valid branch name"],
    [{ branch: "x.lock" }, "isn't a valid branch name"],
    [{ branch: "x/" }, "isn't a valid branch name"],
    [{ branch: "a:b" }, "isn't a valid branch name"],
    [{ branch: "x".repeat(256) }, "isn't a valid branch name"],
    [{ claimedSha: "abc123" }, "7 to 40 hex"],
    [{ claimedSha: "xyz1234" }, "7 to 40 hex"],
    [{ claimedSha: "a".repeat(41) }, "7 to 40 hex"],
  ];
  for (const [over, msg] of bad) {
    const f = fake(world());
    await assertRejects(
      () => run(args(over), {}, f.deps),
      Error,
      msg,
      JSON.stringify(over),
    );
    assertEquals(f.calls, [], JSON.stringify(over));
  }
});

Deno.test("inputs: branch names with slashes and dots are fine, each segment encoded", async () => {
  const f = fake(world());
  const [a] = await run(args({ branch: "release/2026.11.13.1" }), {}, f.deps);
  assertEquals(a.branch, "release/2026.11.13.1");
  assert(
    f.calls.includes(`api repos/${R}/branches/release/2026.11.13.1`),
    f.calls.join("\n"),
  );
  const g = fake(world());
  await run(args({ branch: "fix/a#b%c" }), {}, g.deps);
  assert(
    g.calls.includes(`api repos/${R}/branches/fix/a%23b%25c`),
    g.calls.join("\n"),
  );
});

Deno.test("inputs: a claim with spaces around it is trimmed", async () => {
  const f = fake(world());
  const [a] = await run(args({ claimedSha: `  ${HEAD}\n` }), {}, f.deps);
  assertEquals(a.claim?.matchesHead, true);
});

// ------------------------------------------------------------------ failures

Deno.test("failures: a repo that doesn't exist or can't be seen fails with a plain message", async () => {
  for (const reply of [http(404), http(403, "Forbidden")]) {
    const f = fake(world({ repo: reply }));
    await assertRejects(
      () => run(args(), {}, f.deps),
      Error,
      `Can't read ${R}: it doesn't exist or this gh login can't see it.`,
    );
  }
});

Deno.test("failures: a refusal keeps gh's reason, so a rate limit doesn't read as a missing repo", async () => {
  const f = fake(world({ repo: http(403, "API rate limit exceeded") }));
  const e = await assertRejects(() => run(args(), {}, f.deps), Error);
  assertStringIncludes(e.message, `Can't read ${R}`);
  assertStringIncludes(e.message, "API rate limit exceeded (HTTP 403)");
});

Deno.test("failures: any other gh error fails with gh's message", async () => {
  const f = fake(world({
    repo: {
      code: 4,
      stdout: "",
      stderr: "To get started with GitHub CLI, please run:  gh auth login\n",
      timedOut: false,
    },
  }));
  await assertRejects(
    () => run(args(), {}, f.deps),
    Error,
    "gh auth login",
  );
  const g = fake(world({ compare: http(500, "Server Error") }));
  await assertRejects(() => run(args(), {}, g.deps), Error, "Server Error");
});

Deno.test("failures: a call that runs out of time fails naming the call", async () => {
  const f = fake(world({
    branch: { code: null, stdout: "", stderr: "", timedOut: true },
  }));
  await assertRejects(
    () => run(args(), {}, f.deps),
    Error,
    `gh api repos/${R}/branches/feature took longer than 15 s`,
  );
});

Deno.test("failures: gh that can't start fails with why", async () => {
  const f = fake(world({
    repo: {
      code: null,
      stdout: "",
      stderr: "gh could not start: No such file or directory",
      timedOut: false,
    },
  }));
  await assertRejects(() => run(args(), {}, f.deps), Error, "could not start");
});

Deno.test("failures: an answer that isn't the JSON expected fails rather than guessing", async () => {
  const f = fake(
    world({ repo: { code: 0, stdout: "<html>", stderr: "", timedOut: false } }),
  );
  await assertRejects(() => run(args(), {}, f.deps), Error, "repos/");
});

// ------------------------------------------------------------------ real gh

Deno.test("realGh runs gh, returning its output and exit code, and kills it at the time limit", async () => {
  const gh = new URL("../../testdata/fake-gh", import.meta.url).pathname;
  {
    const real = makeRealGh(gh);
    const r = await real(["api", "repos/a/b"]);
    assertEquals(r, {
      code: 3,
      stdout: "args:api repos/a/b\n",
      stderr: "err\n",
      timedOut: false,
    });
    const slow = await real(["sleep"], { timeoutMs: 200 });
    assertEquals(slow.timedOut, true);
    assertEquals(slow.code, null);
    const missing = await makeRealGh(`${gh}-nothing`)(["x"]);
    assertEquals(missing.code, null);
    assertStringIncludes(missing.stderr, "could not start");
  }
});

// -------------------------------------------------------------------- recipe

const wf = (name: string) =>
  parse(
    Deno.readTextFileSync(new URL(`../../workflows/${name}`, import.meta.url)),
  ) as {
    tags: Record<string, string>;
    jobs: Array<
      { steps: Array<{ task: { inputs: Record<string, unknown> } }> }
    >;
  };
function recipeTag() {
  return JSON.parse(
    wf("workflow-branch-check-recipe.yaml").tags.puddlerouterRecipe,
  );
}

Deno.test("recipe: the pattern takes both agreed phrases with the right captures", () => {
  const tag = recipeTag();
  const re = new RegExp(tag.pattern, "i");
  const take = (p: string) => {
    const m = p.match(re);
    assert(m, p);
    return Object.fromEntries(
      Object.entries(tag.inputs as Record<string, { capture: number }>).map((
        [k, v],
      ) => [k, m[v.capture]]),
    );
  };
  assertEquals(
    take("does branch orb-setup exist on puddle-works/builder-workbench"),
    { branch: "orb-setup", repo: "puddle-works/builder-workbench" },
  );
  assertEquals(
    take(
      "does branch slack-discussions-stand-in-agents exist on puddle-works/puddleworks-capture",
    ),
    {
      branch: "slack-discussions-stand-in-agents",
      repo: "puddle-works/puddleworks-capture",
    },
  );
  assertEquals(
    take("Does branch orb-setup exist on puddle-works/builder-workbench?"),
    { branch: "orb-setup", repo: "puddle-works/builder-workbench" },
  );
  // A branch with a slash isn't a word: the recipe lets it pass to Claude.
  assertEquals(
    re.test(
      "does branch fix/147-test-permissions exist on puddle-works/puddleworks-factory",
    ),
    false,
  );
  assertEquals(tag.inputs.branch.as, "word");
  assertEquals(tag.inputs.repo.as, "repo");
  assertEquals(tag.extension, "@puddleworks/branch-check");
});

Deno.test("recipe: every capture of the agreed phrases passes the recipe engine's shapes", () => {
  // @puddleworks/recipes _lib/config.ts SHAPES
  const SHAPES: Record<string, RegExp> = {
    int: /^\d{1,6}$/,
    repo: /^[\w.-]+\/[\w.-]+$/,
    word: /^[\w.-]{1,64}$/,
  };
  const tag = recipeTag();
  const re = new RegExp(tag.pattern, "i");
  for (
    const phrase of [
      "does branch orb-setup exist on puddle-works/builder-workbench",
      "does branch slack-discussions-stand-in-agents exist on puddle-works/puddleworks-capture",
    ]
  ) {
    const m = phrase.match(re);
    assert(m, phrase);
    for (
      const [k, v] of Object.entries(
        tag.inputs as Record<string, { capture: number; as: string }>,
      )
    ) {
      assert(SHAPES[v.as].test(m[v.capture]), `${phrase}: ${k}`);
    }
  }
  assertEquals(tag.empty, "That branch does not exist on the remote.");
  assertEquals(
    tag.source.url,
    "http://127.0.0.1:3002/requests/cd87a815-81af-4663-86e0-51b92df9c0d2",
  );
  assertEquals(tag.source.version, 1);
});

Deno.test("recipe: each.line renders an answer's text", async () => {
  const tag = recipeTag();
  const f = fake(world({ branch: null, pulls: [[pr()]] }));
  const [it] = await run(args(), {}, f.deps);
  const fill = (t: string, d: Record<string, unknown>) =>
    t.replace(/\{([\w.]+)\}/g, (_w, k) => String(d[k] ?? ""));
  assertEquals(tag.each.path, "items");
  const line = fill(tag.each.line, it as unknown as Record<string, unknown>);
  assertEquals(line, it.text);
  assertEquals(fill(tag.template, { lines: line }), line);
});

Deno.test("recipe: it passes only repo and branch, and the manifest labels it a read", () => {
  const steps = wf("workflow-branch-check-recipe.yaml").jobs.flatMap((j) =>
    j.steps
  );
  assertEquals(steps.length, 1);
  assertEquals(Object.keys(steps[0].task.inputs).sort(), ["branch", "repo"]);
  const manifest = parse(
    Deno.readTextFileSync(new URL("../../manifest.yaml", import.meta.url)),
  ) as { labels: string[]; workflows: string[] };
  assert(manifest.labels.includes("effects-read"));
  assert(manifest.labels.includes("puddlerouter-recipe"));
  assert(manifest.workflows.includes("workflow-branch-check-recipe.yaml"));
});

// Keep the type import used.
export type { BranchAnswer };
