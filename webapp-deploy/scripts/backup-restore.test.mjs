import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The restore path's contract, exercised against the real shell scripts — not a copy of them.
 *
 * restore.sh and restore-portal.sh are the destructive half of the backup story: they empty a
 * volume or drop a database. What a fake-docker harness can prove without a daemon is exactly
 * what SR-171 changed: a fresh AES-256-GCM backup restores, a legacy openssl one still does,
 * and a tampered or keyless ciphertext dies BEFORE the first destructive docker call. The stub
 * `docker` on PATH answers `compose version` and `ps`, logs every invocation and consumes its
 * stdin; no daemon is involved.
 *
 * Everything shell-dependent skips cleanly where sh, tar, openssl or cygpath is missing, so a
 * bare Windows host runs the pure-file checks and nothing breaks.
 */

const SCRIPTS_DIR = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const KEY = "correct-horse-battery-staple-backup-key";
const WRONG_KEY = "wrong-horse-battery-staple-backup-key";

function probe(command, args = ["-c", "true"]) {
  const run = spawnSync(command, args, { stdio: "ignore" });
  return run.status === 0;
}

const HAS_SH = probe("sh");
const HAS_BASH = probe("bash");
const HAS_TAR = probe("tar", ["--version"]);
const HAS_OPENSSL = probe("openssl", ["version"]);
const HAS_KUBECTL = probe("kubectl", ["version", "--client"]);
const SHELL_OPTS = { shellSkip: !HAS_SH || !HAS_TAR, opensslSkip: !HAS_OPENSSL };

/**
 * MSYS-flavoured paths for the MSYS children (sh, GNU tar inside sh, the shell scripts): no-op off
 * Windows, `/<drive>/...` on Windows (without relying on `cygpath` being on the Windows PATH).
 * NEVER for node.exe or openssl.exe — those are native Windows programs, and a posix path like
 * /c/Users/... means nothing to them.
 */
function posixPath(input) {
  if (process.platform !== "win32") return input;
  if (input.startsWith("-")) return input;
  const normalized = input.replace(/\\/g, "/");
  const drive = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  return drive ? `/${drive[1].toLowerCase()}/${drive[2]}` : normalized;
}

/** For native Windows programs: forward slashes, which the Win32 file APIs accept as-is. */
function nativePath(input) {
  return process.platform === "win32" ? input.replace(/\\/g, "/") : input;
}

/** Pack a gzipped tar through `sh` so POSIX paths work uniformly across Linux, macOS, and Git Bash on Windows. */
function packTar(tarPath, cwd, members = ["."]) {
  return runCapture("sh", [
    "-c",
    'out="$1"; dir="$2"; shift 2; tar -czf "$out" -C "$dir" "$@"',
    "driver",
    posixPath(tarPath),
    posixPath(cwd),
    ...members,
  ]);
}

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCapture(command, args, options = {}) {
  const run = spawnSync(command, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60000,
    ...options,
  });
  return {
    status: run.status,
    stdout: run.stdout ?? "",
    stderr: run.stderr ?? "",
    output: `${run.stdout ?? ""}\n${run.stderr ?? ""}`,
  };
}

/** A tiny gzipped tar with real content, built with the system tar, plus its listing for assertions. */
function makeTarFixture(dir, { meta } = {}) {
  const data = join(dir, "data");
  mkdirSync(join(data, "sub"), { recursive: true });
  writeFileSync(join(data, "hello.txt"), "hello nultron backup\n");
  writeFileSync(join(data, "sub", "second.txt"), "second file\n");
  // backup.sh's verify step requires the embedded desk meta in every archive it produces.
  if (meta) {
    writeFileSync(join(data, "backup-meta.json"), `${JSON.stringify({ desk: meta.desk ?? "stub", createdAt: "stub" })}\n`);
  }
  const tarPath = join(dir, "fixture.tar.gz");
  const tar = packTar(tarPath, data, ["."]);
  assert.equal(tar.status, 0, tar.output);
  return tarPath;
}

function encryptGcm(input, output, key = KEY) {
  const run = runCapture(
    process.execPath,
    [join(SCRIPTS_DIR, "aead-crypt.mjs"), "encrypt", "--in", nativePath(input), "--out", nativePath(output)],
    { env: { ...process.env, BACKUP_KEY: key } },
  );
  assert.equal(run.status, 0, run.output);
  return output;
}

function encryptLegacyCbc(input, output, key = KEY) {
  const run = runCapture(
    "openssl",
    ["enc", "-aes-256-cbc", "-pbkdf2", "-iter", "200000", "-pass", "env:BACKUP_KEY", "-in", nativePath(input), "-out", nativePath(output)],
    { env: { ...process.env, BACKUP_KEY: key } },
  );
  assert.equal(run.status, 0, run.output);
  return output;
}

function tamperedCopy(input, output) {
  const bytes = readFileSync(input);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  writeFileSync(output, bytes);
  return output;
}

/**
 * A fake `docker` that lets the compose wrappers in _common.sh run with no daemon: answers the
 * version probe, prints a container id for `ps`, logs every other invocation one per line into
 * $DOCKER_STUB_LOG, and consumes stdin so piped plaintext never deadlocks the writer.
 */
function installDockerStub(dir) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "docker-stub.log");
  writeFileSync(
    join(bin, "docker"),
    [
      "#!/bin/sh",
      'if [ "$1" = "compose" ] && [ "$2" = "version" ]; then echo "Docker Compose version v2.99.0-stub"; exit 0; fi',
      'printf "%s\\n" "$*" >> "$DOCKER_STUB_LOG"',
      'case "$*" in *"ps -q portal-db"*) echo 0123456789ab ;; esac',
      'if [ "$1" = "ps" ]; then',
      '  # -aq (all containers) answers the app container id; a bare -q (running only)',
      '  # the way restore.sh checks the desk is stopped, answers nothing.',
      '  case "$*" in *-a*|*service*) echo 0123456789ab ;; esac',
      '  exit 0',
      'fi',
      "cat >/dev/null 2>&1 || true",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "docker"), 0o755);
  return { bin, log };
}

/**
 * A fake `docker` for backup.sh's per-desk path: `ps --format ...` answers the desk project
 * names from $STUB_DESKS_FILE, `ps -q` answers a container id, `exec <cid> tar -czf ...`
 * streams the fixture tar at $STUB_TAR, `exec` of anything else consumes stdin and exits 0
 * (the sqlite snapshot, the staging cleanup and the backup-status.json writes), `compose ...`
 * answers nothing (so the portal-dump branch stays off), and `inspect`/`stop`/`start`/`run`
 * are recorded and succeed. Every invocation lands in $DOCKER_STUB_LOG.
 */
function installBackupDockerStub(dir, { desks = [], tarPath }) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "docker-stub.log");
  const desksFile = join(dir, "desks.txt");
  writeFileSync(desksFile, desks.join("\n"));

  writeFileSync(
    join(bin, "docker"),
    [
      "#!/bin/sh",
      'if [ "$1" = "compose" ] && [ "$2" = "version" ]; then echo "Docker Compose version v2.99.0-stub"; exit 0; fi',
      'printf "%s\\n" "$*" >> "$DOCKER_STUB_LOG"',
      'if [ "$1" = "ps" ]; then',
      '  case "$*" in',
      '    *--format*) cat "$STUB_DESKS_FILE" ;;',
      "    # -aq (all containers) and -q filtered for the app service answer the id;",
      "    # a bare -q for the project alone, restore.sh's post-stop check, answers nothing.",
      '    *-a*|*service*) echo 0123456789ab ;;',
      "  esac",
      "  exit 0",
      "fi",
      'if [ "$1" = "inspect" ]; then echo "nultron-web:stub"; exit 0; fi',
      'if [ "$1" = "exec" ]; then',
      '  case "$*" in',
      '    *"tar -czf"*) cat "$STUB_TAR"; echo "tar_exit=$?" >&2 ;;',
      "    # The stub stages no snapshot, so backup.sh's test -f probe answers false and",
      "    # verify requires only the embedded meta in the static fixture.",
      '    *"test -f"*) exit 1 ;;',
      "    *) cat >/dev/null 2>&1 || true ;;",
      "  esac",
      "  exit 0",
      "fi",
      'if [ "$1" = "compose" ]; then exit 0; fi',
      "cat >/dev/null 2>&1 || true",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "docker"), 0o755);
  return { bin, log, desksFile };
}

