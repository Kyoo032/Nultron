import { ApiError } from "@agentforge/core";
import type { HostRequest } from "../types";
import { hostPortalCheck, hostSessionStore } from "./index";
import { PORTAL_TIMEOUT_MS, portalBaseUrl } from "./portal-client";
import { verifySession } from "./session";

export type StepUpAction = "gateway_key_change" | "gateway_key_delete" | "data_reset";
export type StepUpProof = { readonly password: string } | { readonly totp: string };

export async function verifyActionStepUp(
  request: HostRequest,
  action: StepUpAction,
  proof: StepUpProof,
): Promise<boolean> {
  if (!request.session) return false;
  const store = hostSessionStore();
  const verdict = verifySession(await store.find(request.session.id));
  if (!verdict.ok) return false;
  const { session } = verdict;
  if (session.userId !== request.session.userId || session.tenantId !== request.session.tenantId ||
      session.orgId !== request.session.orgId) return false;
  const outcome = await hostPortalCheck().refresh(session, { store });
  if (outcome.kind === "unanswered") throw new ApiError("portal_unavailable", "Could not reach the sign-in service.", 503);
  if (outcome.kind !== "rotated") return false;
  try {
    const response = await fetch(`${portalBaseUrl()}/auth/step-up`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${outcome.tokens.accessToken}`,
      },
      body: JSON.stringify({ action, ...proof }),
      redirect: "error",
      signal: AbortSignal.timeout(PORTAL_TIMEOUT_MS),
    });
    if (response.status === 429) throw new ApiError("reauth_rate_limited", "Too many attempts.", 429);
    if (response.status >= 500) throw new Error("Portal verification unavailable");
    if (!response.ok) return false;
    const payload: unknown = await response.json();
    return payload !== null && typeof payload === "object" && "action" in payload && payload.action === action;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("portal_unavailable", "Could not reach the sign-in service.", 503);
  }
}
