import { ApiError, isServerMode } from "@agentforge/core";
import { cancelMfaSetup, confirmMfaSetup, disableMfa, getMfaStatus, startMfaSetup } from "../auth/mfa";
import { jsonError, jsonOk } from "../errors";
import type { HostRequest, HostResult } from "../types";

const NO_STORE = { "cache-control": "no-store" } as const;

function notLocalDesk(): void {
  if (!isServerMode()) {
    throw new ApiError("not_found", "Not available in local desk mode.", 404);
  }
}

function bodyObject(request: HostRequest): Record<string, unknown> {
  if (request.body === undefined || request.body === null) {
    return {};
  }
  if (typeof request.body !== "object" || Array.isArray(request.body)) {
    throw new ApiError("invalid_request", "A JSON object body is required.", 400);
  }
  return request.body as Record<string, unknown>;
}

function optionalPassword(body: Record<string, unknown>): Record<string, unknown> {
  const password = body.password;
  if (password === undefined) {
    return {};
  }
  if (typeof password !== "string" || password.length === 0 || password.length > 800) {
    throw new ApiError("invalid_request", "A valid password is required.", 400);
  }
  return { password };
}

function requiredCode(body: Record<string, unknown>, recoveryAllowed = false): string {
  const code = body.code;
  if (typeof code !== "string") {
    throw new ApiError("invalid_request", "An authenticator code is required.", 400);
  }
  const trimmed = code.trim();
  const compactDigits = trimmed.replace(/\s+/g, "");
  if (/^\d{6}$/.test(compactDigits)) {
    return compactDigits;
  }
  if (recoveryAllowed && /^[0-9a-zA-Z-]{6,80}$/.test(trimmed)) {
    return trimmed;
  }
  throw new ApiError(
    "invalid_request",
    recoveryAllowed
      ? "Enter the 6-digit authenticator code or a recovery code."
      : "Enter the 6-digit authenticator code.",
    400,
  );
}

async function answer(operation: () => Promise<unknown>): Promise<HostResult> {
  try {
    return jsonOk(await operation(), 200, undefined, { ...NO_STORE });
  } catch (error) {
    return jsonError(error);
  }
}

export async function handleGetSettingsMfa(request: HostRequest): Promise<HostResult> {
  return answer(async () => {
    notLocalDesk();
    return getMfaStatus(request);
  });
}

export async function handlePostSettingsMfaSetup(request: HostRequest): Promise<HostResult> {
  return answer(async () => {
    notLocalDesk();
    const body = bodyObject(request);
    return startMfaSetup(request, optionalPassword(body));
  });
}

export async function handlePostSettingsMfaConfirm(request: HostRequest): Promise<HostResult> {
  return answer(async () => {
    notLocalDesk();
    const body = bodyObject(request);
    return confirmMfaSetup(request, { code: requiredCode(body) });
  });
}

export async function handlePostSettingsMfaDisable(request: HostRequest): Promise<HostResult> {
  return answer(async () => {
    notLocalDesk();
    const body = bodyObject(request);
    return disableMfa(request, { code: requiredCode(body, true), ...optionalPassword(body) });
  });
}

export async function handlePostSettingsMfaCancel(request: HostRequest): Promise<HostResult> {
  return answer(async () => {
    notLocalDesk();
    bodyObject(request);
    return cancelMfaSetup(request);
  });
}
