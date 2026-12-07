/**
 * F8a — the role × action matrix (acceptance: every "not allowed" cell is a 403).
 *
 * One loop, not 170 hand-written tests: `routeRegistrations()` is the route table itself, and the
 * expectation for each route comes from the same `routeGate` classification `dispatch` enforces
 * (`./role-policy.ts`), so a route added without a classification still lands under a rule — a new
 * mutation defaults to `agents`, which an auditor is refused, and a new read defaults to `read`,
 * which one is refused too. An auditor's whole read surface is `AUDITOR_READ_ROUTES`: anything
 * else is a 403.
 *
 * What this proves: the denial, on a real database, through `dispatch` with four provisioned
 * sessions (owner, admin, member, auditor). A "not denied" cell is asserted only as *not this
 * 403* — the handler behind it may still refuse with its own 4xx/5xx, which is its business, not
 * the gate's.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-role-matrix-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_SECRETS_KEY = "3f8a1c05d97e26b4084fa3c1e5d7290b6c48af13e02d95b7ca6318fd4e7092a5";
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;
delete process.env.AGENTFORGE_SERVER;

import { MEMBERSHIP_ROLES, type MembershipRole, type PortalRole } from "@agentforge/core";
import { dispatch, routeRegistrations } from "./router";
import { isSessionExemptPath } from "./auth";
import {
  ADMINISTER_ROUTES,
  API_KEY_FORBIDDEN_ROUTES,
  AUDIT_ROUTES,
  AUDITOR_READ_ROUTES,
  BUILD_ROUTES,
  OWNER_ONLY_ROUTES,
  routeGate,
  roleDenied,
  type RouteGate,
} from "./role-policy";
import { createSession } from "./auth/session";
import { createMemorySessionStore } from "./auth/session-store";
import type { HostRequest, HostResult } from "./types";

const T0 = Date.now();

const ROLES: readonly MembershipRole[] = MEMBERSHIP_ROLES;

function identity(role: MembershipRole) {
  return { tenantId: `matrix-tenant-${role}`, orgId: `matrix-org-${role}`, userId: `matrix-user-${role}` };
}

/**
 * The classification every registered route lands in. Two assertions about the table itself:
 * every route classifies (never "unclassified" — `routeGate` has a default, which is the point:
 * a new route is refused to the auditor even before anyone names it), and a mutation named in
 * `ADMINISTER_ROUTES` really is a POST/PATCH/PUT/DELETE the table carries.
 */
describe("the role gate's coverage of the route table", () => {
  it("classifies every registered route", () => {
    for (const route of routeRegistrations()) {
      const gate = routeGate(route.method, route.path);
      expect(gate, `${route.method} ${route.path}`).toMatch(
        /^(owner|audit|administer|build|agents|read|auditor-read)$/,
      );
    }
  });

  it("names real routes in each role table and keeps exclusive gate tables disjoint", () => {
    const registered = new Set(routeRegistrations().map((route) => `${route.method} ${route.path}`));
    const tables: ReadonlyArray<readonly [string, ReadonlySet<string>]> = [
      ["auditor-read", AUDITOR_READ_ROUTES],
      ["owner-only", OWNER_ONLY_ROUTES],
      ["administer", ADMINISTER_ROUTES],
      ["build", BUILD_ROUTES],
      ["audit", AUDIT_ROUTES],
      ["api-key-forbidden", API_KEY_FORBIDDEN_ROUTES],
    ];
    for (const [label, table] of tables) {
      for (const key of table) {
        expect(registered.has(key), `${label} ${key}`).toBe(true);
      }
    }

    const exclusive: ReadonlyArray<readonly [string, ReadonlySet<string>]> = [
      ["owner-only", OWNER_ONLY_ROUTES],
      ["audit", AUDIT_ROUTES],
      ["administer", ADMINISTER_ROUTES],
      ["build", BUILD_ROUTES],
      ["auditor-read", AUDITOR_READ_ROUTES],
    ];
    const seen = new Map<string, string>();
    const overlaps: string[] = [];
    for (const [label, table] of exclusive) {
      for (const key of table) {
        const previous = seen.get(key);
        if (previous) {
          overlaps.push(`${key} in both ${previous} and ${label}`);
        } else {
          seen.set(key, label);
        }
      }
    }
    expect(overlaps).toEqual([]);
  });

  it("classifies the unified agent routes deliberately", () => {
    expect(routeGate("GET", "/api/v1/agents")).toBe("read");
    expect(routeGate("POST", "/api/v1/agents")).toBe("agents");
    expect(routeGate("POST", "/api/v1/agents/propose")).toBe("agents");
    expect(routeGate("POST", "/api/v1/agents/install")).toBe("agents");
    expect(routeGate("PATCH", "/api/v1/agents/:agentId")).toBe("agents");
    expect(routeGate("DELETE", "/api/v1/agents/:agentId")).toBe("agents");
  });

  it("leaves no role an undefined answer", () => {
    const gates: readonly RouteGate[] = ["owner", "audit", "administer", "build", "agents", "read", "auditor-read"];
    for (const role of ROLES) {
      for (const gate of gates) {
        expect(typeof roleDenied(role, gate), `${role} × ${gate}`).not.toBe("undefined");
      }
    }
  });
});