/** Run backup.sh or restore.sh with the per-desk stub on PATH and capture everything. */
function runBackupScript(script, args, { desks = [], tarPath, dir, env = {} }) {
  const stub = installBackupDockerStub(dir, { desks, tarPath });
  const tmp = join(dir, "tmp");
  mkdirSync(tmp, { recursive: true });
  const fullEnv = {
    ...process.env,
    PATH: `${posixPath(stub.bin)}:${process.env.PATH}`,
    DOCKER_STUB_LOG: posixPath(stub.log),
    STUB_DESKS_FILE: posixPath(stub.desksFile),
    STUB_TAR: posixPath(tarPath ?? ""),
    TMPDIR: posixPath(tmp),
    BACKUP_KEY: KEY,
    // A local-test run: no bucket anywhere, cos_upload can only fail.
    COS_BACKUP_BUCKET: "",
    ...env,
  };
  delete fullEnv.COS_BACKUP_BUCKET;
  delete fullEnv.BACKUP_HEARTBEAT_URL;
  const run = runCapture("sh", [script, ...args.map(posixPath)], { env: fullEnv });
  let logText = "";
  try {
    logText = readFileSync(stub.log, "utf8");
  } catch {}
  return { ...run, log: stub.log, logText };
}

const DESTRUCTIVE = ["stop", "run", "up", "exec"];

