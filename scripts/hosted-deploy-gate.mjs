import { pathToFileURL } from "node:url";

const DEPLOY_WORKFLOW = ".github/workflows/hosted-deploy.yml";
const SHA = /^[a-f0-9]{40}$/;

function requireSha(sha) {
  if (!SHA.test(sha ?? "")) throw new Error("Expected a full commit SHA");
}

export async function verifiedPreview(api, sha) {
  requireSha(sha);
  const query = new URLSearchParams({ branch: "dev", event: "push", head_sha: sha, per_page: "100" });
  const response = await api(`/actions/runs?${query}`);
  const run = response.workflow_runs.find(
    (candidate) =>
      candidate.path === DEPLOY_WORKFLOW &&
      candidate.head_sha === sha &&
      candidate.head_branch === "dev" &&
      candidate.event === "push",
  );
  if (run?.conclusion !== "success") throw new Error(`No successful preview deploy run for ${sha}`);
  const { jobs } = await api(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`);
  if (!jobs.some((job) => job.name === "Preview rollout" && job.conclusion === "success")) {
    throw new Error(`Preview rollout did not run successfully for ${sha}`);
  }
  return run.id;
}

export async function verifiedPromotion(api, repository, sha) {
  requireSha(sha);
  const pullRequests = await api(`/commits/${sha}/pulls?per_page=100`);
  const pr = pullRequests.find(
    (candidate) =>
      candidate.merged_at &&
      candidate.merge_commit_sha === sha &&
      candidate.base.ref === "main" &&
      candidate.head.ref === "dev" &&
      candidate.head.repo?.full_name === repository,
  );
  if (!pr) throw new Error(`No merged dev-to-main promotion PR for ${sha}`);
  const merge = await api(`/git/commits/${sha}`);
  if (merge.parents.length !== 2 || merge.parents[1].sha !== pr.head.sha) {
    throw new Error("Production requires a merge commit with the tested dev candidate as its second parent");
  }
  const candidate = await api(`/git/commits/${pr.head.sha}`);
  if (merge.tree.sha !== candidate.tree.sha) throw new Error("Production merge tree differs from the preview tree");
  return verifiedPreview(api, pr.head.sha);
}

async function main() {
  const [mode, sha] = process.argv.slice(2);
  const { GITHUB_REPOSITORY: repository, GH_TOKEN: token } = process.env;
  if (!repository || !token) throw new Error("Missing GitHub repository or workflow token");
  const api = async (endpoint) => {
    const response = await fetch(`https://api.github.com/repos/${repository}${endpoint}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`GitHub API returned ${response.status} for ${endpoint.split("?")[0]}`);
    return response.json();
  };
  if (mode !== "preview" && mode !== "promotion") throw new Error("Expected preview or promotion mode");
  const runId = await (mode === "preview" ? verifiedPreview(api, sha) : verifiedPromotion(api, repository, sha));
  console.log(`Verified successful preview rollout in GitHub Actions run ${runId}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