describe("the role × action matrix", () => {
  let store: ReturnType<typeof createMemorySessionStore>;
  const sessions = new Map<MembershipRole, string>();

  beforeAll(async () => {
    const { db, ensurePortalOwner, sql } = await import("@agentforge/db");
    store = createMemorySessionStore();
    for (const role of ROLES) {
      // The portal's word on the role: `ensurePortalOwner` takes the claim the token body carried.
      // `builder` is the host's own role (not a portal claim), so seed as `member` and promote the row.
      const portalRole: PortalRole = role === "builder" ? "member" : role;
      const seeded = await ensurePortalOwner(db, { ...identity(role), role: portalRole });
      if (role === "builder") {
        sql
          .prepare("UPDATE organization_members SET role = 'builder' WHERE organization_id = ? AND user_id = ?")
          .run(seeded.organizationId, identity(role).userId);
      }
      const session = createSession({ ...identity(role), now: T0 });
      await store.create(session);
      sessions.set(role, session.id);
    }
  });

  afterAll(async () => {
    const { db } = await import("@agentforge/db");
    db.$client?.close?.();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function requestFor(route: { method: string; path: string }, role: MembershipRole): HostRequest {
    const concrete = route.path.replace(/:[a-zA-Z]+/g, "matrix-missing-id");
    return {
      method: route.method,
      path: concrete,
      query: {},
      params: {},
      // Server mode reads the `__Host-` cookie; send both so the test does not depend on which
      // name the current build prefers.
      headers: {
        cookie: `agentforge_session=${sessions.get(role)}; __Host-agentforge_session=${sessions.get(role)}`,
      },
    } as unknown as HostRequest;
  }

  type SpecPinnedCase = {
    role: MembershipRole;
    method: string;
    path: string;
    body?: unknown;
    denied: boolean;
    message: string;
  };

  /**
   * The request shape `handleNodeRequest` produces. In particular, a browser-sent
   * `agentforge_workspace` cookie has already become `workspaceId` by the time `dispatch` runs;
   * setting both here drives the same path rather than testing the adapter's cookie parser.
   */
  function specRequestFor(entry: SpecPinnedCase, forgedWorkspace = false): HostRequest {
    const request = requestFor({ method: entry.method, path: entry.path }, entry.role);
    if (entry.body !== undefined) {
      request.body = entry.body;
    }
    if (forgedWorkspace) {
      request.workspaceId = "nonexistent";
      request.headers.cookie = `${request.headers.cookie ?? ""}; agentforge_workspace=nonexistent`;
    }
    return request;
  }

  function errorEnvelope(result: HostResult): { code?: string; message?: string } | null {
    if (result.type !== "json") {
      return null;
    }
    const body = (result.body ?? {}) as { error?: { code?: string; message?: string } };
    return body.error ?? null;
  }

  async function expectSpecPinnedDenial(entry: SpecPinnedCase, forgedWorkspace = false): Promise<void> {
    const result = await dispatch(specRequestFor(entry, forgedWorkspace), { serverMode: true, sessionStore: store });
    const error = errorEnvelope(result);
    const denied = result.status === 403 && error?.code === "forbidden";
    const label = `${entry.role} ${entry.method} ${entry.path}${forgedWorkspace ? " with forged workspace" : ""}`;
    const detail = `${label}: status ${result.status}, error ${JSON.stringify(error)}`;
    expect(denied, detail).toBe(entry.denied);
    if (entry.denied) {
      expect(result.status, label).toBe(403);
      expect(error?.message, label).toBe(entry.message);
    }
  }

  /** Handlers read `isServerMode()` from the environment; `dispatch`'s option alone does not reach them. */
  async function withHostedServerEnv<T>(run: () => Promise<T>): Promise<T> {
    const previous = process.env.AGENTFORGE_SERVER;
    process.env.AGENTFORGE_SERVER = "1";
    try {
      return await run();
    } finally {
      if (previous === undefined) {
        delete process.env.AGENTFORGE_SERVER;
      } else {
        process.env.AGENTFORGE_SERVER = previous;
      }
    }
  }

  /** `true` when the answer is the role gate's own 403, not a handler's refusal. */
  function isRoleDenial(result: HostResult, role: MembershipRole, gate: RouteGate): boolean {
    if (result.type !== "json" || result.status !== 403) {
      return false;
    }
    // Handlers have their own 403s (e.g. the desk-owner checks in customers.ts), so the gate's
    // denial is identified by its exact message, not the code alone.
    const body = (result as { body?: { error?: { code?: string; message?: string } } }).body;
    return body?.error?.code === "forbidden" && body.error.message === roleDenied(role, gate);
  }

  /**
   * Denied or not, from the route's gate for this role. The session-exempt paths are skipped: the
   * gate never sees them, so there is no denial to check.
   */
  function denied(role: MembershipRole, gate: RouteGate): boolean {
    return roleDenied(role, gate) !== null;
  }

  it.each(ROLES)(
    "role %s gets the gate's answer on every registered route",
    async (role) => {
      const routes = routeRegistrations().filter((route) => !isSessionExemptPath(route.method, route.path));
      for (const route of routes) {
        const gate = routeGate(route.method, route.path);
        const result = await dispatch(requestFor(route, role), { serverMode: true, sessionStore: store });
        const label = `${role} ${route.method} ${route.path} (${gate})`;
        if (denied(role, gate)) {
          expect(isRoleDenial(result, role, gate), label).toBe(true);
        } else {
          expect(isRoleDenial(result, role, gate), label).toBe(false);
        }
      }
    },
    120_000,
  );

  it("pins the member denials the spec names, independently of the policy tables", async () => {
    const administerMessage = "Only an owner or an admin can change this.";
    const cases: SpecPinnedCase[] = [
      {
        role: "member",
        method: "DELETE",
        path: "/api/v1/workspaces/:workspaceId",
        denied: true,
        message: administerMessage,
      },
      {
        role: "member",
        method: "POST",
        path: "/api/v1/mcp/connectors/:connectorId",
        denied: true,
        message: administerMessage,
      },
      { role: "member", method: "PUT", path: "/api/v1/knowledge/models", denied: true, message: administerMessage },
      {
        role: "member",
        method: "POST",
        path: "/api/v1/team/hire",
        body: { modes: ["finance"] },
        denied: true,
        message: administerMessage,
      },
      {
        role: "member",
        method: "POST",
        path: "/api/v1/team/release",
        body: { mode: "finance" },
        denied: true,
        message: administerMessage,
      },
    ];
    await withHostedServerEnv(async () => {
      for (const entry of cases) {
        await expectSpecPinnedDenial(entry);
      }
    });
  });

  it("pins the auditor denials the spec names, with and without a forged workspace cookie", async () => {
    const cases: SpecPinnedCase[] = [
      {
        role: "auditor",
        method: "POST",
        path: "/api/v1/finance/import",
        denied: true,
        message: "An auditor cannot run agents.",
      },
      {
        role: "auditor",
        method: "POST",
        path: "/api/v1/market/board",
        denied: true,
        message: "An auditor cannot run agents.",
      },
      {
        role: "auditor",
        method: "GET",
        path: "/api/v1/edit/doctor",
        denied: true,
        message: "An auditor sees the Activity Log and Usage, not content.",
      },
      {
        role: "auditor",
        method: "GET",
        path: "/api/v1/videos/examples",
        denied: true,
        message: "An auditor sees the Activity Log and Usage, not content.",
      },
    ];
    for (const entry of cases) {
      await expectSpecPinnedDenial(entry);
      await expectSpecPinnedDenial(entry, true);
    }
  });

  /**
   * A few cells pinned by hand, not derived from `routeGate`/`roleDenied`: the loop above proves
   * the gate enforces its own classification, these prove the classification itself names the
   * right routes (a route filed under the wrong class still passes the loop).
   */
  it("pins named routes to the denial the spec gives them", async () => {
    const cases: Array<{ role: MembershipRole; method: string; path: string; denied: boolean }> = [
      { role: "auditor", method: "GET", path: "/api/v1/threads", denied: true },
      { role: "auditor", method: "POST", path: "/api/v1/settings", denied: true },
      { role: "auditor", method: "GET", path: "/api/v1/settings", denied: false },
      { role: "member", method: "POST", path: "/api/v1/billing/top-up", denied: true },
      { role: "admin", method: "POST", path: "/api/v1/settings", denied: false },
      { role: "owner", method: "GET", path: "/api/v1/threads", denied: false },
      // SEC-03: PUT /api/v1/settings/policy is owner-only.
      { role: "owner", method: "PUT", path: "/api/v1/settings/policy", denied: false },
      { role: "admin", method: "PUT", path: "/api/v1/settings/policy", denied: true },
      { role: "member", method: "PUT", path: "/api/v1/settings/policy", denied: true },
      { role: "auditor", method: "PUT", path: "/api/v1/settings/policy", denied: true },
      // SEC-02: POST /api/v1/settings/gateway/rollback is owner/admin only.
      { role: "owner", method: "POST", path: "/api/v1/settings/gateway/rollback", denied: false },
      { role: "admin", method: "POST", path: "/api/v1/settings/gateway/rollback", denied: false },
      { role: "builder", method: "POST", path: "/api/v1/settings/gateway/rollback", denied: true },
      { role: "member", method: "POST", path: "/api/v1/settings/gateway/rollback", denied: true },
      { role: "auditor", method: "POST", path: "/api/v1/settings/gateway/rollback", denied: true },
      // DFIND-201: builder can reach agent build routes (canBuild), while member/auditor stay denied
      // and builder stays denied on owner/admin/audit surfaces.
      { role: "builder", method: "POST", path: "/api/v1/workspaces/:workspaceId/agents", denied: false },
      { role: "builder", method: "POST", path: "/api/v1/agents/:agentId/soul", denied: false },
      { role: "member", method: "POST", path: "/api/v1/agents/:agentId/soul", denied: true },
      { role: "auditor", method: "POST", path: "/api/v1/agents/:agentId/soul", denied: true },
      { role: "builder", method: "DELETE", path: "/api/v1/workspaces/:workspaceId", denied: true },
      { role: "builder", method: "PUT", path: "/api/v1/settings/policy", denied: true },
      { role: "builder", method: "GET", path: "/api/v1/audit/events", denied: true },
    ];
    for (const entry of cases) {
      const result = await dispatch(
        requestFor({ method: entry.method, path: entry.path } as Parameters<typeof requestFor>[0], entry.role),
        { serverMode: true, sessionStore: store },
      );
      const gate = routeGate(entry.method, entry.path);
      expect(isRoleDenial(result, entry.role, gate), `${entry.role} ${entry.method} ${entry.path}`).toBe(entry.denied);
      // An "allowed" cell is proven by the handler answering, not by any absence of the gate's 403:
      // a router-level 404 would mean the route never resolved, which proves nothing about the gate.
      // Parameterized routes (`:workspaceId`, `:agentId`) legitimately reach their handler and answer
      // `not_found` for `"matrix-missing-id"`; rollback legitimately answers `no_previous_key`.
      if (!entry.denied && entry.path !== "/api/v1/settings/gateway/rollback" && !entry.path.includes(":")) {
        expect(result.status, `${entry.role} ${entry.method} ${entry.path} resolved`).not.toBe(404);
      }
      if (!entry.denied && entry.path.includes(":")) {
        expect(errorEnvelope(result)?.code, `${entry.role} ${entry.method} ${entry.path} reached handler`).not.toBe(
          "route_not_found",
        );
      }
      if (!entry.denied && entry.path === "/api/v1/settings/gateway/rollback") {
        expect(errorEnvelope(result)?.code).toBe("no_previous_key");
      }
    }
  });

  it("refuses apikey-* actors on PUT /api/v1/settings/policy and POST /api/v1/settings/gateway/rollback (SEC-02/SEC-03)", async () => {
    const apiSession = createSession({
      tenantId: "matrix-tenant-owner",
      orgId: "matrix-org-owner",
      userId: "apikey-service-1",
      now: T0,
    });
    await store.create(apiSession);
    const { db, ensurePortalOwner } = await import("@agentforge/db");
    await ensurePortalOwner(db, {
      tenantId: "matrix-tenant-owner",
      orgId: "matrix-org-owner",
      userId: "apikey-service-1",
      role: "owner",
    });

    for (const [method, path, body] of [
      ["PUT", "/api/v1/settings/policy", { editTurnCapUsd: 3 }],
      ["POST", "/api/v1/settings/gateway/rollback", {}],
    ] as const) {
      const result = await dispatch(
        {
          method,
          path,
          query: {},
          params: {},
          headers: {
            cookie: `agentforge_session=${apiSession.id}; __Host-agentforge_session=${apiSession.id}`,
          },
          body,
        } as unknown as HostRequest,
        { serverMode: true, sessionStore: store },
      );
      expect(result.status, `${method} ${path}`).toBe(403);
      expect(errorEnvelope(result)?.code).toBe("forbidden");
    }
  });
});