function destructiveCalls(logPath) {
  let lines = [];
  try {
    lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
  return lines.filter((line) => DESTRUCTIVE.some((word) => line.split(" ").includes(word)));
}

/** Run one of the restore scripts with the stubbed docker on PATH and capture everything. */
function runRestoreScript(script, args, { key = KEY, dir }) {
  const stub = installDockerStub(dir);
  const tmp = join(dir, "tmp");
  mkdirSync(tmp, { recursive: true });
  const env = {
    ...process.env,
    PATH: `${posixPath(stub.bin)}:${process.env.PATH}`,
    DOCKER_STUB_LOG: posixPath(stub.log),
    TMPDIR: posixPath(tmp),
  };
  if (key === null) {
    delete env.BACKUP_KEY;
  } else {
    env.BACKUP_KEY = key;
  }
  const run = runCapture("sh", [script, ...args.map(posixPath)], { env });
  return { ...run, log: stub.log };
}

describe("backup/restore shell wiring", () => {
  it("bash -n accepts backup.sh, restore.sh, restore-portal.sh and the k8s encrypt.sh", { skip: !HAS_BASH }, () => {
    const run = runCapture("bash", [
      "-n",
      "webapp-deploy/scripts/backup.sh",
      "webapp-deploy/scripts/restore.sh",
      "webapp-deploy/scripts/restore-portal.sh",
      "webapp-deploy/k8s/base/scripts/encrypt.sh",
    ]);
    assert.equal(run.status, 0, run.output);
  });

  it("backup_format reads the cipher from the first 8 bytes, never the name", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("backup-format-");
    const tarPath = makeTarFixture(dir);
    const gcm = encryptGcm(tarPath, join(dir, "fresh-backup-no-extension"));
    const plain = join(dir, "plain.tar.gz");
    writeFileSync(plain, readFileSync(tarPath));
    const garbage = join(dir, "garbage.enc");
    writeFileSync(garbage, "not a backup at all, just text bytes\n");

    const format = (file) =>
      runCapture("sh", ["-c", ". webapp-deploy/scripts/_backup-crypt.sh && backup_format \"$1\"", "driver", posixPath(file)]);
    assert.equal(format(gcm).stdout.trim(), "gcm");
    assert.equal(format(plain).stdout.trim(), "plain");
    assert.equal(format(garbage).stdout.trim(), "plain");

    if (HAS_OPENSSL) {
      const cbc = encryptLegacyCbc(tarPath, join(dir, "legacy.tar.gz.enc"));
      assert.equal(format(cbc).stdout.trim(), "cbc");
    }
  });

  it("restore.sh restores a fresh AES-256-GCM backup end to end", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-gcm-");
    const backup = encryptGcm(makeTarFixture(dir), join(dir, "nultron-data-test.tar.gz.enc"));
    const run = runRestoreScript("webapp-deploy/scripts/restore.sh", [backup, "--yes"], { dir });
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /restored from/);
    const destructive = destructiveCalls(run.log);
    assert.ok(destructive.some((line) => line.split(" ").includes("stop")), `expected a stop call, saw: ${destructive}`);
    assert.ok(destructive.some((line) => line.split(" ").includes("run")), `expected a run call, saw: ${destructive}`);
  });

  it("restore.sh refuses a tampered GCM backup before any destructive docker call", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-tampered-");
    const backup = encryptGcm(makeTarFixture(dir), join(dir, "good.tar.gz.enc"));
    const bad = tamperedCopy(backup, join(dir, "tampered.tar.gz.enc"));
    const run = runRestoreScript("webapp-deploy/scripts/restore.sh", [bad, "--yes"], { dir });
    assert.notEqual(run.status, 0, "a tampered backup must not restore");
    assert.match(run.output, /could not decrypt/);
    assert.deepEqual(destructiveCalls(run.log), [], "nothing destructive may run after a failed authentication");
  });

  it("restore.sh refuses a GCM backup under the wrong key before any destructive docker call", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-wrongkey-");
    const backup = encryptGcm(makeTarFixture(dir), join(dir, "backup.tar.gz.enc"));
    const run = runRestoreScript("webapp-deploy/scripts/restore.sh", [backup, "--yes"], { dir, key: WRONG_KEY });
    assert.notEqual(run.status, 0);
    assert.deepEqual(destructiveCalls(run.log), []);
  });

  it("restore.sh still restores a legacy openssl CBC backup", { skip: SHELL_OPTS.shellSkip || SHELL_OPTS.opensslSkip }, () => {
    const dir = tempDir("restore-cbc-");
    const backup = encryptLegacyCbc(makeTarFixture(dir), join(dir, "nultron-data-legacy.tar.gz.enc"));
    const run = runRestoreScript("webapp-deploy/scripts/restore.sh", [backup, "--yes"], { dir });
    assert.equal(run.status, 0, run.output);
    assert.ok(destructiveCalls(run.log).length > 0, "the restore should have reached the docker calls");
  });

  it("restore.sh restores a plain tar.gz with no BACKUP_KEY at all", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-plain-");
    const plain = join(dir, "nultron-data-plain.tar.gz");
    writeFileSync(plain, readFileSync(makeTarFixture(dir)));
    const run = runRestoreScript("webapp-deploy/scripts/restore.sh", [plain, "--yes"], { dir, key: null });
    assert.equal(run.status, 0, run.output);
  });

  it("restore.sh refuses a plain tarball disguised with a .enc extension before any destructive docker call", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-disguised-enc-");
    const tarBytes = readFileSync(makeTarFixture(dir));
    for (const name of ["backup.tar.gz.enc", "backup.tar.gz.ENC", "backup.tar.gz.enc.bak"]) {
      const fakeEnc = join(dir, name);
      writeFileSync(fakeEnc, tarBytes);
      const run = runRestoreScript("webapp-deploy/scripts/restore.sh", [fakeEnc, "--yes"], { dir });
      assert.notEqual(run.status, 0, `${name} must be refused`);
      assert.match(run.output, /no encryption header/);
      assert.deepEqual(destructiveCalls(run.log), []);
    }
  });

  it("restore.sh refuses an encrypted backup when BACKUP_KEY is empty", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-nokey-");
    const backup = encryptGcm(makeTarFixture(dir), join(dir, "backup.tar.gz.enc"));
    const run = runRestoreScript("webapp-deploy/scripts/restore.sh", [backup, "--yes"], { dir, key: null });
    assert.notEqual(run.status, 0);
    assert.match(run.output, /BACKUP_KEY/);
    assert.deepEqual(destructiveCalls(run.log), []);
  });

  it("restore-portal.sh restores a fresh GCM dump in its destructive form", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-portal-gcm-");
    const dump = encryptGcm(makeTarFixture(dir), join(dir, "nultron-portal-test.dump.enc"));
    const run = runRestoreScript("webapp-deploy/scripts/restore-portal.sh", [dump, "--yes"], { dir });
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /restored from/);
    const destructive = destructiveCalls(run.log);
    assert.ok(destructive.some((line) => line.split(" ").includes("exec")), `expected pg_restore execs, saw: ${destructive}`);
  });

  it("restore-portal.sh refuses a tampered GCM dump before any destructive docker call", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-portal-tampered-");
    const dump = encryptGcm(makeTarFixture(dir), join(dir, "good.dump.enc"));
    const bad = tamperedCopy(dump, join(dir, "tampered.dump.enc"));
    const run = runRestoreScript("webapp-deploy/scripts/restore-portal.sh", [bad, "--yes"], { dir });
    assert.notEqual(run.status, 0, "a tampered dump must not restore");
    assert.deepEqual(destructiveCalls(run.log), [], "nothing destructive may run after a failed authentication");
  });

  it("restore-portal.sh refuses a file with no encryption header", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-portal-plain-");
    const plain = join(dir, "raw.dump");
    writeFileSync(plain, "PGDMP fake unencrypted dump bytes\n");
    const run = runRestoreScript("webapp-deploy/scripts/restore-portal.sh", [plain, "--yes"], { dir });
    assert.notEqual(run.status, 0);
    assert.match(run.output, /no encryption header/);
  });

  it("backup.sh exits non-zero and writes a failed heartbeat when the offsite upload is skipped (DFIND-168)", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("backup-nobucket-");
    const tarPath = makeTarFixture(dir, { meta: { desk: "nultron-web" } });
    const outDir = join(dir, "backups");
    const run = runBackupScript("webapp-deploy/scripts/backup.sh", [outDir], {
      desks: ["nultron-web"],
      tarPath,
      dir,
    });
    assert.notEqual(run.status, 0, "a skipped upload is a failed backup, not a green run");
    assert.match(run.output, /stays on this server|COS_BACKUP_BUCKET/);
    assert.match(run.output, /backup FAILED for:.*nultron-web/);
    // The desk's backup-status.json write is a `docker exec ... printf` call in the stub log.
    assert.match(run.logText, /backup-status\.json/, "the run must leave a heartbeat file behind");
    assert.match(run.logText, /failed/, "the heartbeat records the failure, not 'ok'");
  });

  it("backup.sh honours BACKUP_REQUIRE_OFFSITE=0 for local tests", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("backup-offsite-off-");
    const tarPath = makeTarFixture(dir, { meta: { desk: "nultron-web" } });
    const outDir = join(dir, "backups");
    const run = runBackupScript("webapp-deploy/scripts/backup.sh", [outDir], {
      desks: ["nultron-web"],
      tarPath,
      dir,
      env: { BACKUP_REQUIRE_OFFSITE: "0" },
    });
    assert.equal(run.status, 0, run.output);
  });

  it("backup.sh archives every desk it discovers, one encrypted archive per desk id (DFIND-169)", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("backup-perdesk-");
    const tarPath = makeTarFixture(dir, { meta: {} });
    const outDir = join(dir, "backups");
    const desks = ["nultron-web", "pusat01", "tester-a"];
    const run = runBackupScript("webapp-deploy/scripts/backup.sh", [outDir], {
      desks,
      tarPath,
      dir,
      env: { BACKUP_REQUIRE_OFFSITE: "0" },
    });
    assert.equal(run.status, 0, run.output);
    for (const desk of desks) {
      const archives = readdirSync(outDir).filter(
        (name) => name.startsWith(`nultron-data-${desk}-`) && name.endsWith(".tar.gz.enc"),
      );
      assert.equal(archives.length, 1, `expected exactly one archive for desk ${desk}, saw ${readdirSync(outDir)}`);
      // Each archive opens only with the key: right key lists the fixture, wrong key refuses.
      const archivePath = join(outDir, archives[0]);
      const good = runCapture(
        "sh",
        ["-c", `node webapp-deploy/scripts/aead-crypt.mjs decrypt --in "$1" | tar -tzf - | grep hello`, "driver", archivePath],
        { env: { ...process.env, BACKUP_KEY: KEY } },
      );
      assert.equal(good.status, 0, `archive for ${desk} should decrypt with BACKUP_KEY: ${good.output}`);
      const bad = runCapture(process.execPath, [
        join(SCRIPTS_DIR, "aead-crypt.mjs"),
        "decrypt",
        "--in",
        archivePath,
      ], { env: { ...process.env, BACKUP_KEY: WRONG_KEY } });
      assert.notEqual(bad.status, 0, `archive for ${desk} must refuse the wrong key`);
    }
    // No key material ever lands in the archives or their names.
    for (const name of readdirSync(outDir)) {
      assert.doesNotMatch(name, /key|secret|master/i, name);
    }
  });

  it("backup.sh drops the staged snapshot copy when archiving fails (r4707956068)", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("backup-leak-");
    const outDir = join(dir, "backups");
    // A tarPath that does not exist: the stub's cat fails, tar_exit=1 reaches backup.sh's
    // strict gate, and the run must still rm -rf its own .backup-staging-<stamp>-<pid> dir.
    const run = runBackupScript("webapp-deploy/scripts/backup.sh", [outDir], {
      desks: ["nultron-web"],
      tarPath: join(dir, "missing.tar.gz"),
      dir,
      env: { BACKUP_REQUIRE_OFFSITE: "0" },
    });
    assert.notEqual(run.status, 0, "a failed archive must fail the run");
    assert.match(run.logText, /rm -rf.*\.backup-staging-/, "the failed run must clean up its staged snapshot dir");
  });

  it("backup.sh respects BACKUP_DESK_GLOB when picking desks", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("backup-glob-");
    const tarPath = makeTarFixture(dir, { meta: {} });
    const outDir = join(dir, "backups");
    const run = runBackupScript("webapp-deploy/scripts/backup.sh", [outDir], {
      desks: ["nultron-web", "pusat01", "pusat02"],
      tarPath,
      dir,
      env: { BACKUP_REQUIRE_OFFSITE: "0", BACKUP_DESK_GLOB: "pusat*" },
    });
    assert.equal(run.status, 0, run.output);
    const names = readdirSync(outDir).join(" ");
    assert.match(names, /nultron-data-pusat01-/);
    assert.match(names, /nultron-data-pusat02-/);
    assert.doesNotMatch(names, /nultron-data-nultron-web-/);
  });

  it("restore.sh restores one named desk, reading the desk id from the archive name", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-perdesk-");
    const tarPath = makeTarFixture(dir);
    const backup = encryptGcm(tarPath, join(dir, "nultron-data-pusat03-20261126T120000Z.tar.gz.enc"));
    const run = runBackupScript("webapp-deploy/scripts/restore.sh", [backup, "--yes"], { dir });
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /restored desk 'pusat03'/);
    assert.match(run.logText, /^stop /m, "the desk's containers must be stopped first");
    assert.match(run.logText, /--volumes-from/, "the restore unpacks over the desk's own volume mounts");
    assert.match(run.logText, /^start /m, "the desk's containers are started again");
  });

  it("restore.sh honours an explicit --desk over the archive name", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-desk-flag-");
    const tarPath = makeTarFixture(dir);
    const backup = encryptGcm(tarPath, join(dir, "nultron-data-oldname-20261126T120000Z.tar.gz.enc"));
    const run = runBackupScript("webapp-deploy/scripts/restore.sh", [backup, "--yes", "--desk", "tester-b"], { dir });
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /restored desk 'tester-b'/);
  });

  it("restore.sh refuses an archive whose embedded desk id does not match --desk", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-meta-mismatch-");
    const data = join(dir, "data");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "backup-meta.json"), '{"desk":"pusat01","createdAt":"stub"}\n');
    const tarPath = join(dir, "withmeta.tar.gz");
    assert.equal(packTar(tarPath, data, ["."]).status, 0);
    // The name claims pusat02; the embedded meta says pusat01. The embedded id wins.
    const backup = encryptGcm(tarPath, join(dir, "nultron-data-pusat02-20261126T120000Z.tar.gz.enc"));
    const run = runBackupScript("webapp-deploy/scripts/restore.sh", [backup, "--yes"], { dir });
    assert.notEqual(run.status, 0, "a renamed archive must not restore into the wrong desk");
    assert.match(run.output, /belongs to desk 'pusat01', not 'pusat02'/);
    assert.doesNotMatch(run.logText, /^stop |^start |--volumes-from/m, "nothing destructive may run after a refused meta");
  });

  it("restore.sh still verifies the ciphertext before touching a named desk", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-perdesk-tampered-");
    const tarPath = makeTarFixture(dir);
    const backup = encryptGcm(tarPath, join(dir, "nultron-data-pusat03-20261126T120000Z.tar.gz.enc"));
    const bad = tamperedCopy(backup, join(dir, "nultron-data-pusat03-20261126T130000Z.tar.gz.enc"));
    const run = runBackupScript("webapp-deploy/scripts/restore.sh", [bad, "--yes"], { dir });
    assert.notEqual(run.status, 0, "a tampered backup must not restore");
    assert.doesNotMatch(run.logText, /^stop |^start |--volumes-from/m, "nothing destructive may run after a failed authentication");
  });

  it("restore.sh ignores a nested tenant backup-meta.json and reads only the exact top-level member (F12-1)", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-nested-meta-");
    const data = join(dir, "data");
    mkdirSync(join(data, "files", "uploads"), { recursive: true });
    writeFileSync(join(data, "files", "uploads", "backup-meta.json"), '{"desk":"pusat02","createdAt":"fake"}\n');
    writeFileSync(join(data, "backup-meta.json"), '{"desk":"pusat01","createdAt":"real"}\n');
    const tarPath = join(dir, "nested-first.tar.gz");
    // Put the nested tenant file before the real top-level backup-meta.json.
    const pack = packTar(tarPath, data, ["./files/uploads/backup-meta.json", "./backup-meta.json"]);
    assert.equal(pack.status, 0, pack.output);
    const backup = encryptGcm(tarPath, join(dir, "nultron-data-pusat01-20261126T120000Z.tar.gz.enc"));
    const ownDesk = runBackupScript("webapp-deploy/scripts/restore.sh", [backup, "--yes", "--desk", "pusat01"], { dir });
    assert.equal(ownDesk.status, 0, ownDesk.output);
    assert.match(ownDesk.output, /restored desk 'pusat01'/);

    const wrongDesk = runBackupScript("webapp-deploy/scripts/restore.sh", [backup, "--yes", "--desk", "pusat02"], { dir });
    assert.notEqual(wrongDesk.status, 0, "nested tenant meta must not authorize restoring pusat01 over pusat02");
    assert.match(wrongDesk.output, /belongs to desk 'pusat01', not 'pusat02'/);
  });

  it("backup.sh verify rejects an archive carrying only a nested backup-meta.json (F12-1)", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("backup-nested-meta-only-");
    const data = join(dir, "data");
    mkdirSync(join(data, "files", "uploads"), { recursive: true });
    writeFileSync(join(data, "files", "uploads", "backup-meta.json"), '{"desk":"pusat02","createdAt":"fake"}\n');
    const tarPath = join(dir, "nested-only.tar.gz");
    assert.equal(packTar(tarPath, data, ["./files/uploads/backup-meta.json"]).status, 0);
    const outDir = join(dir, "backups");
    const run = runBackupScript("webapp-deploy/scripts/backup.sh", [outDir], {
      desks: ["pusat01"],
      tarPath,
      dir,
      env: { BACKUP_REQUIRE_OFFSITE: "0" },
    });
    assert.notEqual(run.status, 0, "a nested tenant backup-meta.json must not pass backup verification");
    assert.match(run.output, /backup FAILED for:.*pusat01/);
  });

  it("backup.sh fails the desk when write_desk_meta fails (F12-1)", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("backup-meta-write-fail-");
    const tarPath = makeTarFixture(dir, { meta: { desk: "pusat01" } });
    const outDir = join(dir, "backups");
    const stub = installBackupDockerStub(dir, { desks: ["pusat01"], tarPath });
    // Replace stub docker so the backup-meta.json write exits 1.
    const dockerPath = join(stub.bin, "docker");
    const orig = readFileSync(dockerPath, "utf8");
    writeFileSync(
      dockerPath,
      orig.replace(
        '*"test -f"*) exit 1 ;;',
        '*"test -f"*) exit 1 ;;\n    *"backup-meta.json"*) exit 1 ;;',
      ),
    );
    chmodSync(dockerPath, 0o755);
    const tmp = join(dir, "tmp");
    mkdirSync(tmp, { recursive: true });
    const run = runCapture("sh", ["webapp-deploy/scripts/backup.sh", posixPath(outDir)], {
      env: {
        ...process.env,
        PATH: `${posixPath(stub.bin)}:${process.env.PATH}`,
        DOCKER_STUB_LOG: posixPath(stub.log),
        STUB_DESKS_FILE: posixPath(stub.desksFile),
        STUB_TAR: posixPath(tarPath),
        TMPDIR: posixPath(tmp),
        BACKUP_KEY: KEY,
        BACKUP_REQUIRE_OFFSITE: "0",
      },
    });
    assert.notEqual(run.status, 0, "write_desk_meta failure must fail the desk backup");
    assert.match(run.output, /could not write backup-meta\.json/);
  });

  it("restore.sh promotes only the snapshot recorded in backup-meta.json snapDir and refuses ambiguous multi-stage archives without snapDir (F12-2)", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("restore-snapdir-");
    const data = join(dir, "data");
    const ownStage = ".backup-staging-20260101T000000Z-1";
    const otherStage = ".backup-staging-20260101T000500Z-2";
    mkdirSync(join(data, ownStage), { recursive: true });
    mkdirSync(join(data, otherStage), { recursive: true });
    writeFileSync(join(data, ownStage, "agentforge.sqlite"), "OWN-SNAPSHOT");
    writeFileSync(join(data, otherStage, "agentforge.sqlite"), "OTHER-RUN-SNAPSHOT");
    writeFileSync(
      join(data, "backup-meta.json"),
      `${JSON.stringify({ desk: "pusat01", createdAt: "20260101T000000Z", snapDir: ownStage })}\n`,
    );

    const tarWithSnapDir = join(dir, "with-snapdir.tar.gz");
    assert.equal(packTar(tarWithSnapDir, data, ["."]).status, 0);

    // Run restore.sh with a stub docker that actually unpacks stdin into a local target dir.
    const unpackDir = join(dir, "unpacked");
    mkdirSync(unpackDir, { recursive: true });
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const dockerStub = join(bin, "docker");
    const dockerLog = join(dir, "docker-snapdir.log");
    writeFileSync(
      dockerStub,
      [
        "#!/bin/sh",
        'if [ "$1" = "compose" ] && [ "$2" = "version" ]; then echo "Docker Compose version v2.99.0-stub"; exit 0; fi',
        'printf "%s\\n" "$*" >> "$DOCKER_STUB_LOG"',
        'if [ "$1" = "ps" ]; then case "$*" in *-a*|*service*) echo 0123456789ab ;; esac; exit 0; fi',
        'if [ "$1" = "inspect" ]; then echo "nultron-web:stub"; exit 0; fi',
        'if [ "$1" = "run" ]; then',
        '  _snap_env=""',
        '  while [ $# -gt 0 ]; do',
        '    case "$1" in',
        '      -e) shift; _snap_env="$1" ;;',
        '      -c) shift; _script="$1"; break ;;',
        '    esac',
        '    shift',
        '  done',
        `  _rewritten="$(printf '%s' "$_script" | sed 's|/data|${posixPath(unpackDir)}|g; s|chown -R node:node.*|true|g')"`,
        '  env "$_snap_env" sh -c "$_rewritten"',
        '  exit $?',
        'fi',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(dockerStub, 0o755);

    const backupGood = encryptGcm(tarWithSnapDir, join(dir, "nultron-data-pusat01-20260101T000000Z.tar.gz.enc"));
    const tmp = join(dir, "tmp");
    mkdirSync(tmp, { recursive: true });
    const env = {
      ...process.env,
      PATH: `${posixPath(bin)}:${process.env.PATH}`,
      DOCKER_STUB_LOG: posixPath(dockerLog),
      TMPDIR: posixPath(tmp),
      BACKUP_KEY: KEY,
    };
    const goodRun = runCapture("sh", ["webapp-deploy/scripts/restore.sh", posixPath(backupGood), "--yes", "--desk", "pusat01"], { env });
    assert.equal(goodRun.status, 0, goodRun.output);
    assert.equal(readFileSync(join(unpackDir, "agentforge.sqlite"), "utf8"), "OWN-SNAPSHOT");
    assert.deepEqual(
      readdirSync(unpackDir).filter((name) => name.startsWith(".backup-staging")),
      [],
      "all staging dirs must be cleaned after restore",
    );

    // Without snapDir in backup-meta.json, two staging dirs must refuse BEFORE stopping containers or wiping /data.
    writeFileSync(dockerLog, "");
    writeFileSync(join(data, "backup-meta.json"), '{"desk":"pusat01","createdAt":"20260101T000000Z"}\n');
    const tarAmbiguous = join(dir, "ambiguous.tar.gz");
    assert.equal(packTar(tarAmbiguous, data, ["."]).status, 0);
    const backupAmbiguous = encryptGcm(tarAmbiguous, join(dir, "nultron-data-pusat01-20260101T000001Z.tar.gz.enc"));
    const badRun = runCapture("sh", ["webapp-deploy/scripts/restore.sh", posixPath(backupAmbiguous), "--yes", "--desk", "pusat01"], { env });
    assert.notEqual(badRun.status, 0, "ambiguous multi-stage archive without snapDir must fail closed");
    assert.match(badRun.output, /multiple \.backup-staging snapshots/);
    assert.deepEqual(destructiveCalls(dockerLog), [], "ambiguous archive must fail before stopping containers or wiping /data");
    assert.equal(readFileSync(join(unpackDir, "agentforge.sqlite"), "utf8"), "OWN-SNAPSHOT");

    // Compose fallback (no --desk, no desk in archive name or meta): ambiguous archive also fails BEFORE dc stop/run.
    writeFileSync(dockerLog, "");
    writeFileSync(join(data, "backup-meta.json"), '{"createdAt":"20260101T000000Z"}\n');
    const tarAmbiguousFallback = join(dir, "ambiguous-fallback.tar.gz");
    assert.equal(packTar(tarAmbiguousFallback, data, ["."]).status, 0);
    const backupFallback = encryptGcm(tarAmbiguousFallback, join(dir, "legacy-ambiguous.tar.gz.enc"));
    const badFallback = runCapture("sh", ["webapp-deploy/scripts/restore.sh", posixPath(backupFallback), "--yes"], { env });
    assert.notEqual(badFallback.status, 0, "compose-fallback ambiguous multi-stage archive must fail closed");
    assert.match(badFallback.output, /multiple \.backup-staging snapshots/);
    assert.deepEqual(destructiveCalls(dockerLog), [], "compose-fallback ambiguous archive must fail before dc stop/run");

    // Missing META_SNAP_DIR/agentforge.sqlite (e.g. meta names a different snapDir than the archive carries) must fail BEFORE wiping /data.
    writeFileSync(dockerLog, "");
    writeFileSync(
      join(data, "backup-meta.json"),
      '{"desk":"pusat01","createdAt":"20260101T000000Z","snapDir":".backup-staging-20260101T999999Z-42"}\n',
    );
    const tarMissingSnap = join(dir, "missing-snap.tar.gz");
    assert.equal(packTar(tarMissingSnap, data, ["."]).status, 0);
    const backupMissingSnap = encryptGcm(tarMissingSnap, join(dir, "nultron-data-pusat01-20260101T000002Z.tar.gz.enc"));
    const missingSnapRun = runCapture("sh", ["webapp-deploy/scripts/restore.sh", posixPath(backupMissingSnap), "--yes", "--desk", "pusat01"], { env });
    assert.notEqual(missingSnapRun.status, 0, "archive missing its declared snapDir snapshot must fail closed");
    assert.match(missingSnapRun.output, /absent from the archive/);
    assert.deepEqual(destructiveCalls(dockerLog), [], "missing declared snapshot must fail before stopping containers or wiping /data");
    assert.equal(readFileSync(join(unpackDir, "agentforge.sqlite"), "utf8"), "OWN-SNAPSHOT");

    // Invalid snapDir value in backup-meta.json must fail closed BEFORE any destructive docker call.
    writeFileSync(dockerLog, "");
    writeFileSync(
      join(data, "backup-meta.json"),
      '{"desk":"pusat01","createdAt":"20260101T000000Z","snapDir":"../evil"}\n',
    );
    const tarBadSnap = join(dir, "bad-snapdir.tar.gz");
    assert.equal(packTar(tarBadSnap, data, ["."]).status, 0);
    const backupBadSnap = encryptGcm(tarBadSnap, join(dir, "nultron-data-pusat01-20260101T000003Z.tar.gz.enc"));
    const badSnapRun = runCapture("sh", ["webapp-deploy/scripts/restore.sh", posixPath(backupBadSnap), "--yes", "--desk", "pusat01"], { env });
    assert.notEqual(badSnapRun.status, 0, "invalid snapDir metadata must fail closed");
    assert.match(badSnapRun.output, /invalid snapDir/);
    assert.deepEqual(destructiveCalls(dockerLog), []);
  });

  it("backup.sh keeps per-run backup-meta.json private inside SNAP_DIR and excludes overlapping .backup-staging-* dirs (F12-2)", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("backup-overlap-stage-");
    const data = join(dir, "data");
    const otherStage = ".backup-staging-20250101T000000Z-99999";
    mkdirSync(join(data, otherStage), { recursive: true });
    writeFileSync(join(data, otherStage, "agentforge.sqlite"), "OTHER-RUN-SNAPSHOT");
    // Pre-existing shared /data/backup-meta.json from an overlapping/legacy run must be ignored and untouched.
    const staleSharedMeta = `{"desk":"pusat01","createdAt":"20250101T000000Z","snapDir":"${otherStage}"}\n`;
    writeFileSync(join(data, "backup-meta.json"), staleSharedMeta);
    writeFileSync(join(data, "hello.txt"), "desk content\n");
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const dockerStub = join(bin, "docker");
    writeFileSync(
      dockerStub,
      [
        "#!/bin/sh",
        'if [ "$1" = "compose" ] && [ "$2" = "version" ]; then echo "Docker Compose version v2.99.0-stub"; exit 0; fi',
        'if [ "$1" = "ps" ]; then',
        '  case "$*" in *--format*) echo "pusat01" ;; *-a*|*service*) echo "cid_pusat01" ;; esac',
        "  exit 0",
        "fi",
        'if [ "$1" = "exec" ]; then',
        "  shift",
        '  _env_snap=""',
        '  while [ $# -gt 0 ]; do',
        '    case "$1" in',
        '      -i|-T) shift ;;',
        '      -e) shift; case "$1" in SNAP_DIR=*) _env_snap="${1#SNAP_DIR=}" ;; esac; shift ;;',
        '      *) break ;;',
        "    esac",
        "  done",
        "  shift",
        '  if [ "$1" = "sh" ] && [ "$2" = "-s" ]; then',
        `    mkdir -p "${posixPath(data)}/$_env_snap" && printf 'OWN-SNAPSHOT' > "${posixPath(data)}/$_env_snap/agentforge.sqlite"`,
        "    cat >/dev/null 2>&1 || true",
        "    exit 0",
        "  fi",
        `  AGENTFORGE_DATA_DIR="${posixPath(data)}" SNAP_DIR="$_env_snap" "$@"`,
        "  exit $?",
        "fi",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(dockerStub, 0o755);
    const outDir = join(dir, "backups");
    const tmp = join(dir, "tmp");
    mkdirSync(tmp, { recursive: true });
    const run = runCapture("sh", ["webapp-deploy/scripts/backup.sh", posixPath(outDir)], {
      env: {
        ...process.env,
        PATH: `${posixPath(bin)}:${process.env.PATH}`,
        TMPDIR: posixPath(tmp),
        BACKUP_KEY: KEY,
        BACKUP_REQUIRE_OFFSITE: "0",
      },
    });
    assert.equal(run.status, 0, run.output);
    // The shared /data/backup-meta.json was never overwritten by this run.
    assert.equal(readFileSync(join(data, "backup-meta.json"), "utf8"), staleSharedMeta);
    const archives = readdirSync(outDir).filter((n) => n.startsWith("nultron-data-pusat01-") && n.endsWith(".tar.gz.enc"));
    assert.equal(archives.length, 1);
    const archivePath = join(outDir, archives[0]);
    const listed = runCapture(
      "sh",
      ["-c", 'node webapp-deploy/scripts/aead-crypt.mjs decrypt --in "$1" | tar -tzf -', "driver", archivePath],
      { env: { ...process.env, BACKUP_KEY: KEY } },
    );
    assert.equal(listed.status, 0, listed.output);
    assert.doesNotMatch(listed.stdout, new RegExp(otherStage), "overlapping backup staging dir must be excluded");
    assert.match(listed.stdout, /\.backup-staging-\d{8}T\d{6}Z-\d+\/agentforge\.sqlite/);
    assert.doesNotMatch(listed.stdout, /\.backup-staging-[^/]+\/backup-meta\.json/, "private meta must only appear at top-level ./backup-meta.json");
    const metaOut = runCapture(
      "sh",
      ["-c", 'node webapp-deploy/scripts/aead-crypt.mjs decrypt --in "$1" | tar -xzf - -O ./backup-meta.json', "driver", archivePath],
      { env: { ...process.env, BACKUP_KEY: KEY } },
    );
    assert.equal(metaOut.status, 0, metaOut.output);
    const meta = JSON.parse(metaOut.stdout.trim());
    assert.equal(meta.desk, "pusat01");
    assert.match(meta.snapDir, /^\.backup-staging-\d{8}T\d{6}Z-\d+$/);
    assert.notEqual(meta.snapDir, otherStage);
  });

  it("backup.sh verify rejects an archive whose embedded backup-meta.json snapDir does not match the staged snapshot", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("backup-snapdir-mismatch-");
    const data = join(dir, "data");
    mkdirSync(join(data, ".backup-staging-20260101T000000Z-1"), { recursive: true });
    writeFileSync(join(data, ".backup-staging-20260101T000000Z-1", "agentforge.sqlite"), "SNAP");
    writeFileSync(
      join(data, "backup-meta.json"),
      '{"desk":"pusat01","createdAt":"20260101T000000Z","snapDir":".backup-staging-20260101T000000Z-OTHER"}\n',
    );
    const tarPath = join(dir, "mismatched-snapdir.tar.gz");
    assert.equal(packTar(tarPath, data, ["."]).status, 0);
    const outDir = join(dir, "backups");
    const run = runBackupScript("webapp-deploy/scripts/backup.sh", [outDir], {
      desks: ["pusat01"],
      tarPath,
      dir,
      env: { BACKUP_REQUIRE_OFFSITE: "0" },
    });
    assert.notEqual(run.status, 0, "mismatched snapDir in backup-meta.json must fail backup verification");
    assert.match(run.output, /did not decrypt and untar cleanly/);
    assert.deepEqual(
      readdirSync(outDir).filter((n) => n.endsWith(".tar.gz.enc")),
      [],
      "failed verification must delete the mismatched archive",
    );
  });

  it("backup.sh self-check fails when a byte in the last AEAD chunk is flipped even though backup-meta.json sits in chunk 0 (DFIND-204)", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("backup-corrupt-tail-");
    const data = join(dir, "data");
    mkdirSync(data, { recursive: true });
    // Put backup-meta.json first, then >128 KiB of incompressible random bytes so the gzipped tar
    // spans multiple 64 KiB AEAD chunks with backup-meta.json completely inside chunk 0.
    writeFileSync(join(data, "backup-meta.json"), '{"desk":"pusat01","createdAt":"stub"}\n');
    writeFileSync(join(data, "payload.bin"), randomBytes(140 * 1024));
    const tarPath = join(dir, "multichunk.tar.gz");
    const pack = packTar(tarPath, data, ["./backup-meta.json", "./payload.bin"]);
    assert.equal(pack.status, 0, pack.output);

    const outDir = join(dir, "backups");
    mkdirSync(outDir, { recursive: true });
    const stub = installBackupDockerStub(dir, { desks: ["pusat01"], tarPath });
    // Corrupt the last byte of the newly encrypted archive during _clean_stage (right between
    // encryption and backup.sh's verify step).
    const dockerPath = join(stub.bin, "docker");
    const orig = readFileSync(dockerPath, "utf8");
    const tamperSnippet = [
      '    *"rm -rf"*)',
      `      node -e 'const fs=require("node:fs"),p=require("node:path");const d=${JSON.stringify(nativePath(outDir))};for(const f of fs.readdirSync(d)){if(f.endsWith(".tar.gz.enc")){const fp=p.join(d,f);const b=fs.readFileSync(fp);b[b.length-1]^=0xff;fs.writeFileSync(fp,b);}}'`,
      "      ;;",
    ].join("\n");
    writeFileSync(dockerPath, orig.replace('    *"test -f"*) exit 1 ;;', `    *"test -f"*) exit 1 ;;\n${tamperSnippet}`));
    chmodSync(dockerPath, 0o755);

    const tmp = join(dir, "tmp");
    mkdirSync(tmp, { recursive: true });
    const run = runCapture("sh", ["webapp-deploy/scripts/backup.sh", posixPath(outDir)], {
      env: {
        ...process.env,
        PATH: `${posixPath(stub.bin)}:${process.env.PATH}`,
        DOCKER_STUB_LOG: posixPath(stub.log),
        STUB_DESKS_FILE: posixPath(stub.desksFile),
        STUB_TAR: posixPath(tarPath),
        TMPDIR: posixPath(tmp),
        BACKUP_KEY: KEY,
        BACKUP_REQUIRE_OFFSITE: "0",
      },
    });
    assert.notEqual(run.status, 0, "a corrupted final AEAD chunk must fail backup.sh self-check");
    assert.match(run.output, /did not decrypt and untar cleanly/);
    assert.match(run.output, /backup FAILED for:.*pusat01/);
    assert.deepEqual(
      readdirSync(outDir).filter((n) => n.endsWith(".tar.gz.enc")),
      [],
      "failed verification must not leave a corrupted archive behind",
    );
  });

  it("backup.sh fails and removes the dump when pg_dump exits non-zero after emitting partial data (DFIND-204)", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("backup-pgdump-fail-");
    const tarPath = makeTarFixture(dir, { meta: { desk: "pusat01" } });
    const outDir = join(dir, "backups");
    mkdirSync(outDir, { recursive: true });
    const stub = installBackupDockerStub(dir, { desks: ["pusat01"], tarPath });
    const dockerPath = join(stub.bin, "docker");
    const orig = readFileSync(dockerPath, "utf8");
    const portalStub = [
      'if [ "$1" = "compose" ]; then',
      '  case "$*" in',
      '    *"ps -q portal-db"*) echo "cid_portal_db"; exit 0 ;;',
      '    *"pg_dump"*) printf "PGDMP partial truncated dump\\n"; exit 2 ;;',
      "  esac",
      "  exit 0",
      "fi",
    ].join("\n");
    writeFileSync(dockerPath, orig.replace('if [ "$1" = "compose" ]; then exit 0; fi', portalStub));
    chmodSync(dockerPath, 0o755);

    const tmp = join(dir, "tmp");
    mkdirSync(tmp, { recursive: true });
    const run = runCapture("sh", ["webapp-deploy/scripts/backup.sh", posixPath(outDir)], {
      env: {
        ...process.env,
        PATH: `${posixPath(stub.bin)}:${process.env.PATH}`,
        DOCKER_STUB_LOG: posixPath(stub.log),
        STUB_DESKS_FILE: posixPath(stub.desksFile),
        STUB_TAR: posixPath(tarPath),
        TMPDIR: posixPath(tmp),
        BACKUP_KEY: KEY,
        BACKUP_PORTAL: "1",
        BACKUP_REQUIRE_OFFSITE: "0",
      },
    });
    assert.notEqual(run.status, 0, "pg_dump exiting 2 mid-stream must fail backup.sh");
    assert.match(run.output, /pg_dump exit=2/);
    assert.deepEqual(
      readdirSync(outDir).filter((n) => n.endsWith(".dump.enc")),
      [],
      "a truncated portal dump must be removed on pg_dump failure",
    );
  });

  it("k8s encrypt.sh exits non-zero and removes $OUT when tar exits 2 after emitting data (DFIND-203)", { skip: SHELL_OPTS.shellSkip }, () => {
    const dir = tempDir("k8s-encrypt-tar-fail-");
    const tarPath = makeTarFixture(dir, { meta: { desk: "k8s" } });
    const outDir = join(dir, "backups");
    mkdirSync(outDir, { recursive: true });
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const realTar = runCapture("sh", ["-c", "command -v tar"]).stdout.trim();
    assert.ok(realTar, "system tar path must resolve");

    const fakeTar = join(bin, "tar");
    const fakeTarLog = join(dir, "fake-tar.log");
    writeFileSync(
      fakeTar,
      [
        "#!/bin/sh",
        'if [ "$1" = "-czf" ]; then',
        '  printf "czf exit=%s\\n" "$FAKE_TAR_EXIT" >> "$FAKE_TAR_LOG"',
        '  cat "$STUB_TAR"',
        '  exit "$FAKE_TAR_EXIT"',
        "fi",
        `exec "${realTar}" "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(fakeTar, 0o755);

    const baseEnv = {
      ...process.env,
      FAKE_BIN: posixPath(bin),
      STUB_TAR: posixPath(tarPath),
      FAKE_TAR_LOG: posixPath(fakeTarLog),
      BACKUP_OUT_DIR: posixPath(outDir),
      BACKUP_KEY: KEY,
      AEAD_CRYPT_SCRIPT: posixPath(join(SCRIPTS_DIR, "aead-crypt.mjs")),
    };

    // Prepend FAKE_BIN inside sh so Git\bin\sh.exe (which prepends /usr/bin on startup on Windows)
    // cannot shadow our stub tar with /usr/bin/tar.
    const runEncrypt = (fakeTarExit) =>
      runCapture(
        "sh",
        ["-c", 'PATH="$FAKE_BIN:$PATH"; export PATH; exec "$(command -v sh)" webapp-deploy/k8s/base/scripts/encrypt.sh'],
        { env: { ...baseEnv, FAKE_TAR_EXIT: String(fakeTarExit) } },
      );

    const failRun = runEncrypt(2);
    assert.notEqual(failRun.status, 0, "encrypt.sh must fail when tar exits 2 after writing bytes");
    assert.match(failRun.output, /tar exit=2/);
    assert.match(readFileSync(fakeTarLog, "utf8"), /czf exit=2/, "fake tar must actually run and emit data before exiting 2");
    assert.deepEqual(readdirSync(outDir), [], "encrypt.sh must remove $OUT and leave no scratch files on tar failure");

    // Control: when tar exits 0, encrypt.sh succeeds, streams decrypt|tar without writing plaintext
    // VERIFY_TMP to persistent $OUT_DIR, and leaves only the archive.
    const okRun = runEncrypt(0);
    assert.equal(okRun.status, 0, okRun.output);
    assert.match(readFileSync(fakeTarLog, "utf8"), /czf exit=0/);
    const created = readdirSync(outDir);
    assert.equal(created.length, 1, `expected only the encrypted archive, saw ${created}`);
    assert.match(created[0], /^nultron-data-.*\.tar\.gz\.enc$/);
  });

  it("k8s encrypt.sh streams verification without writing plaintext VERIFY_TMP to $OUT_DIR and rejects corrupted tail chunks", { skip: SHELL_OPTS.shellSkip }, () => {
    const encryptSrc = readFileSync(join(REPO_ROOT, "webapp-deploy/k8s/base/scripts/encrypt.sh"), "utf8");
    assert.doesNotMatch(encryptSrc, /VERIFY_TMP/, "encrypt.sh must not write plaintext VERIFY_TMP to persistent /backups");
    assert.match(encryptSrc, /aead-crypt|AEAD_CRYPT.*decrypt.*--in.*\|.*tar -tzf -/s);

    // Corrupt the final AEAD chunk right before verification (when fake tar -tzf - runs) and ensure
    // encrypt.sh fails closed via DEC_RC + removes $OUT with zero scratch files left.
    const dir = tempDir("k8s-encrypt-stream-verify-");
    const data = join(dir, "data");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "a.txt"), "hello\n");
    writeFileSync(join(data, "payload.bin"), randomBytes(140 * 1024));
    const tarPath = join(dir, "multi.tar.gz");
    assert.equal(packTar(tarPath, data, ["./a.txt", "./payload.bin"]).status, 0);

    const outDir = join(dir, "backups");
    mkdirSync(outDir, { recursive: true });
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const realTar = runCapture("sh", ["-c", "command -v tar"]).stdout.trim();
    const fakeTar = join(bin, "tar");
    const verifyCheckLog = join(dir, "verify-check.log");
    writeFileSync(
      fakeTar,
      [
        "#!/bin/sh",
        'if [ "$1" = "-czf" ]; then',
        '  cat "$STUB_TAR"',
        "  exit 0",
        "fi",
        'if [ "$1" = "-tzf" ] && [ "$2" = "-" ]; then',
        // Record any .verify* plaintext files in $BACKUP_OUT_DIR during verify (must be none).
        '  ls -A "$BACKUP_OUT_DIR" >> "$VERIFY_CHECK_LOG"',
        `  exec "${realTar}" "$@"`,
        "fi",
        `exec "${realTar}" "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(fakeTar, 0o755);

    const runOk = runCapture(
      "sh",
      ["-c", 'PATH="$FAKE_BIN:$PATH"; export PATH; exec "$(command -v sh)" webapp-deploy/k8s/base/scripts/encrypt.sh'],
      {
        env: {
          ...process.env,
          FAKE_BIN: posixPath(bin),
          STUB_TAR: posixPath(tarPath),
          VERIFY_CHECK_LOG: posixPath(verifyCheckLog),
          BACKUP_OUT_DIR: posixPath(outDir),
          BACKUP_KEY: KEY,
          AEAD_CRYPT_SCRIPT: posixPath(join(SCRIPTS_DIR, "aead-crypt.mjs")),
        },
      },
    );
    assert.equal(runOk.status, 0, runOk.output);
    const seenDuringVerify = readFileSync(verifyCheckLog, "utf8");
    assert.doesNotMatch(seenDuringVerify, /\.verify.*\.tar\.gz/, "no plaintext tar.gz may exist on /backups during verify");
    assert.equal(readdirSync(outDir).length, 1);

    // Now corrupt the final AEAD chunk right after encrypt completes and verify streaming
    // decrypt | tar -tzf - fails via DEC_RC, removes $OUT, and leaves zero scratch files.
    const corruptOutDir = join(dir, "backups-corrupt");
    mkdirSync(corruptOutDir, { recursive: true });
    const tamperWrapper = join(dir, "tamper-aead.mjs");
    writeFileSync(
      tamperWrapper,
      [
        'import { spawnSync } from "node:child_process";',
        'import { readFileSync, writeFileSync } from "node:fs";',
        `const real = ${JSON.stringify(nativePath(join(SCRIPTS_DIR, "aead-crypt.mjs")))};`,
        "const args = process.argv.slice(2);",
        'const r = spawnSync(process.execPath, [real, ...args], { stdio: "inherit" });',
        'if (r.status === 0 && args[0] === "encrypt") {',
        '  const outIdx = args.indexOf("--out");',
        "  if (outIdx >= 0 && args[outIdx + 1]) {",
        "    const buf = readFileSync(args[outIdx + 1]);",
        "    buf[buf.length - 1] ^= 0xff;",
        "    writeFileSync(args[outIdx + 1], buf);",
        "  }",
        "}",
        "process.exit(r.status ?? 1);",
        "",
      ].join("\n"),
    );
    const runCorrupt = runCapture(
      "sh",
      ["-c", 'PATH="$FAKE_BIN:$PATH"; export PATH; exec "$(command -v sh)" webapp-deploy/k8s/base/scripts/encrypt.sh'],
      {
        env: {
          ...process.env,
          FAKE_BIN: posixPath(bin),
          STUB_TAR: posixPath(tarPath),
          VERIFY_CHECK_LOG: posixPath(verifyCheckLog),
          BACKUP_OUT_DIR: posixPath(corruptOutDir),
          BACKUP_KEY: KEY,
          AEAD_CRYPT_SCRIPT: posixPath(tamperWrapper),
        },
      },
    );
    assert.notEqual(runCorrupt.status, 0, "corrupted final AEAD chunk must fail k8s encrypt.sh streaming verification");
    assert.match(runCorrupt.output, /did not decrypt cleanly/);
    assert.deepEqual(readdirSync(corruptOutDir), [], "failed verification must remove $OUT and leave zero scratch files");
  });

  it("backup.sh and restore-portal.sh scrub portal.env secrets via env -i on every portal-db exec", { skip: SHELL_OPTS.shellSkip }, () => {
    const backupSrc = readFileSync(join(SCRIPTS_DIR, "backup.sh"), "utf8");
    const restorePortalSrc = readFileSync(join(SCRIPTS_DIR, "restore-portal.sh"), "utf8");
    for (const [label, src] of [
      ["backup.sh", backupSrc],
      ["restore-portal.sh", restorePortalSrc],
    ]) {
      const execLines = src.split(/\r?\n/).filter((line) => /dc exec\b.*portal-db/.test(line));
      assert.ok(execLines.length > 0, `${label}: expected at least one portal-db exec`);
      for (const line of execLines) {
        assert.match(line, /exec env -i PATH="\$PATH"/, `${label}: portal-db exec must scrub env via env -i: ${line}`);
      }
    }

    // End-to-end proof: execute the wrapped command in a stubbed portal-db container carrying
    // PORTAL_OIDC_* and PORTAL_SIGNING_KEY and verify pg_dump / pg_restore / psql see none of them.
    const dir = tempDir("portal-db-env-scrub-");
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    for (const tool of ["pg_dump", "pg_restore", "psql"]) {
      const p = join(bin, tool);
      writeFileSync(
        p,
        [
          "#!/bin/sh",
          'for _v in PORTAL_SIGNING_KEY PORTAL_OIDC_GOOGLE_CLIENT_SECRET PORTAL_OIDC_MICROSOFT_CLIENT_SECRET PORTAL_SMTP_PASS PORTAL_POSTGRES_PASSWORD; do',
          '  if [ -n "$(printenv "$_v" 2>/dev/null || true)" ]; then echo "LEAKED $_v" >&2; exit 99; fi',
          "done",
          'if [ "$(basename "$0")" = "pg_dump" ]; then printf "PGDMP-CLEAN-DUMP\\n"; else cat >/dev/null 2>&1 || true; fi',
          "exit 0",
          "",
        ].join("\n"),
      );
      chmodSync(p, 0o755);
    }
    const tarPath = makeTarFixture(dir, { meta: { desk: "pusat01" } });
    const outDir = join(dir, "backups");
    mkdirSync(outDir, { recursive: true });
    const stub = installBackupDockerStub(dir, { desks: ["pusat01"], tarPath });
    const dockerPath = join(stub.bin, "docker");
    const orig = readFileSync(dockerPath, "utf8");
    // When `docker compose ... exec -T portal-db ...` runs, execute the command with simulated
    // leaked portal.env secrets present in the container environment.
    const portalExecStub = [
      'if [ "$1" = "compose" ]; then',
      '  case "$*" in',
      '    *"ps -q portal-db"*) echo "cid_portal_db"; exit 0 ;;',
      '    *"exec -T portal-db"*)',
      '      while [ $# -gt 0 ] && [ "$1" != "portal-db" ]; do shift; done',
      "      shift",
      `      PATH="${posixPath(bin)}:$PATH" \\`,
      '      PORTAL_SIGNING_KEY="secret-signing" \\',
      '      PORTAL_OIDC_GOOGLE_CLIENT_SECRET="secret-google" \\',
      '      PORTAL_OIDC_MICROSOFT_CLIENT_SECRET="secret-ms" \\',
      '      PORTAL_SMTP_PASS="secret-smtp" \\',
      '      PORTAL_POSTGRES_PASSWORD="secret-pg" \\',
      '      "$@"',
      "      exit $?",
      "      ;;",
      "  esac",
      "  exit 0",
      "fi",
    ].join("\n");
    writeFileSync(dockerPath, orig.replace('if [ "$1" = "compose" ]; then exit 0; fi', portalExecStub));
    chmodSync(dockerPath, 0o755);

    const tmp = join(dir, "tmp");
    mkdirSync(tmp, { recursive: true });
    const env = {
      ...process.env,
      PATH: `${posixPath(stub.bin)}:${process.env.PATH}`,
      DOCKER_STUB_LOG: posixPath(stub.log),
      STUB_DESKS_FILE: posixPath(stub.desksFile),
      STUB_TAR: posixPath(tarPath),
      TMPDIR: posixPath(tmp),
      BACKUP_KEY: KEY,
      BACKUP_PORTAL: "1",
      BACKUP_REQUIRE_OFFSITE: "0",
    };
    const backupRun = runCapture("sh", ["webapp-deploy/scripts/backup.sh", posixPath(outDir)], { env });
    assert.equal(backupRun.status, 0, backupRun.output);
    const dumps = readdirSync(outDir).filter((n) => n.endsWith(".dump.enc"));
    assert.equal(dumps.length, 1);

    const restoreRun = runCapture(
      "sh",
      ["webapp-deploy/scripts/restore-portal.sh", posixPath(join(outDir, dumps[0])), "--yes"],
      { env },
    );
    assert.equal(restoreRun.status, 0, restoreRun.output);
  });
});

