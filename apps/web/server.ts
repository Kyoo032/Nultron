// MUST stay first. It refuses a hosted process with a bad environment, and only then sets
// AGENTFORGE_APPLY_PENDING_RESET, both before @agentforge/host (and through it @agentforge/db) is
// evaluated — which is when the data dir is created, a queued "Start over" wipe is applied and
// SQLite is opened and migrated. See server-env.ts and SR-25.
import "./server-env";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isServerMode, LOCAL_TENANT_ID, reportAuditEvent } from "@agentforge/core";
import express from "express";
import { attachVoiceUpgrade, getTenant } from "@agentforge/host";
import { handleNodeRequest } from "@agentforge/host/http";
import { resolveBindHost } from "./lib/bind-host";
import { assertHostedEnvComplete, assertHostedModeCoherent, warnWeakDeskVaultKey } from "./server/hosted-mode-guard";
import { getPreviewSession, previewAuthAuditEvent, PreviewGate } from "./server/preview-gate";
import { injectHostedMarker, rootRelativeAssets } from "./lib/hosted-build";
import { isAllowedSpaPath } from "./lib/spa-routes";

const dir = path.dirname(fileURLToPath(import.meta.url));
const isProd = process.env.NODE_ENV === "production";
const DOTFILE_SEGMENT = /(^|\/)\./;

/**
 * The renderer cannot read `process.env`, so the hosted server tells the page what it is by
 * stamping one meta tag into the `index.html` it serves (`lib/hosted-build.ts`). Every branch below
 * is a no-op when this is false, which is the desktop and webdev: their html is byte-for-byte what
 * it was, served by exactly the middleware that served it before.
 */
const hosted = isServerMode(process.env);

/** True ONLY for allowlisted SPA routes that should receive the app shell (SEC-08). */
function wantsAppShell(req: express.Request): boolean {
  return (req.method === "GET" || req.method === "HEAD") && isAllowedSpaPath(req.path);
}

function sendAppShell(res: express.Response, html: string): void {
  res.status(200).type("html").send(html);
}

function sendNotFound(res: express.Response): void {
  res.status(404);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.type("text/plain").send("Not Found\n");
}

/**
 * The one shell the hosted server hands to every navigation: marked, and with its own asset URLs
 * made absolute.
 *
 * Both halves are hosted-only and both are no-ops off it, so the desktop and webdev keep the html
 * they have always had. `rootRelativeAssets` is what makes `/auth/callback` work — see the comment
 * on it; without it the SPA fallback answers the shell's own `./assets/…` with the shell.
 */
function hostedShell(html: string): string {
  return injectHostedMarker(rootRelativeAssets(html), true);
}

