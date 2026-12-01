import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createServer as createNetServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsxCli = path.join(path.dirname(require.resolve("tsx/package.json")), "dist", "cli.mjs");
const PUSAT_ENDPOINT = "https://www.pusattokenai.com/v1";
const GATEWAY_NAMES = JSON.stringify({ [PUSAT_ENDPOINT]: "Pusat Token" });

let preservedExitCode: number | undefined;
process.on("beforeExit", () => {
  preservedExitCode = typeof process.exitCode === "number" ? process.exitCode : undefined;
});
process.on("exit", () => {
  if (preservedExitCode !== undefined && preservedExitCode !== 0) process.exitCode = preservedExitCode;
});

type ChildSpec = {
  dataDir: string;
  secretsKey: string;
  serverMode: boolean;
  port: number;
  gatewayNames?: string;
  previewGatewayEndpoint?: string | null;
  portalUrl?: string;
  clientId?: string;
  clientSecret?: string;
  publicUrl?: string;
};

async function childHost(): Promise<void> {
  const config = JSON.parse(process.env.E2E_HOST_CONFIG ?? "{}") as ChildSpec;
  process.env.AGENTFORGE_DATA_DIR = config.dataDir;
  process.env.MEDIA_ROOT = path.join(config.dataDir, "media");
  process.env.AGENTFORGE_SECRETS_KEY = config.secretsKey;
  process.env.PORT = String(config.port);
  if (config.serverMode) process.env.AGENTFORGE_SERVER = "1";
  else delete process.env.AGENTFORGE_SERVER;
  if (config.gatewayNames) process.env.AGENTFORGE_GATEWAY_NAMES = config.gatewayNames;
  delete process.env.AGENTFORGE_GATEWAY_URL;
  delete process.env.AGENTFORGE_GATEWAY_NAME;
  if (!config.serverMode && config.previewGatewayEndpoint) {
    process.env.AGENTFORGE_GATEWAY_URL = config.previewGatewayEndpoint;
    try {
      const names = JSON.parse(config.gatewayNames ?? "{}") as Record<string, unknown>;
      const wanted = config.previewGatewayEndpoint.replace(/\/+$/, "").toLowerCase();
      for (const [endpoint, name] of Object.entries(names)) {
        if (endpoint.replace(/\/+$/, "").toLowerCase() === wanted && typeof name === "string") {
          process.env.AGENTFORGE_GATEWAY_NAME = name;
        }
      }
    } catch {}
  }
  if (config.portalUrl) process.env.AGENTFORGE_PORTAL_URL = config.portalUrl;
  if (config.clientId) process.env.AGENTFORGE_PORTAL_CLIENT_ID = config.clientId;
  if (config.clientSecret) process.env.AGENTFORGE_PORTAL_CLIENT_SECRET = config.clientSecret;
  if (config.publicUrl) {
    process.env.AGENTFORGE_PUBLIC_URL = config.publicUrl;
    process.env.AGENTFORGE_TRUSTED_ORIGINS = config.publicUrl;
  }
  delete process.env.DATABASE_URL;
  delete process.env.AGENTFORGE_RUNTIME;
  delete process.env.AGENTFORGE_SETTINGS_PATH;

  const [{ createServer }, { handleNodeRequest }] = await Promise.all([
    import("node:http"),
    import("../packages/host/src/http-adapter"),
  ]);
  const server = createServer((req, res) => {
    void handleNodeRequest(req, res)
      .then((handled) => {
        if (!handled) {
          res.statusCode = 404;
          res.end("not found");
        }
      })
      .catch(() => {
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, "127.0.0.1", () => resolve());
  });
  process.stdout.write("ready\n");
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

function spawnLogged(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; input?: string; cwd?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd ?? repoRoot,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => resolve({ code: 1, stdout: Buffer.concat(stdout).toString(), stderr: String(error) }));
    child.on("close", (code) =>
      resolve({ code: code ?? 1, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }),
    );
    child.stdin.end(options.input ?? "");
  });
}