describe("kubernetes backup wiring", () => {
  it("keeps the k8s copy of aead-crypt.mjs byte-identical to webapp-deploy/scripts", () => {
    const canonical = readFileSync(join(SCRIPTS_DIR, "aead-crypt.mjs"));
    const copy = readFileSync(join(REPO_ROOT, "webapp-deploy/k8s/base/scripts/aead-crypt.mjs"));
    assert.ok(canonical.equals(copy), "webapp-deploy/k8s/base/scripts/aead-crypt.mjs drifted from webapp-deploy/scripts/aead-crypt.mjs");
  });

  it("generates the backup scripts ConfigMap with aead-crypt.mjs in it", () => {
    const kustomization = readFileSync(join(REPO_ROOT, "webapp-deploy/k8s/base/kustomization.yaml"), "utf8");
    assert.match(kustomization, /aead-crypt\.mjs=scripts\/aead-crypt\.mjs/);
  });

  it("pins the CronJob archive container to the Dockerfile's node image, not postgres", () => {
    const dockerfile = readFileSync(join(REPO_ROOT, "webapp-deploy/Dockerfile"), "utf8");
    const pin = dockerfile.match(/^ARG NODE_VERSION=(\S+)$/m);
    assert.ok(pin, "webapp-deploy/Dockerfile carries no ARG NODE_VERSION pin");
    const cronjob = readFileSync(join(REPO_ROOT, "webapp-deploy/k8s/base/backup-cronjob.yaml"), "utf8");
    assert.match(cronjob, new RegExp(`image: node:${pin[1].replace(/[.]/g, "\\.")}\\b`), "the archive container should run the same node pin");
    assert.doesNotMatch(cronjob, /image: postgres/, "postgres:16 has no node; the archive container cannot run aead-crypt.mjs from it");
  });

  it("renders the base overlay with kubectl kustomize, carrying aead-crypt.mjs", { skip: !HAS_KUBECTL }, () => {
    const run = runCapture("kubectl", ["kustomize", "webapp-deploy/k8s/base"]);
    assert.equal(run.status, 0, run.output);
    assert.match(run.stdout, /aead-crypt\.mjs/);
  });
});
