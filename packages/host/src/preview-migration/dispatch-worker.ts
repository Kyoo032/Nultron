import path from "node:path";
import readline from "node:readline";

type WorkerConfig = {
  dataDir: string;
  secretsKey: string;
  serverMode: boolean;
  gatewayNames?: string;
  previewGatewayEndpoint?: string | null;
  session?: {
    id: string;
    tenantId: string;
    orgId: string;
    userId: string;
    gatewayEndpoint?: string | null;
  };
  endpointKey?: string | null;
};

function bytesBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

async function main(): Promise<void> {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.done) return;
  const config = JSON.parse(first.value) as WorkerConfig;
  process.env.AGENTFORGE_DATA_DIR = config.dataDir;
  process.env.MEDIA_ROOT = path.join(config.dataDir, "media");
  process.env.AGENTFORGE_SECRETS_KEY = config.secretsKey;
  if (config.serverMode) process.env.AGENTFORGE_SERVER = "1";
  else delete process.env.AGENTFORGE_SERVER;
  if (config.gatewayNames) process.env.AGENTFORGE_GATEWAY_NAMES = config.gatewayNames;
  delete process.env.AGENTFORGE_GATEWAY_URL;
  delete process.env.AGENTFORGE_GATEWAY_NAME;
  if (!config.serverMode && config.previewGatewayEndpoint) {
    process.env.AGENTFORGE_GATEWAY_URL = config.previewGatewayEndpoint;
    const wanted = config.previewGatewayEndpoint.trim().replace(/\/+$/, "").toLowerCase();
    try {
      const names = JSON.parse(config.gatewayNames ?? "{}") as Record<string, unknown>;
      for (const [endpoint, name] of Object.entries(names)) {
        if (endpoint.trim().replace(/\/+$/, "").toLowerCase() === wanted && typeof name === "string" && name.trim()) {
          process.env.AGENTFORGE_GATEWAY_NAME = name.trim();
          break;
        }
      }
    } catch {
      // Branding metadata is optional; a malformed map must not break the dispatch worker.
    }
  }
  delete process.env.DATABASE_URL;
  delete process.env.AGENTFORGE_RUNTIME;
  delete process.env.AGENTFORGE_SETTINGS_PATH;

  const [{ dispatch }, { createMemorySessionStore }] = await Promise.all([
    import("../router"),
    import("../auth/session-store"),
  ]);
  const now = Date.now();
  let sessionStore: NonNullable<Parameters<typeof dispatch>[1]>["sessionStore"];
  let cookie = "";
  if (config.serverMode && config.session) {
    sessionStore = createMemorySessionStore();
    const session = {
      ...config.session,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + 12 * 60 * 60 * 1000,
      absoluteExpiresAt: now + 30 * 24 * 60 * 60 * 1000,
      revokedAt: null,
      portalCheckedAt: now,
    };
    await sessionStore.create(session, null, config.endpointKey ?? null);
    cookie = `__Host-agentforge_session=${config.session.id}`;
  }
  const portalCheck = {
    refresh: async () => ({ kind: "no_tokens" as const }),
    gate: async () => ({ ok: true as const }),
    recheckOthers: () => {},
  };

  for await (const line of iterator) {
    if (!line.trim()) continue;
    const request = JSON.parse(line) as {
      id: number;
      method: string;
      route: string;
      workspaceId?: string;
      headers?: Record<string, string>;
    };
    try {
      const [pathname, queryString = ""] = request.route.split("?");
      const result = await dispatch(
        {
          method: request.method,
          path: pathname,
          query: Object.fromEntries(new URLSearchParams(queryString)),
          params: {},
          headers: {
            ...(request.headers ?? {}),
            ...(cookie || request.headers?.cookie
              ? { cookie: [cookie, request.headers?.cookie].filter(Boolean).join("; ") }
              : {}),
          },
          ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
        },
        { serverMode: config.serverMode, ...(sessionStore ? { sessionStore } : {}), portalCheck },
      );
      let serialized: Record<string, unknown>;
      if (result.type === "bytes") {
        serialized = {
          type: result.type,
          status: result.status,
          bytes: bytesBase64(result.bytes),
          contentType: result.contentType,
        };
      } else if (result.type === "stream") {
        const events: string[] = [];
        for await (const event of result.events) events.push(event);
        serialized = { type: result.type, status: result.status, body: events };
      } else {
        serialized = { type: result.type, status: result.status, body: result.body };
      }
      process.stdout.write(`${JSON.stringify({ id: request.id, result: serialized })}\n`);
    } catch (error) {
      process.stdout.write(
        `${JSON.stringify({ id: request.id, error: error instanceof Error ? error.message : "dispatch failed" })}\n`,
      );
    }
  }
}

main().catch(() => process.exit(1));
