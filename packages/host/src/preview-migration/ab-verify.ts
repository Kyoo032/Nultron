import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { rewriteMessageContentValue, rewritePrivateUploadPath } from "./rules";

export interface ApiResponseLike {
  readonly status: number;
  readonly body: unknown;
  readonly bytes?: Buffer | Uint8Array | string;
}

export interface ApiRunnerOptions {
  readonly workspaceId?: string;
  readonly headers?: Record<string, string>;
}

export type ApiRunner = (method: string, route: string, options?: ApiRunnerOptions) => Promise<ApiResponseLike>;

const ROUTES = [
  ["GET", "/api/v1/workspaces"],
  ["GET", "/api/v1/threads"],
  ["GET", "/api/v1/knowledge"],
  ["GET", "/api/v1/knowledge/graph"],
  ["GET", "/api/v1/artifacts"],
  ["GET", "/api/v1/images"],
  ["GET", "/api/v1/videos"],
  ["GET", "/api/v1/music"],
  ["GET", "/api/v1/datasets"],
  ["GET", "/api/v1/files"],
  ["GET", "/api/v1/edit/projects"],
  ["GET", "/api/v1/edit/metrics"],
  ["GET", "/api/v1/usage"],
  ["GET", "/api/v1/audit/events"],
  ["POST", "/api/v1/audit/verify"],
  ["GET", "/api/v1/settings"],
] as const;

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, stable(entry)]),
    );
  }
  return value;
}

function digestBytes(input: Buffer | Uint8Array | string | undefined): string | undefined {
  if (input === undefined) return undefined;
  return createHash("sha256")
    .update(typeof input === "string" ? Buffer.from(input) : Buffer.from(input))
    .digest("hex");
}

/** Compare the API-visible desk before migration with the hosted desk after migration. */
export async function compareDeskBeforeAfter(
  sideA: ApiRunner,
  sideB: ApiRunner,
): Promise<{ ok: boolean; mismatches: string[]; compared: string[] }> {
  const mismatches: string[] = [];
  const compared: string[] = [];
  for (const [method, route] of ROUTES) {
    const [a, b] = await Promise.all([sideA(method, route), sideB(method, route)]);
    compared.push(route);
    if (a.status !== b.status) {
      mismatches.push(`${route}: status ${a.status} !== ${b.status}`);
      continue;
    }
    const bodyA = JSON.stringify(stable(a.body));
    const bodyB = JSON.stringify(stable(b.body));
    if (bodyA !== bodyB) mismatches.push(`${route}: response body differs`);
    if (digestBytes(a.bytes) !== digestBytes(b.bytes)) mismatches.push(`${route}: response bytes differ`);
  }
  return { ok: mismatches.length === 0, mismatches, compared };
}

export async function runAbEquivalenceCheck(sideA: ApiRunner, sideB: ApiRunner) {
  return compareDeskBeforeAfterDetailed(sideA, sideB);
}

/** Every cross-user by-id read must be an authorization failure and must not echo the target body. */
export async function runIsolationCheck(
  attacker: ApiRunner,
  victimResourceIds: Record<string, string>,
): Promise<{ ok: boolean; violations: string[]; checked: string[] }> {
  const templates: Record<string, (id: string) => string> = {
    threadId: (id) => `/api/v1/threads/${id}`,
    agentId: (id) => `/api/v1/agents/${id}`,
    mediaId: (id) => `/api/v1/media/${id}/file`,
    artifactId: (id) => `/api/v1/artifacts/${id}`,
    datasetId: (id) => `/api/v1/datasets/${id}`,
    deskFileId: (id) => `/api/v1/files/content?path=${id}`,
    editProjectId: (id) => `/api/v1/edit/projects/${id}`,
  };
  const violations: string[] = [];
  const checked: string[] = [];
  for (const [kind, id] of Object.entries(victimResourceIds)) {
    const template = templates[kind];
    if (!template || !id) continue;
    const route = template(encodeURIComponent(id));
    checked.push(route);
    const response = await attacker("GET", route);
    if (response.status !== 403 && response.status !== 404)
      violations.push(`${kind}: expected 403/404, got ${response.status}`);
    if (JSON.stringify(response.body).includes(id) && response.status === 200)
      violations.push(`${kind}: response echoed victim resource`);
  }
  return { ok: violations.length === 0, violations, checked };
}

