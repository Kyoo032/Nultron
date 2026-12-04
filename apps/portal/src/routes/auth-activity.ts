import type { PortalRuntime } from "../flows/context";
import { authenticate, readBearer } from "../flows/session";
import type { PortalRequest, PortalRoute } from "../server";
import { jsonResponse } from "./support";

export function authActivityRoutes(runtime: PortalRuntime): readonly PortalRoute[] {
  if (runtime.config.signInMode !== "password") return [];
  return [{ method: "GET", path: "/auth/activity", handle: (request) => authActivity(runtime, request) }];
}

async function authActivity(runtime: PortalRuntime, request: PortalRequest) {
  const auth = authenticate(runtime, readBearer(request.headers));
  if (!auth.ok) return jsonResponse(401, { error: "session_required" });
  const { tid, oid, sub, did, sid } = auth.claims;
  return runtime.store.tx(tid, async (ops) => {
    const session = await ops.sessions.findById(sid);
    if (!session || session.userId !== sub || session.orgId !== oid || session.deviceId !== did ||
      session.revokedAt !== null || Date.parse(session.absoluteExpiresAt) <= runtime.clock.now().getTime() ||
      await ops.loginPrecheck({ userId: sub, deviceId: did, sessionId: sid }) !== "ok") {
      return jsonResponse(401, { error: "session_required" });
    }
    const user = await ops.users.findById(sub);
    if (user?.role !== "owner" || user.orgId !== oid) return jsonResponse(403, { error: "owner_required" });
    const rows = await ops.audit.list({
      tenantId: tid,
      orgId: oid,
      actions: ["password.failed", "password.withheld", "password.locked", "password.lock_repeated", "mfa.failed"],
      limit: 50,
    });
    return jsonResponse(200, { events: rows.map((row) => ({
      id: row.id,
      at: row.createdAt,
      event: row.action,
      targetId: row.targetId,
      ip: row.ip,
      userAgent: row.userAgent,
    })) }, { "cache-control": "no-store" });
  });
}
