import { ApiError } from "@agentforge/core";
import type { HostRequest } from "../types";
import { hostPortalCheck, hostSessionStore } from "./index";
import { PORTAL_TIMEOUT_MS, portalBaseUrl } from "./portal-client";
import { verifySession } from "./session";

export type StepUpAction = "gateway_key_change" | "gateway_key_delete" | "data_reset";
export type StepUpProof = { readonly password: string } | { readonly totp: string } | { readonly emailCode: string };

export function isStepUpAction(action: unknown): action is StepUpAction {
  return action === "gateway_key_change" || action === "gateway_key_delete" || action === "data_reset";
}

export async function verifyActionStepUp(
  request: HostRequest,
  action: StepUpAction,
  proof: StepUpProof,
): Promise<boolean> {
  return (await requestStepUp(request, action, proof))?.action === action;
}

export async function sendActionStepUpCode(request: HostRequest, action: StepUpAction): Promise<boolean> {
  return (await requestStepUp(request, action, { sendCode: true }))?.sent === true;
}

async function requestStepUp(
  request: HostRequest,
  action: StepUpAction,
  input: StepUpProof | { readonly sendCode: true },
): Promise<Record<string, unknown> | null> {
  if (!request.session) return null;
  const store = hostSessionStore();
  const verdict = verifySession(await store.find(request.session.id));
  if (!verdict.ok) return null;
  const { session } = verdict;
  if (session.userId !== request.session.userId || session.tenantId !== request.session.tenantId ||
      session.orgId !== request.session.orgId) return null;
  const outcome = await hostPortalCheck().refresh(session, { store });
  if (outcome.kind === "unanswered") throw new ApiError("portal_unavailable", "Could not reach the sign-in service.", 503);
  if (outcome.kind !== "rotated") return null;
  try {
    const response = await fetch(`${portalBaseUrl()}/auth/step-up`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${outcome.tokens.accessToken}`,
      },
      body: JSON.stringify({ action, ...input }),
      redirect: "error",
      signal: AbortSignal.timeout(PORTAL_TIMEOUT_MS),
    });
    if (response.status === 429) throw new ApiError("reauth_rate_limited", "Too many attempts.", 429);
    if (response.status >= 500) throw new Error("Portal verification unavailable");
    if (response.status === 403 && "sendCode" in input) {
      const refusal: unknown = await response.json();
      if (refusal && typeof refusal === "object" && "error" in refusal && refusal.error === "step_up_totp_required") {
        throw new ApiError("reauth_totp_required", "Use your enrolled authenticator.", 403);
      }
    }
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    return payload !== null && typeof payload === "object" ? payload as Record<string, unknown> : null;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("portal_unavailable", "Could not reach the sign-in service.", 503);
  }
}