export interface HostDispatchRunnerOptions {
  readonly dataDir: string;
  readonly secretsKey: string;
  readonly serverMode: boolean;
  readonly gatewayNames?: string;
  readonly previewGatewayEndpoint?: string | null;
  readonly session?: {
    readonly tenantId: string;
    readonly orgId: string;
    readonly userId: string;
    readonly gatewayEndpoint?: string | null;
  };
  readonly endpointKey?: string | null;
}

export interface HostDispatchRunner extends ApiRunner {
  readonly close: () => Promise<void>;
  readonly stderr: () => string;
}

/** Drive the real host dispatch in a child process so each side owns its env/DB singleton. */
export function createHostDispatchRunner(options: HostDispatchRunnerOptions): HostDispatchRunner {
  const worker = fileURLToPath(new URL("./dispatch-worker.ts", import.meta.url));
  const require = createRequire(import.meta.url);
  const tsxPackage = require.resolve("tsx/package.json");
  const tsxCli = path.join(path.dirname(tsxPackage), "dist", "cli.mjs");
  const child = spawn(process.execPath, [tsxCli, worker], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderr: Buffer[] = [];
  child.stderr?.on("data", (chunk) => stderr.push(chunk));
  if (!child.stdout) {
    throw new Error("dispatch worker stdout is unavailable");
  }
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map<number, { resolve: (value: ApiResponseLike) => void; reject: (error: Error) => void }>();
  let nextId = 1;
  child.once("exit", () => {
    const error = new Error(`dispatch worker exited: ${Buffer.concat(stderr).toString("utf8")}`);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    const envelope = JSON.parse(line) as { id: number; result?: Record<string, unknown>; error?: string };
    const waiter = pending.get(envelope.id);
    if (!waiter) return;
    pending.delete(envelope.id);
    if (envelope.error) {
      waiter.reject(new Error(envelope.error));
      return;
    }
    const result = envelope.result ?? {};
    waiter.resolve({
      status: Number(result.status ?? 500),
      body: result.body,
      bytes: typeof result.bytes === "string" ? Buffer.from(result.bytes, "base64") : undefined,
    });
  });
  child.stdin.write(
    `${JSON.stringify({
      ...options,
      session: options.session ? { ...options.session, id: randomUUID() } : undefined,
    })}\n`,
  );
  const call = async (method: string, route: string, options: ApiRunnerOptions = {}) => {
    if (child.exitCode !== null) throw new Error(`dispatch worker exited: ${Buffer.concat(stderr).toString("utf8")}`);
    const id = nextId++;
    return await new Promise<ApiResponseLike>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, method, route, ...options })}\n`);
    });
  };
  const close = async () => {
    lines.close();
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    await new Promise<void>((resolve) => (child.exitCode === null ? child.once("exit", () => resolve()) : resolve()));
  };
  return Object.assign(call, { close, stderr: () => Buffer.concat(stderr).toString("utf8") });
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function rows(body: unknown, key: string): Record<string, unknown>[] {
  const value = record(body)[key] ?? record(body).items;
  return Array.isArray(value) ? value.map(record) : [];
}

function sorted<T>(values: T[], key: (value: T) => string): T[] {
  return [...values].sort((a, b) => key(a).localeCompare(key(b)));
}

function pick(row: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, row[key] ?? null]));
}

function normalizeError(body: unknown): unknown {
  const value = record(body);
  const error = record(value.error);
  return error.code ?? null;
}

async function mustGet(
  runner: ApiRunner,
  route: string,
  options: ApiRunnerOptions = {},
): Promise<{ body: Record<string, unknown>; bytes?: Buffer | Uint8Array | string }> {
  const response = await runner("GET", route, options);
  if (response.status !== 200)
    throw new Error(`${route}: status ${response.status} (${String(normalizeError(response.body))})`);
  return { body: record(response.body), bytes: response.bytes };
}

async function mustCall(
  runner: ApiRunner,
  method: string,
  route: string,
  options: ApiRunnerOptions = {},
): Promise<{ body: Record<string, unknown>; bytes?: Buffer | Uint8Array | string }> {
  const response = await runner(method, route, options);
  if (response.status !== 200)
    throw new Error(`${method} ${route}: status ${response.status} (${String(normalizeError(response.body))})`);
  return { body: record(response.body), bytes: response.bytes };
}

function assertEqual(mismatches: string[], label: string, left: unknown, right: unknown): void {
  const a = JSON.stringify(stable(left));
  const b = JSON.stringify(stable(right));
  if (a !== b) mismatches.push(`${label}: ${a?.slice(0, 500)} !== ${b?.slice(0, 500)}`);
}

/** Compare list routes plus their drilled-in per-item details. */
export async function compareDeskBeforeAfterDetailed(
  sideA: ApiRunner,
  sideB: ApiRunner,
  options: { readonly ignoreOpenaiKeyFingerprint?: boolean; readonly userId?: string } = {},
): Promise<{ ok: boolean; mismatches: string[]; compared: string[] }> {
  const mismatches: string[] = [];
  const compared: string[] = [];
  const pair = async (label: string, fn: (runner: ApiRunner) => Promise<unknown>): Promise<void> => {
    compared.push(label);
    let a: unknown;
    let b: unknown;
    try {
      a = await fn(sideA);
    } catch (error) {
      mismatches.push(`${label} sideA: ${error instanceof Error ? error.message : "failed"}`);
      return;
    }
    try {
      b = await fn(sideB);
    } catch (error) {
      mismatches.push(`${label} sideB: ${error instanceof Error ? error.message : "failed"}`);
      return;
    }
    assertEqual(mismatches, label, a, b);
  };

  const workspacesA = (await mustGet(sideA, "/api/v1/workspaces")).body;
  const workspacesB = (await mustGet(sideB, "/api/v1/workspaces")).body;
  compared.push("/api/v1/workspaces");
  const wsA = sorted(rows(workspacesA, "workspaces"), (row) => String(row.id));
  const wsB = sorted(rows(workspacesB, "workspaces"), (row) => String(row.id));
  assertEqual(
    mismatches,
    "workspaces",
    wsA.map((row) => pick(row, ["id", "name", "slug", "productModes"])),
    wsB.map((row) => pick(row, ["id", "name", "slug", "productModes"])),
  );

  const agentTargets = new Map<string, string>();
  for (const workspace of wsA) {
    const workspaceId = String(workspace.id);
    await pair(`workspace agents ${workspaceId}`, async (runner) =>
      sorted(
        rows(
          (await mustGet(runner, `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/agents`, { workspaceId })).body,
          "agents",
        ),
        (row) => String(row.id),
      ).map((row) => pick(row, ["id", "name", "slug"])),
    );
    for (const agent of rows(
      (await mustGet(sideA, `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/agents`, { workspaceId })).body,
      "agents",
    )) {
      agentTargets.set(String(agent.id), workspaceId);
    }
  }
  for (const [agentId, workspaceId] of [...agentTargets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    await pair(`agent ${agentId}`, async (runner) => {
      const body = (await mustGet(runner, `/api/v1/agents/${encodeURIComponent(agentId)}`, { workspaceId })).body;
      const agent = record(body.agent);
      const versions = Array.isArray(body.versions) ? body.versions.map(record) : [];
      return {
        agent: pick(agent, ["id", "name", "slug", "visibility", "currentVersionId"]),
        versions: versions.map((row) => pick(row, ["id", "version", "systemPrompt", "model"])),
      };
    });
  }

  const workspaceTargets: Array<{ labelSuffix: string; options: ApiRunnerOptions }> =
    wsA.length > 0
      ? wsA.map((workspace) => {
          const workspaceId = String(workspace.id);
          return { labelSuffix: ` ${workspaceId}`, options: { workspaceId } };
        })
      : [{ labelSuffix: "", options: {} }];

  const normalizePrivatePath = (filePath: string): string =>
    filePath.replace(/^uploads\/~[^/]+(?=\/|$)/, "uploads/~<owner>");

  const comparePair = async (
    label: string,
    fnA: (runner: ApiRunner) => Promise<unknown>,
    fnB: (runner: ApiRunner) => Promise<unknown>,
  ): Promise<void> => {
    compared.push(label);
    let a: unknown;
    let b: unknown;
    try {
      a = await fnA(sideA);
    } catch (error) {
      mismatches.push(`${label} sideA: ${error instanceof Error ? error.message : "failed"}`);
      return;
    }
    try {
      b = await fnB(sideB);
    } catch (error) {
      mismatches.push(`${label} sideB: ${error instanceof Error ? error.message : "failed"}`);
      return;
    }
    assertEqual(mismatches, label, a, b);
  };

  for (const { labelSuffix, options: wsOpts } of workspaceTargets) {
    await pair(`threads${labelSuffix}`, async (runner) =>
      sorted(rows((await mustGet(runner, "/api/v1/threads", wsOpts)).body, "threads"), (row) => String(row.id)).map(
        (row) => pick(row, ["id", "title", "agentId"]),
      ),
    );
    const threadIds = sorted(rows((await mustGet(sideA, "/api/v1/threads", wsOpts)).body, "threads"), (row) =>
      String(row.id),
    ).map((row) => String(row.id));
    for (const threadId of threadIds) {
      const readThreadMessages = async (runner: ApiRunner, rewriteNotes: boolean) =>
        rows((await mustGet(runner, `/api/v1/threads/${encodeURIComponent(threadId)}`, wsOpts)).body, "messages").map(
          (row) => {
            const picked = pick(row, ["id", "role", "content"]);
            if (rewriteNotes && options.userId) {
              picked.content = rewriteMessageContentValue(picked.content, options.userId).value;
            }
            return picked;
          },
        );
      await comparePair(
        `thread messages ${threadId}${labelSuffix}`,
        (runner) => readThreadMessages(runner, true),
        (runner) => readThreadMessages(runner, false),
      );
    }

    await pair(`knowledge sources${labelSuffix}`, async (runner) =>
      sorted(rows((await mustGet(runner, "/api/v1/knowledge", wsOpts)).body, "sources"), (row) => String(row.id)).map(
        (row) => pick(row, ["id", "name", "status", "chunks"]),
      ),
    );

    await pair(`knowledge graph${labelSuffix}`, async (runner) => {
      const body = record((await mustGet(runner, "/api/v1/knowledge/graph", wsOpts)).body);
      const nodes = Array.isArray(body.nodes) ? body.nodes.map(record) : [];
      const edges = Array.isArray(body.edges) ? body.edges.map(record) : [];
      return {
        nodes: sorted(nodes, (row) => String(row.id)).map((row) => pick(row, ["id", "kind", "label"])),
        edges: sorted(edges, (row) => `${row.from}:${row.to}:${row.kind}`).map((row) =>
          pick(row, ["from", "to", "kind", "weight"]),
        ),
      };
    });

    await pair(`artifacts${labelSuffix}`, async (runner) =>
      sorted(rows((await mustGet(runner, "/api/v1/artifacts", wsOpts)).body, "artifacts"), (row) => String(row.id)).map(
        (row) => pick(row, ["id", "title", "mime", "sizeBytes"]),
      ),
    );
    const artifactIds = sorted(rows((await mustGet(sideA, "/api/v1/artifacts", wsOpts)).body, "artifacts"), (row) =>
      String(row.id),
    ).map((row) => String(row.id));
    for (const artifactId of artifactIds) {
      await pair(`artifact ${artifactId}${labelSuffix}`, async (runner) => {
        const body = (await mustGet(runner, `/api/v1/artifacts/${encodeURIComponent(artifactId)}`, wsOpts)).body;
        return pick(body, ["id", "title", "body", "mime"]);
      });
    }

    await pair(`datasets${labelSuffix}`, async (runner) =>
      sorted(rows((await mustGet(runner, "/api/v1/datasets", wsOpts)).body, "datasets"), (row) => String(row.id)).map(
        (row) => pick(row, ["id", "name", "rows", "cols", "rowCount", "colCount"]),
      ),
    );
    const datasetIds = sorted(rows((await mustGet(sideA, "/api/v1/datasets", wsOpts)).body, "datasets"), (row) =>
      String(row.id),
    ).map((row) => String(row.id));
    for (const datasetId of datasetIds) {
      await pair(`dataset ${datasetId}${labelSuffix}`, async (runner) => {
        const body = (await mustGet(runner, `/api/v1/datasets/${encodeURIComponent(datasetId)}`, wsOpts)).body;
        const preview = record(body.preview);
        return {
          ...pick(body, ["id", "name", "filename", "rows", "cols"]),
          previewTotal: preview.total ?? null,
        };
      });
    }

    const listDeskFiles = async (runner: ApiRunner, rewriteSideA: boolean) =>
      sorted(rows((await mustGet(runner, "/api/v1/files", wsOpts)).body, "files"), (row) =>
        String(row.id ?? row.path),
      ).map((row) => {
        const picked = pick(row, ["id", "path", "size", "sha256"]);
        if (typeof picked.path === "string") {
          picked.path = options.userId
            ? rewriteSideA
              ? rewritePrivateUploadPath(picked.path, options.userId)
              : picked.path
            : normalizePrivatePath(picked.path);
        }
        return picked;
      });
    await comparePair(
      `desk files${labelSuffix}`,
      (runner) => listDeskFiles(runner, true),
      (runner) => listDeskFiles(runner, false),
    );
    const filePaths = sorted(rows((await mustGet(sideA, "/api/v1/files", wsOpts)).body, "files"), (row) =>
      String(row.path),
    ).map((row) => String(row.path));
    for (const filePath of filePaths) {
      const label = `desk file ${normalizePrivatePath(filePath)}${labelSuffix}`;
      const sideBPath = options.userId ? rewritePrivateUploadPath(filePath, options.userId) : filePath;
      const readContent = async (runner: ApiRunner, requestedPath: string, rewriteSideA: boolean) => {
        const body = (
          await mustGet(runner, `/api/v1/files/content?path=${encodeURIComponent(requestedPath)}`, wsOpts)
        ).body;
        const picked = pick(body, ["path", "text", "sha256", "bytes", "version"]);
        if (typeof picked.path === "string") {
          picked.path = options.userId
            ? rewriteSideA
              ? rewritePrivateUploadPath(picked.path, options.userId)
              : picked.path
            : normalizePrivatePath(picked.path);
        }
        return picked;
      };
      await comparePair(
        label,
        (runner) => readContent(runner, filePath, true),
        (runner) => readContent(runner, sideBPath, false),
      );
    }

    await pair(`edit projects${labelSuffix}`, async (runner) =>
      sorted(rows((await mustGet(runner, "/api/v1/edit/projects", wsOpts)).body, "projects"), (row) =>
        String(row.id),
      ).map((row) => pick(row, ["id", "name", "status"])),
    );
    const editProjectIds = sorted(rows((await mustGet(sideA, "/api/v1/edit/projects", wsOpts)).body, "projects"), (row) =>
      String(row.id),
    ).map((row) => String(row.id));
    for (const projectId of editProjectIds) {
      await pair(`edit project ${projectId}${labelSuffix}`, async (runner) => {
        const body = (await mustGet(runner, `/api/v1/edit/projects/${encodeURIComponent(projectId)}`, wsOpts)).body;
        return pick(body, ["id", "name", "status", "seq", "fps", "width", "height"]);
      });
    }
  }

  const mediaIds: string[] = [];
  for (const [kind, route] of [
    ["image", "/api/v1/images"],
    ["video", "/api/v1/videos"],
    ["audio", "/api/v1/music"],
  ] as const) {
    await pair(`${kind} gallery`, async (runner) =>
      sorted(rows((await mustGet(runner, route)).body, "items"), (row) => String(row.id)).map((row) =>
        pick(row, ["id", "mime", "createdAt", "prompt", "model", "title", "fileMissing"]),
      ),
    );
    for (const item of rows((await mustGet(sideA, route)).body, "items")) mediaIds.push(String(item.id));
  }
  for (const mediaId of mediaIds) {
    await pair(`media bytes ${mediaId}`, async (runner) =>
      digestBytes((await mustGet(runner, `/api/v1/media/${encodeURIComponent(mediaId)}/file`)).bytes),
    );
  }
  await pair("edit metrics", async (runner) => {
    const body = record((await mustGet(runner, "/api/v1/edit/metrics")).body);
    const events = Array.isArray(body.events) ? body.events.map(record) : [];
    return {
      range: body.range ?? null,
      counts: body.counts ?? {},
      events: events.map((row) => {
        const copy = { ...row };
        delete copy.tenantId;
        delete copy.organizationId;
        return copy;
      }),
    };
  });

  await pair("usage", async (runner) => {
    const body = record((await mustGet(runner, "/api/v1/usage?range=week")).body);
    const desk = record(body.desk);
    return {
      range: body.range ?? null,
      desk: pick(desk, ["usd", "display", "unknownCount", "pricedCount", "modelCount", "byModel"]),
    };
  });

  compared.push("audit events");
  const auditRows = async (runner: ApiRunner) =>
    rows((await mustGet(runner, "/api/v1/audit/events")).body, "events")
      .filter((row) => row.event !== "audit.read")
      .map((row) => JSON.stringify(stable(pick(row, ["event", "at", "outcome", "targetKind", "targetId"]))));
  try {
    const before = await auditRows(sideA);
    const after = await auditRows(sideB);
    const remaining = [...after];
    const missing: string[] = [];
    for (const event of before) {
      const index = remaining.indexOf(event);
      if (index >= 0) remaining.splice(index, 1);
      else missing.push(event);
    }
    if (missing.length) mismatches.push(`audit events: ${missing.length} migrated events missing after migration`);
  } catch (error) {
    mismatches.push(`audit events: ${error instanceof Error ? error.message : "failed"}`);
  }
  await pair(
    "audit verify",
    async (runner) => (await mustCall(runner, "POST", "/api/v1/audit/verify")).body.ok === true,
  );
  for (const { labelSuffix, options: wsOpts } of workspaceTargets) {
    await pair(`settings${labelSuffix}`, async (runner) => {
      const settings = (await mustGet(runner, "/api/v1/settings", wsOpts)).body;
      const gateway = record(settings.gateway);
      return {
        status: gateway.status ?? null,
        allowed: gateway.allowed ?? null,
        gatewayName: settings.gatewayName ?? null,
        locale: settings.locale ?? null,
        guide: settings.guide ?? null,
        openaiKeyFingerprint: options.ignoreOpenaiKeyFingerprint ? null : (settings.openaiKeyFingerprint ?? null),
      };
    });
  }
  return { ok: mismatches.length === 0, mismatches, compared };
}
