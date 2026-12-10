import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const DEPLOY_WORKFLOW = ".github/workflows/hosted-deploy.yml";
const SHA = /^[a-f0-9]{40}$/;

function requireSha(sha) {
  if (!SHA.test(sha ?? "")) throw new Error("Expected a full commit SHA");
}

export function localGit(cwd = process.cwd()) {
  const run = (args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return {
    isAncestor(ancestor, descendant) {
      requireSha(ancestor);
      requireSha(descendant);
      try {
        run(["merge-base", "--is-ancestor", ancestor, descendant]);
        return true;
      } catch (error) {
        if (error?.status === 1) return false;
        throw error;
      }
    },
    readCommit(sha) {
      requireSha(sha);
      const [treeLine = "", parentsLine = ""] = run(["show", "-s", "--format=%T%n%P", sha]).split(/\r?\n/);
      const tree = treeLine.trim();
      const parents = parentsLine.trim().split(/\s+/).filter(Boolean);
      requireSha(tree);
      return { tree, parents };
    },
  };
}

export function verifiedPromotionBase(git, baseSha, previewSha) {
  requireSha(baseSha);
  requireSha(previewSha);
  if (git.isAncestor(baseSha, previewSha)) return "ancestor";
  const base = git.readCommit(baseSha);
  if (base.parents.length === 2) {
    const secondParent = base.parents[1];
    if (git.isAncestor(secondParent, previewSha) && base.tree === git.readCommit(secondParent).tree) {
      return "promotion-merge";
    }
  }
  throw new Error("Sync main into dev and verify the resulting preview before promotion.");
}

async function findPreviewRun(api, sha) {
  const query = new URLSearchParams({ branch: "dev", event: "push", head_sha: sha, per_page: "100" });
  const response = await api(`/actions/runs?${query}`);
  return response.workflow_runs.find(
    (candidate) =>
      candidate.path === DEPLOY_WORKFLOW &&
      candidate.head_sha === sha &&
      candidate.head_branch === "dev" &&
      candidate.event === "push",
  );
}

/**
 * The preview deploy for `sha`, waiting while it is missing or still running. A push to dev starts the
 * preview deploy and the promotion PR's validation at the same moment; without the wait the gate read
 * the deploy before it finished and failed "No successful preview deploy run", and every merge into
 * dev cost a manual re-run (2026-12-07). A run that finished in anything but success fails at once.
 */
export async function verifiedPreview(api, sha, { waitMs = 0, pollMs = 30_000, sleep = defaultSleep, now = Date.now } = {}) {
  requireSha(sha);
  const deadline = now() + waitMs;
  let run = await findPreviewRun(api, sha);
  const finished = (candidate) => candidate?.status === "completed" || (candidate?.conclusion ?? null) !== null;
  while (!finished(run) && now() < deadline) {
    console.log(run ? `Preview deploy run ${run.id} for ${sha} is ${run.status}; waiting` : `No preview deploy run for ${sha} yet; waiting`);
    await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
    run = await findPreviewRun(api, sha);
  }
  if (run?.conclusion !== "success") throw new Error(`No successful preview deploy run for ${sha}`);
  const { jobs } = await api(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`);
  if (!jobs.some((job) => job.name === "Preview rollout" && job.conclusion === "success")) {
    throw new Error(`Preview rollout did not run successfully for ${sha}`);
  }
  return run.id;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  const [mode, sha, secondSha] = process.argv.slice(2);
  if (mode === "ancestry") {
    const reason = verifiedPromotionBase(localGit(), sha, secondSha);
    console.log(`Verified promotion base ${sha} is contained in ${secondSha} (${reason})`);
    return;
  }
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
  if (mode !== "preview" && mode !== "promotion") throw new Error("Expected ancestry, preview, or promotion mode");
  // PREVIEW_WAIT_SECONDS: how long PR validation waits for the preview deploy it raced (0 keeps the old behaviour).
  const waitMs = Math.max(0, Number.parseInt(process.env.PREVIEW_WAIT_SECONDS ?? "0", 10) || 0) * 1000;
  const runId = await (mode === "preview" ? verifiedPreview(api, sha, { waitMs }) : verifiedPromotion(api, repository, sha));
  console.log(`Verified successful preview rollout in GitHub Actions run ${runId}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
