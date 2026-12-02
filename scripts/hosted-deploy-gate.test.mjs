import assert from "node:assert/strict";
import test from "node:test";
import { verifiedPreview, verifiedPromotion } from "./hosted-deploy-gate.mjs";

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
