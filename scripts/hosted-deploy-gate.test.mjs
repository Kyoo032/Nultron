import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { localGit, verifiedPreview, verifiedPromotion, verifiedPromotionBase } from "./hosted-deploy-gate.mjs";

const previewSha = "a".repeat(40);
const mainSha = "b".repeat(40);
const repo = "owner/repo";
const run = {
  id: 41,
  run_attempt: 2,
  path: ".github/workflows/hosted-deploy.yml",
  head_sha: previewSha,
  head_branch: "dev",
  event: "push",
  conclusion: "success",
};

function api({ runs = [run], job = "success", tree = "tested", headRepo = repo, secondParent = previewSha } = {}) {
  return async (endpoint) => {
    if (endpoint.startsWith("/actions/runs?")) return { workflow_runs: runs };
    if (endpoint === "/actions/runs/41/attempts/2/jobs")
      return { jobs: [{ name: "Preview rollout", conclusion: job }] };
    if (endpoint.startsWith(`/commits/${mainSha}/pulls`)) {
      return [
        {
          merged_at: "2026-12-02T00:00:00Z",
          merge_commit_sha: mainSha,
          base: { ref: "main" },
          head: { ref: "dev", repo: { full_name: headRepo }, sha: previewSha },
        },
      ];
    }
    if (endpoint === `/git/commits/${mainSha}`)
      return { parents: [{ sha: "previous" }, { sha: secondParent }], tree: { sha: tree } };
    if (endpoint === `/git/commits/${previewSha}`) return { tree: { sha: "tested" } };
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };
}

test("preview requires the rollout job to succeed for the exact dev SHA", async () => {
  assert.equal(await verifiedPreview(api(), previewSha), 41);
  await assert.rejects(verifiedPreview(api({ job: "skipped" }), previewSha), /rollout did not run/);
  await assert.rejects(
    verifiedPreview(api({ runs: [{ ...run, head_sha: mainSha }] }), previewSha),
    /No successful preview/,
  );
  await assert.rejects(
    verifiedPreview(api({ runs: [{ ...run, conclusion: null }, run] }), previewSha),
    /No successful preview/,
  );
});

test("production requires a same-repository promotion merge whose tree matches the preview", async () => {
  assert.equal(await verifiedPromotion(api(), repo, mainSha), 41);
  await assert.rejects(verifiedPromotion(api({ headRepo: "fork/repo" }), repo, mainSha), /No merged dev-to-main/);
  await assert.rejects(verifiedPromotion(api({ secondParent: mainSha }), repo, mainSha), /second parent/);
  await assert.rejects(verifiedPromotion(api({ tree: "changed" }), repo, mainSha), /differs from the preview tree/);
  await assert.rejects(verifiedPromotion(api({ job: "failure" }), repo, mainSha), /rollout did not run/);
});

test("promotion base accepts pure dev-to-main promotion merges without sync PRs, but rejects real main drift", () => {
  const dir = mkdtempSync(join(tmpdir(), "hosted-deploy-gate-"));
  const git = (args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();
  const commit = (file, content, message) => {
    writeFileSync(join(dir, file), content);
    git(["add", file]);
    git(["commit", "-m", message]);
    return git(["rev-parse", "HEAD"]);
  };

  try {
    git(["init", "-b", "main"]);
    const baseMain = commit("app.txt", "v1\n", "init");

    git(["checkout", "-b", "dev"]);
    const dev1 = commit("app.txt", "v2\n", "dev feature 1");

    const repoGit = localGit(dir);
    assert.equal(verifiedPromotionBase(repoGit, baseMain, dev1), "ancestor");

    git(["checkout", "main"]);
    git(["merge", "--no-ff", "dev", "-m", "promote dev1"]);
    const promo1 = git(["rev-parse", "HEAD"]);

    git(["checkout", "dev"]);
    const dev2 = commit("app.txt", "v3\n", "dev feature 2");
    assert.equal(verifiedPromotionBase(repoGit, promo1, dev2), "promotion-merge");

    // Consecutive promotion without an intermediate sync PR still passes.
    git(["checkout", "main"]);
    git(["merge", "--no-ff", "dev", "-m", "promote dev2"]);
    const promo2 = git(["rev-parse", "HEAD"]);
    git(["checkout", "dev"]);
    const dev3 = commit("app.txt", "v4\n", "dev feature 3");
    assert.equal(verifiedPromotionBase(repoGit, promo2, dev3), "promotion-merge");

    // Any direct commit or edited merge tree on main still blocks promotion.
    git(["checkout", "main"]);
    const hotfix = commit("hotfix.txt", "urgent\n", "main hotfix");
    assert.throws(() => verifiedPromotionBase(repoGit, hotfix, dev3), /Sync main into dev/);

    git(["checkout", "-b", "dirty-merge", promo2]);
    git(["merge", "--no-ff", "--no-commit", "dev"]);
    writeFileSync(join(dir, "extra.txt"), "edited during merge\n");
    git(["add", "extra.txt"]);
    git(["commit", "-m", "dirty promotion merge"]);
    const dirtyMerge = git(["rev-parse", "HEAD"]);
    assert.throws(() => verifiedPromotionBase(repoGit, dirtyMerge, dev3), /Sync main into dev/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preview waits for a deploy that is missing or still running, and stops at the deadline", async () => {
  let clock = 0;
  const sleep = async (ms) => {
    clock += ms;
  };
  const now = () => clock;
  // Missing, then in progress, then finished: the gate waits through both and passes.
  const sequence = [[], [{ ...run, status: "in_progress", conclusion: null }], [{ ...run, status: "completed" }]];
  const racing = async (endpoint) => {
    if (endpoint.startsWith("/actions/runs?")) return { workflow_runs: sequence.length > 1 ? sequence.shift() : sequence[0] };
    return api()(endpoint);
  };
  assert.equal(await verifiedPreview(racing, previewSha, { waitMs: 600_000, pollMs: 30_000, sleep, now }), 41);
  assert.equal(clock, 60_000);

  // A finished failure fails at once, without waiting.
  clock = 0;
  await assert.rejects(
    verifiedPreview(api({ runs: [{ ...run, status: "completed", conclusion: "failure" }] }), previewSha, {
      waitMs: 600_000,
      sleep,
      now,
    }),
    /No successful preview/,
  );
  assert.equal(clock, 0);

  // Still running at the deadline: fail, having waited no longer than the budget.
  clock = 0;
  await assert.rejects(
    verifiedPreview(api({ runs: [{ ...run, status: "in_progress", conclusion: null }] }), previewSha, {
      waitMs: 90_000,
      pollMs: 30_000,
      sleep,
      now,
    }),
    /No successful preview/,
  );
  assert.equal(clock, 90_000);
});
