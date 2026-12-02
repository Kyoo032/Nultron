import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const receiver = fileURLToPath(new URL("../webapp-deploy/scripts/receive-hosted-deploy.sh", import.meta.url));
const supported = process.platform === "linux" && spawnSync("flock", ["--version"]).status === 0;

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "nultron-deploy-receiver-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "config");
  const state = path.join(root, "state");
  const origin = path.join(root, "origin");
  const source = path.join(state, "source");
  const trace = path.join(root, "trace");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  mkdirSync(config);
  mkdirSync(state);
  writeFileSync(trace, "");
  git("init", "--initial-branch=main", origin);
  git(
    "-C",
    origin,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  git("-C", origin, "branch", "dev");
  git("clone", origin, source);
  const sha = git("-C", origin, "rev-parse", "HEAD");
  for (const hook of ["backup", "rollout", "verify"]) {
    const file = path.join(config, hook);
    writeFileSync(
      file,
      `#!/usr/bin/env bash\nprintf '%s %s %s\\n' '${hook}' "$1" "$2" >> "$TRACE"\necho 'private fixture log'\n[[ "\${FAIL_HOOK:-}" != '${hook}' ]]\n`,
    );
    chmodSync(file, 0o700);
  }
  const deploy = (target, branch, commit = sha, failHook = "") => {
    writeFileSync(trace, "");
    const result = spawnSync("bash", [receiver, target, config, state], {
      encoding: "utf8",
      env: {
        ...process.env,
        TRACE: trace,
        FAIL_HOOK: failHook,
        SSH_ORIGINAL_COMMAND: `nultron-deploy ${branch} ${commit}`,
      },
    });
    return { ...result, trace: readFileSync(trace, "utf8").trim().split("\n").filter(Boolean) };
  };
  return { deploy, sha };
}

test("receiver pins the gate to the assigned branch and the live ref", { skip: !supported }, (t) => {
  const { deploy, sha } = fixture(t);
  assert.deepEqual(deploy("preview", "main").trace, []);
  const stale = deploy("preview", "dev", "f".repeat(40));
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /not at the tip/);
  assert.deepEqual(stale.trace, []);
  const preview = deploy("preview", "dev");
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.stdout.trim(), `nultron-deploy: verified dev ${sha}`);
  assert.deepEqual(preview.trace, [`rollout dev ${sha}`, `verify dev ${sha}`]);
});

test("production backs up before rollout and only receipts verified success", { skip: !supported }, (t) => {
  const { deploy, sha } = fixture(t);
  const backupFailed = deploy("production", "main", sha, "backup");
  assert.notEqual(backupFailed.status, 0);
  assert.equal(backupFailed.stdout, "");
  assert.deepEqual(backupFailed.trace, [`backup main ${sha}`]);
  const notHealthy = deploy("production", "main", sha, "verify");
  assert.notEqual(notHealthy.status, 0);
  assert.equal(notHealthy.stdout, "");
  assert.match(notHealthy.stderr, /verify failed/);
  const healthy = deploy("production", "main");
  assert.equal(healthy.status, 0, healthy.stderr);
  assert.equal(healthy.stdout.trim(), `nultron-deploy: verified main ${sha}`);
  assert.deepEqual(healthy.trace, [`backup main ${sha}`, `rollout main ${sha}`, `verify main ${sha}`]);
});