async function main() {
  // Both guards already ran from ./server-env, before the host and the database were imported, so a
  // refused boot writes nothing (SR-25). They run again here for two reasons: `@agentforge/db` has
  // loaded `.env` / `.env.local` by now, which ./server-env deliberately does not read, and this
  // call is the one that prints the non-fatal warnings (./server-env mutes them so each appears
  // once). On a correctly configured process this is a second, silent pass.
  //
  // A production build with AGENTFORGE_SERVER off would serve every GET /api/v1/* without a
  // session while the health check still passed, so it refuses to boot instead. See
  // ./server/hosted-mode-guard.
  assertHostedModeCoherent(process.env);
  // And a hosted server with no wrap key, no trusted origin or no portal would report healthy and
  // fail for the first person who signed in, so it names every missing variable and refuses too.
  // Local mode is untouched: both calls return immediately. See ./server/hosted-mode-guard.
  assertHostedEnvComplete(process.env);
  warnWeakDeskVaultKey(process.env);
  const app = express();
  // Identity masking: Express stamps `X-Powered-By: Express` from its init middleware on every
  // response, before any handler of ours runs. Nothing about the software answering should be on the
  // wire, so it is switched off here, at the app, and the host adapter removes it again as a floor
  // (packages/host/src/http-adapter.ts IDENTITY_HEADERS). Must stay above the first `app.use`.
  app.disable("x-powered-by");
  const server = http.createServer(app);
  attachVoiceUpgrade(server);

  // Ahead of the API and of every static file. Null on a hosted server and on a desk that did
  // not set the preview credentials, so those processes keep the middleware stack they had.
  const previewAuditScope: { tenantId: string; orgId: string | null } = {
    tenantId: LOCAL_TENANT_ID,
    orgId: null,
  };
  const previewGate = PreviewGate.fromEnv(process.env, {
    onAuthEvent: (event) => {
      try {
        reportAuditEvent(previewAuthAuditEvent(event, previewAuditScope));
      } catch {
        // Fail-soft: audit failures must never break preview login, logout, or lockout responses.
      }
    },
  });
  if (previewGate) {
    void getTenant()
      .then((tenant) => {
        previewAuditScope.tenantId = tenant.tenantId;
        previewAuditScope.orgId = tenant.organizationId;
      })
      .catch(() => undefined);
    app.use(previewGate.middleware());
  }

  app.use((req, res, next) => {
    const previewSession = previewGate ? getPreviewSession(req) : undefined;
    void handleNodeRequest(req, res, previewSession ? { previewSession } : undefined).then((handled) => {
      if (!handled) {
        next();
      }
    }, next);
  });

  if (isProd) {
    const dist = path.join(dir, "dist");
    const indexFile = path.join(dist, "index.html");
    // Read and prepared once at boot: the built shell never changes under a running server, and a
    // per-request read would put the disk in front of every navigation. Both hosted and standalone
    // production servers rewrite `./assets/...` to `/assets/...` so multi-segment SPA routes such
    // as `/dashboard/finance` and `/auth/callback` resolve scripts and stylesheets from the root.
    const rawShell = readFileSync(indexFile, "utf8");
    const appShell = hosted ? hostedShell(rawShell) : rootRelativeAssets(rawShell);
    // Dotfile pre-guard ahead of `express.static` so probes like `/.env` or `/.git/config`
    // always return a plain 404 with `no-store` and `nosniff`, never `200 text/html` (SEC-08).
    app.use((req, res, next) => {
      let decoded = req.path;
      try {
        decoded = decodeURIComponent(req.path);
      } catch {
        sendNotFound(res);
        return;
      }
      if (DOTFILE_SEGMENT.test(req.path) || DOTFILE_SEGMENT.test(decoded)) {
        sendNotFound(res);
        return;
      }
      next();
    });
    // Ahead of `express.static`, which would otherwise answer `/` and `/index.html` from disk with
    // unrewritten `./assets/...` URLs (and without the hosted marker when hosted is enabled).
    app.use((req, res, next) => {
      if ((req.method === "GET" || req.method === "HEAD") && (req.path === "/" || req.path === "/index.html")) {
        sendAppShell(res, appShell);
        return;
      }
      next();
    });
    app.use(express.static(dist, { index: false, dotfiles: "deny" }));
    app.use((req, res, next) => {
      if (!wantsAppShell(req)) {
        next();
        return;
      }
      sendAppShell(res, appShell);
    });
    // Terminal 404 for every path outside static assets and the SPA route allowlist (SEC-08).
    app.use((_req, res) => {
      sendNotFound(res);
    });
  } else {
    // Loaded here and not at the top: `vite` is a devDependency and the hosted image installs
    // production dependencies only (webapp-deploy/Dockerfile), so a static import would stop the
    // production server from booting. Only webdev and the desktop dev run reach this branch.
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      configFile: path.join(dir, "vite.config.ts"),
      server: { middlewareMode: true, hmr: { server } },
      // Off the hosted server this is untouched: vite serves index.html itself, exactly as webdev
      // and the desktop dev run have always had it. "custom" is the only way to get the transformed
      // html in hand before it goes out, and it is taken only where the marker has to be added.
      appType: hosted ? "custom" : "spa",
    });
    app.use(vite.middlewares);
    if (hosted) {
      app.use((req, res, next) => {
        if (!wantsAppShell(req)) {
          next();
          return;
        }
        void readFile(path.join(dir, "index.html"), "utf8")
          .then((template) => vite.transformIndexHtml(req.originalUrl, template))
          .then((html) => sendAppShell(res, hostedShell(html)))
          .catch((error: unknown) => {
            vite.ssrFixStacktrace(error as Error);
            next(error);
          });
      });
    }
  }

  // Webdev is :3000. PORT only exists so a verification run can bring up an isolated second
  // instance (own AGENTFORGE_DATA_DIR) without touching the operator's desk. BIND_HOST stays
  // loopback unless this is the hosted server, where the proxy is the only public listener;
  // `resolveBindHost` throws rather than let a local run go LAN-wide by accident.
  const port = Number(process.env.PORT) || 3000;
  const host = resolveBindHost(process.env);
  server.listen(port, host, () => {
    console.log(`@agentforge/web:dev: listening on ${host}:${port} (http://${host}:${port})`);
  });
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