function tsxArgs(script: string, args: string[] = []): string[] {
  return [tsxCli, script, ...args];
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  accept(response: Response): void {
    const raw = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    for (const line of raw) {
      const first = line.split(";", 1)[0];
      const index = first.indexOf("=");
      if (index <= 0) continue;
      const name = first.slice(0, index).trim();
      const value = first.slice(index + 1).trim();
      if (/max-age=0(?:\D|$)/i.test(line) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header(extra?: Record<string, string>): string | undefined {
    const parts = [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`);
    for (const [name, value] of Object.entries(extra ?? {})) parts.push(`${name}=${value}`);
    return parts.length ? parts.join("; ") : undefined;
  }
}

type RunnerResponse = { status: number; body: unknown; bytes?: Buffer };

class HttpRunner {
  readonly jar = new CookieJar();
  csrfToken: string | null = null;

  constructor(
    readonly baseUrl: string,
    readonly publicOrigin: string,
  ) {}

  async call(
    method: string,
    route: string,
    options: { workspaceId?: string; body?: unknown } = {},
  ): Promise<RunnerResponse> {
    const headers: Record<string, string> = { "x-forwarded-proto": "https" };
    const cookie = this.jar.header(options.workspaceId ? { agentforge_workspace: options.workspaceId } : undefined);
    if (cookie) headers.cookie = cookie;
    if (method !== "GET" && method !== "HEAD") {
      headers.origin = this.publicOrigin;
      if (this.csrfToken) headers["x-agentforge-csrf"] = this.csrfToken;
      if (options.body !== undefined) headers["content-type"] = "application/json";
    }
    const response = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: "manual",
    });
    this.jar.accept(response);
    const csrf = response.headers.get("x-csrf-token");
    if (csrf) this.csrfToken = csrf;
    const bytes = Buffer.from(await response.arrayBuffer());
    const type = response.headers.get("content-type") ?? "";
    let body: unknown = bytes.toString("utf8");
    if (type.includes("application/json") && bytes.length) {
      try {
        body = JSON.parse(bytes.toString("utf8"));
      } catch {}
    }
    return { status: response.status, body, bytes };
  }
}

async function waitHttp(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "not started";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
      last = String(response.status);
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`timed out waiting for ${url}: ${last}`);
}

function startHostChild(
  config: ChildSpec,
  logFile: string,
): { child: ChildProcessWithoutNullStreams; ready: Promise<void> } {
  const child = spawn(
    process.execPath,
    [tsxCli, path.join(repoRoot, "scripts/verify-preview-migration-e2e.ts"), "child-host"],
    {
      cwd: repoRoot,
      env: { ...process.env, E2E_HOST_CONFIG: JSON.stringify(config) },

      stdio: ["ignore", "pipe", "pipe"],
    },
  ) as ChildProcessWithoutNullStreams;
  const log = fs.createWriteStream(logFile);
  child.stderr.pipe(log, { end: false });
  const ready = new Promise<void>((resolve, reject) => {
    let stdout = "";
    const timer = setTimeout(() => reject(new Error(`host child on ${config.port} did not start`)), 20_000);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      log.write(chunk);
      if (stdout.includes("ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(`host child on ${config.port} exited; see ${logFile}`));
    });
  });
  return { child, ready };
}

function hiddenValue(html: string, name: string): string {
  const value = new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1];
  if (!value) throw new Error(`missing hidden field ${name}`);
  return value;
}

async function portalForm(
  jar: CookieJar,
  url: string,
  fields: Record<string, string>,
): Promise<{ status: number; location: string | null; text: string }> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  const cookie = jar.header();
  if (cookie) headers.cookie = cookie;
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: new URLSearchParams(fields).toString(),
    redirect: "manual",
  });
  jar.accept(response);
  return { status: response.status, location: response.headers.get("location"), text: await response.text() };
}

async function readOrgIds(manifest: {
  desks: Array<{ username: string; dataDir: string }>;
}): Promise<Map<string, string>> {
  const { default: Database } = await import("better-sqlite3");
  const out = new Map<string, string>();
  for (const desk of manifest.desks) {
    const db = new Database(path.join(desk.dataDir, "agentforge.sqlite"), { readonly: true });
    const row = db.prepare("SELECT id FROM organizations LIMIT 1").get() as { id: string } | undefined;
    db.close();
    if (!row) throw new Error(`${desk.username} has no organization`);
    out.set(desk.username, row.id);
  }
  return out;
}

function jsonOnly(text: string): unknown {
  return JSON.parse(text.slice(text.indexOf("{")));
}

async function main(): Promise<void> {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "preview-migration-e2e-"));
  const logsDir = path.join(workdir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const evidence: Record<string, unknown> = { workdir, gates: {}, users: {}, isolation: {}, secretLeakScan: false };
  const children: ChildProcessWithoutNullStreams[] = [];
  let postgresStop: (() => Promise<void>) | null = null;
  let pgState: { end: () => Promise<void> } | null = null;
  const secretMaterial: string[] = [];

  try {
    const [{ default: EmbeddedPostgres }, pgModule, bcrypt, fixtureModule, migrationTypes, abVerify] =
      await Promise.all([
        import("embedded-postgres"),
        import("pg"),
        import("bcryptjs"),
        import("../packages/host/src/preview-migration/e2e-fixture"),
        import("../packages/host/src/preview-migration/types"),
        import("../packages/host/src/preview-migration/ab-verify"),
      ]);
    const pg = pgModule.default;
    const { createPreviewMigrationFixture, E2E_WRAP_SECRET, E2E_PUSAT_KEY, E2E_TOKO_KEY } = fixtureModule;
    const { deriveTenantId, deriveUserId } = migrationTypes;
    const { compareDeskBeforeAfterDetailed, runIsolationCheck } = abVerify;

    const pgPort = await freePort();
    const pgDir = path.join(workdir, "postgres");
    fs.mkdirSync(pgDir, { recursive: true });
    const embedded = new EmbeddedPostgres({
      databaseDir: pgDir,
      user: "portal",
      password: "portal",
      port: pgPort,
      persistent: false,
      onLog: () => {},
      onError: () => {},
    });
    await embedded.initialise();
    await embedded.start();
    postgresStop = async () => embedded.stop();
    const adminUrl = `postgres://portal:portal@127.0.0.1:${pgPort}/postgres`;
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query("DROP DATABASE IF EXISTS portal_e2e");
    await admin.query("CREATE DATABASE portal_e2e");
    await admin.end();

    const appPassword = `app-${randomBytes(12).toString("hex")}`;
    const ownerDsn = `postgres://portal:portal@127.0.0.1:${pgPort}/portal_e2e`;
    const appDsn = `postgres://portal_app_login:${encodeURIComponent(appPassword)}@127.0.0.1:${pgPort}/portal_e2e`;
    const portalPort = await freePort();
    const hostPort = await freePort();
    const portalOrigin = `http://127.0.0.1:${portalPort}`;
    const hostPublicOrigin = `https://127.0.0.1:${hostPort}`;
    const hostBaseUrl = `http://127.0.0.1:${hostPort}`;
    const signingKey = randomBytes(32).toString("hex");
    const portalEnv = {
      PORTAL_SIGNIN_MODE: "password",
      PORTAL_DATABASE_URL: appDsn,
      PORTAL_MIGRATE_DATABASE_URL: ownerDsn,
      PORTAL_DATA_DIR: path.join(workdir, "portal-data"),
      PORTAL_HOST: "127.0.0.1",
      PORTAL_PORT: String(portalPort),
      PORTAL_PUBLIC_URL: portalOrigin,
      PORTAL_SIGNING_KEY: signingKey,
      NODE_ENV: "development",
    };
    secretMaterial.push(appPassword, signingKey);

    const migrate = await spawnLogged(tsxArgs(path.join(repoRoot, "apps/portal/scripts/migrate.ts")), {
      env: portalEnv,
    });
    fs.writeFileSync(path.join(logsDir, "portal-migrate.log"), migrate.stdout + migrate.stderr);
    if (migrate.code !== 0) throw new Error(`portal migrations failed: ${migrate.stderr}`);
    evidence.gates.migrations = "passed";

    const fixtureRoot = path.join(workdir, "desks");
    fs.mkdirSync(fixtureRoot, { recursive: true });
    const built = createPreviewMigrationFixture(fixtureRoot);
    const manifest = { ...built, tenantSlug: "nultron", tenantName: "Nultron Preview" };
    const manifestPath = path.join(workdir, "manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const orgIds = await readOrgIds(manifest);
    const tenantId = deriveTenantId("nultron");
    const passwords = new Map<string, string>();
    const bcryptHashes = new Map<string, string>();
    for (const desk of manifest.desks) {
      const password = `legacy-${desk.username}-password-2026`;
      const cost = desk.username === "nultron" || desk.username === "pusat03" ? 10 : 14;
      const generated = await bcrypt.hash(password, cost);
      const hash = `$2a$${generated.slice(4)}`;
      if (!hash.startsWith(`$2a$${cost}$`)) throw new Error(`bcrypt hash for ${desk.username} has unexpected shape`);
      passwords.set(desk.username, password);
      bcryptHashes.set(desk.username, hash);
      secretMaterial.push(password, hash);
    }
    secretMaterial.push(E2E_WRAP_SECRET, E2E_PUSAT_KEY, E2E_TOKO_KEY);

    const ownerUserId = deriveUserId("nultron", "nultron");
    const seedArgs = [
      "--email",
      "nultron@preview.invalid",
      "--tenant",
      "nultron",
      "--tenant-name",
      "Nultron Preview",
      "--org",
      "Nultron",
      "--org-slug",
      "nultron",
      "--seat-cap",
      "20",
      "--redirect",
      `${hostPublicOrigin}/auth/callback`,
      "--tenant-id",
      tenantId,
      "--org-id",
      orgIds.get("nultron") ?? "",
      "--user-id",
      ownerUserId,
    ];
    const seeded = await spawnLogged(tsxArgs(path.join(repoRoot, "apps/portal/scripts/seed.ts"), seedArgs), {
      env: portalEnv,
    });
    if (seeded.code !== 0) throw new Error(`portal seed failed: ${seeded.stderr}`);
    const clientSecret = /Client secret[^\n]*\n\n\s+(\S+)/.exec(seeded.stdout)?.[1];
    if (!clientSecret) throw new Error("portal seed did not print the one-time client secret");
    secretMaterial.push(clientSecret);
    evidence.gates.seed = "passed";

    const migrationEnv = { E2E_WRAP: E2E_WRAP_SECRET };
    const migrationLogParts: string[] = [];
    const runMigration = async (command: string, extra: string[] = []) => {
      const args = [command, "--manifest", manifestPath, "--wrap-key-env", "E2E_WRAP", ...extra];
      const result = await spawnLogged(tsxArgs(path.join(repoRoot, "scripts/migrate-preview-desks.ts"), args), {
        env: migrationEnv,
      });
      migrationLogParts.push(`$ migrate-preview-desks ${command}\n${result.stdout}${result.stderr}`);
      if (result.code !== 0) throw new Error(`migration ${command} failed: ${result.stderr || result.stdout}`);
      return result.stdout;
    };
    await runMigration("inventory");
    await runMigration("preflight");
    const destDataDir = path.join(workdir, "hosted-data");
    await runMigration("import", ["--dest", destDataDir, "--wave", "owner"]);
    const verifyOwnerText = await runMigration("verify", ["--dest", destDataDir, "--wave", "owner"]);
    const endpointKeysPath = path.join(workdir, "endpoint-keys.json");
    await runMigration("import", ["--dest", destDataDir, "--wave", "rest", "--endpoint-keys-out", endpointKeysPath]);
    const verifyAllText = await runMigration("verify", ["--dest", destDataDir, "--wave", "all"]);
    fs.writeFileSync(path.join(logsDir, "migration.log"), migrationLogParts.join("\n\n"));
    const verifyOwner = jsonOnly(verifyOwnerText) as { gates?: Array<{ gate: string; ok: boolean }> };
    const verifyAll = jsonOnly(verifyAllText) as { gates?: Array<{ gate: string; ok: boolean }>; ok?: boolean };
    evidence.gates.verifyWaveOwner = Object.fromEntries((verifyOwner.gates ?? []).map((gate) => [gate.gate, gate.ok]));
    evidence.gates.verifyWaveAll = Object.fromEntries((verifyAll.gates ?? []).map((gate) => [gate.gate, gate.ok]));
    if (!verifyAll.ok) throw new Error("migration verification failed");

    const accountEnv = { ...portalEnv };
    const importOne = async (desk: (typeof manifest.desks)[number]) => {
      const userId = deriveUserId("nultron", desk.username);
      const args = [
        "import-legacy",
        "--tenant",
        "nultron",
        "--org-slug",
        desk.username,
        "--org-name",
        desk.username,
        "--org-id",
        orgIds.get(desk.username) ?? "",
        "--user-id",
        userId,
        "--username",
        desk.username,
        "--email",
        `${desk.username}@preview.invalid`,
        "--role",
        desk.role,
        "--seat-cap",
        "5",
        "--hash-stdin",
        ...(desk.gatewayEndpoint ? ["--gateway-endpoint", desk.gatewayEndpoint] : []),
      ];
      const result = await spawnLogged(tsxArgs(path.join(repoRoot, "apps/portal/scripts/account.ts"), args), {
        env: accountEnv,
        input: `${bcryptHashes.get(desk.username)}\n`,
      });
      fs.appendFileSync(
        path.join(logsDir, "portal-account.log"),
        `$ import ${desk.username}\n${result.stdout}${result.stderr}\n`,
      );
      if (result.code !== 0)
        throw new Error(`import-legacy ${desk.username} failed: ${result.stderr || result.stdout}`);
    };
    for (const desk of manifest.desks) await importOne(desk);

    const listStates = new Map<string, string>();
    const readLists = async () => {
      for (const desk of manifest.desks) {
        const result = await spawnLogged(
          tsxArgs(path.join(repoRoot, "apps/portal/scripts/account.ts"), [
            "list",
            "--tenant",
            "nultron",
            "--org-slug",
            desk.username,
          ]),
          { env: accountEnv },
        );
        fs.appendFileSync(
          path.join(logsDir, "portal-account.log"),
          `$ list ${desk.username}\n${result.stdout}${result.stderr}\n`,
        );
        if (result.code !== 0) throw new Error(`account list ${desk.username} failed`);
        const line = result.stdout.split(/\r?\n/).find((entry) => entry.startsWith(desk.username));
        listStates.set(desk.username, line ?? "");
      }
    };
    await readLists();
    for (const desk of manifest.desks) {
      if (!listStates.get(desk.username)?.includes("legacy"))
        throw new Error(`${desk.username} is not legacy after import`);
    }
    evidence.gates.legacyImport = "passed";

    const extracted = JSON.parse(fs.readFileSync(endpointKeysPath, "utf8")) as Array<{
      username: string;
      rawKey: string;
    }>;
    const pusatKey = extracted.find((entry) => entry.username === "pusat03")?.rawKey;
    if (!pusatKey) throw new Error("pusat03 endpoint key was not extracted");
    secretMaterial.push(pusatKey);
    const endpointResult = await spawnLogged(
      tsxArgs(path.join(repoRoot, "apps/portal/scripts/account.ts"), [
        "set-endpoint",
        "--tenant",
        "nultron",
        "--org-slug",
        "pusat03",
        "--username",
        "pusat03",
        "--gateway-endpoint",
        PUSAT_ENDPOINT,
        "--key-stdin",
      ]),
      { env: accountEnv, input: `${pusatKey}\n` },
    );
    fs.appendFileSync(
      path.join(logsDir, "portal-account.log"),
      `$ set-endpoint pusat03\n${endpointResult.stdout}${endpointResult.stderr}\n`,
    );
    if (endpointResult.code !== 0) throw new Error("set-endpoint pusat03 failed");
    fs.rmSync(endpointKeysPath, { force: true });
    evidence.gates.endpointKeyImport = "passed";

    const portalLog = path.join(logsDir, "portal-server.log");
    const portalChild = spawn(process.execPath, tsxArgs(path.join(repoRoot, "apps/portal/src/main.ts")), {
      cwd: repoRoot,
      env: { ...process.env, ...portalEnv },
      stdio: ["ignore", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    children.push(portalChild);
    const portalLogStream = fs.createWriteStream(portalLog);
    portalChild.stdout.pipe(portalLogStream, { end: false });
    portalChild.stderr.pipe(portalLogStream, { end: false });
    await waitHttp(`${portalOrigin}/healthz`);
    evidence.gates.realPortalHttp = "passed";

    const sideB = startHostChild(
      {
        dataDir: destDataDir,
        secretsKey: E2E_WRAP_SECRET,
        serverMode: true,
        port: hostPort,
        gatewayNames: GATEWAY_NAMES,
        portalUrl: portalOrigin,
        clientId: "nultron-web",
        clientSecret,
        publicUrl: hostPublicOrigin,
      },
      path.join(logsDir, "hosted-side-b.log"),
    );
    children.push(sideB.child);
    await sideB.ready;
    await waitHttp(`${hostBaseUrl}/api/v1/ping`);
    evidence.gates.realHostedHttp = "passed";

    pgState = new pg.Client({ connectionString: ownerDsn });
    await pgState.connect();
    const signIn = async (username: string): Promise<HttpRunner> => {
      const runner = new HttpRunner(hostBaseUrl, hostPublicOrigin);
      const start = await runner.call("GET", "/api/v1/auth/start");
      if (start.status !== 200) throw new Error(`${username} auth/start status ${start.status}`);
      const authorizeUrl = String((start.body as { authorizeUrl?: string }).authorizeUrl ?? "");
      if (!authorizeUrl) throw new Error(`${username} auth/start had no authorizeUrl`);
      const portalJar = new CookieJar();
      const authResponse = await fetch(authorizeUrl, { redirect: "manual" });
      portalJar.accept(authResponse);
      const html = await authResponse.text();
      if (authResponse.status !== 200) throw new Error(`${username} authorize page status ${authResponse.status}`);
      const parsed = new URL(authorizeUrl);
      const fields = {
        csrf_token: hiddenValue(html, "csrf_token"),
        response_type: parsed.searchParams.get("response_type") ?? "code",
        client_id: parsed.searchParams.get("client_id") ?? "nultron-web",
        redirect_uri: parsed.searchParams.get("redirect_uri") ?? `${hostPublicOrigin}/auth/callback`,
        state: parsed.searchParams.get("state") ?? "",
        identifier: username,
        password: passwords.get(username) ?? "",
      };
      const posted = await portalForm(portalJar, `${portalOrigin}/authorize/password`, fields);
      if (posted.status === 200 && posted.text.includes("/authorize/password/change")) {
        throw new Error(`${username} was forced to change a legacy password`);
      }
      if (posted.status !== 302 || !posted.location) {
        throw new Error(`${username} password sign-in did not redirect (status ${posted.status})`);
      }
      const callback = new URL(posted.location);
      if (!callback.pathname.endsWith("/auth/callback"))
        throw new Error(`${username} redirected elsewhere: ${callback.pathname}`);
      const code = callback.searchParams.get("code");
      const state = callback.searchParams.get("state");
      if (!code || !state) throw new Error(`${username} callback lacked code/state`);
      const login = await runner.call("POST", "/api/v1/auth/login", { body: { code, state } });
      if (login.status !== 200) {
        throw new Error(`${username} host login failed: ${login.status} ${JSON.stringify(login.body).slice(0, 200)}`);
      }
      const session = await runner.call("GET", "/api/v1/auth/session");
      if ((session.body as { signedIn?: boolean }).signedIn !== true)
        throw new Error(`${username} host session is not signed in`);
      return runner;
    };

    const signInTwiceAndCheckUpgrade = async (username: string): Promise<HttpRunner> => {
      const first = await signIn(username);
      const userId = deriveUserId("nultron", username);
      const credential = await pgState.query("SELECT hash_algo FROM user_credentials WHERE user_id=$1", [userId]);
      if (credential.rows[0]?.hash_algo !== "scrypt") {
        throw new Error(`${username} hash_algo after first login is ${credential.rows[0]?.hash_algo ?? "missing"}`);
      }
      const logout = await first.call("POST", "/api/v1/auth/logout", { body: {} });
      if (![200, 204].includes(logout.status)) throw new Error(`${username} logout status ${logout.status}`);
      return await signIn(username);
    };

    const sessions = new Map<string, HttpRunner>();
    for (const desk of manifest.desks) {
      sessions.set(desk.username, await signInTwiceAndCheckUpgrade(desk.username));
    }
    await readLists();
    for (const desk of manifest.desks) {
      const line = listStates.get(desk.username) ?? "";
      if (!line.includes("chosen") || line.includes("legacy"))
        throw new Error(`${desk.username} did not upgrade to chosen/scrypt`);
    }
    evidence.gates.credentialUpgrade = "passed";

    const sideARunners = new Map<string, HttpRunner>();
    for (const desk of manifest.desks) {
      const copy = path.join(workdir, `side-a-${desk.username}`);
      fs.cpSync(desk.dataDir, copy, { recursive: true });
      const port = await freePort();
      const child = startHostChild(
        {
          dataDir: copy,
          secretsKey: E2E_WRAP_SECRET,
          serverMode: false,
          port,
          gatewayNames: GATEWAY_NAMES,
          previewGatewayEndpoint: desk.gatewayEndpoint ?? null,
        },
        path.join(logsDir, `side-a-${desk.username}.log`),
      );
      children.push(child.child);
      await child.ready;
      const base = `http://127.0.0.1:${port}`;
      await waitHttp(`${base}/api/v1/ping`);
      sideARunners.set(desk.username, new HttpRunner(base, base));
    }

    for (const desk of manifest.desks) {
      const sideA = sideARunners.get(desk.username);
      const sideBSession = sessions.get(desk.username);
      if (!sideA || !sideBSession) throw new Error(`missing runners for ${desk.username}`);
      const comparison = await compareDeskBeforeAfterDetailed(
        (method, route, options) => sideA.call(method, route, options),
        (method, route, options) => sideBSession.call(method, route, options),
        {
          ignoreOpenaiKeyFingerprint: Boolean(desk.gatewayEndpoint),
          userId: deriveUserId("nultron", desk.username),
        },
      );
      (evidence.users as Record<string, unknown>)[desk.username] = {
        abCompared: comparison.compared.length,
        abMismatches: comparison.mismatches,
      };
      if (!comparison.ok) throw new Error(`${desk.username} A/B mismatch: ${comparison.mismatches.join(" | ")}`);
    }
    evidence.gates.G12_realHttpAbEquivalence = "passed";

    const attacker = sessions.get("nultron");
    if (!attacker) throw new Error("missing nultron session");
    for (const victim of ["tester02", "pusat03"] as const) {
      const isolation = await runIsolationCheck((method, route, options) => attacker.call(method, route, options), {
        threadId: `${victim}-thread`,
        agentId: `${victim}-agent`,
        mediaId: `${victim}-media`,
        artifactId: `${victim}-artifact`,
        ...(victim === "tester02"
          ? {
              datasetId: `${victim}-dataset`,
              deskFileId: `uploads/~${deriveUserId("nultron", victim)}/chat-upload.md`,
              editProjectId: `${victim}-edit`,
            }
          : {}),
      });
      (evidence.isolation as Record<string, unknown>)[victim] = isolation;
      if (!isolation.ok) throw new Error(`isolation against ${victim} failed: ${isolation.violations.join(" | ")}`);
    }
    evidence.gates.G13_realHttpIsolation = "passed";

    await pgState.end();
    pgState = null;
    for (const child of children) {
      if (child.exitCode === null) child.kill();
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    portalLogStream.end();

    const scanParts: string[] = [];
    for (const file of fs.readdirSync(logsDir)) scanParts.push(fs.readFileSync(path.join(logsDir, file), "utf8"));
    const leaked = secretMaterial.filter((secret) => secret && scanParts.some((text) => text.includes(secret)));
    if (leaked.length > 0) throw new Error(`secret leak scan failed (${leaked.length} secret values present in logs)`);
    evidence.secretLeakScan = true;
    evidence.gates.G15_secretLeakScan = "passed";
    evidence.gates.summary = "passed";
    process.stdout.write(`${JSON.stringify({ ok: true, ...evidence }, null, 2)}\n`);
  } catch (error) {
    for (const child of children) {
      if (child.exitCode === null) child.kill();
    }
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.stderr.write(`workdir: ${workdir}\n`);
    process.exitCode = 1;
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill();
    }
    if (pgState) await pgState.end().catch(() => undefined);
    if (postgresStop) await postgresStop().catch(() => undefined);
  }
}

if (process.argv[2] === "child-host") {
  childHost().catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exit(1);
  });
} else {
  void main();
}
