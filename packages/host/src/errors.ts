import { ApiError, redactSecrets } from "@agentforge/core";
import { ZodError, type ZodIssue } from "zod";
import type { HostJsonResult } from "./types";
import { isGatewayBlockedError } from "./gateway-gate";

const LOCAL_OWNER_UNAVAILABLE = "Local owner context is unavailable on this machine.";
const MAX_ZOD_ISSUES = 4;

type SpendGuardErrorLike = ApiError & {
  readonly headers: Record<string, string>;
  readonly payload: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Structural check for `SpendGuardError` (`./spend-guard.ts`) so `errors.ts` stays free of
 * `@agentforge/db` / `spend-guard` import edges while never stripping rate-limit headers or
 * structured refusal fields when a handler calls `jsonError(error)` directly.
 */
function isSpendGuardErrorLike(error: unknown): error is SpendGuardErrorLike {
  if (!(error instanceof ApiError) || error.name !== "SpendGuardError") {
    return false;
  }
  const candidate = error as unknown as { headers?: unknown; payload?: unknown };
  return isRecord(candidate.headers) && isRecord(candidate.payload);
}

function redactSpendGuardPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const inner = payload.error;
  if (!isRecord(inner) || typeof inner.message !== "string") {
    return { ...payload };
  }
  return {
    ...payload,
    error: {
      ...inner,
      message: redactSecrets(inner.message),
    },
  };
}

export function formatZodIssues(issues: readonly ZodIssue[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const issue of issues) {
    const field = issue.path.length > 0 ? issue.path.map(String).join(".") : "";
    const text = field ? `${field}: ${issue.message}` : issue.message;
    if (!seen.has(text)) {
      seen.add(text);
      parts.push(text);
    }
    if (parts.length >= MAX_ZOD_ISSUES) {
      break;
    }
  }
  return parts.length > 0 ? `Invalid request: ${parts.join("; ")}` : "Invalid request";
}

function asMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === "string" && error.length > 0) {
    return error;
  }
  return "Internal error";
}

export function jsonError(error: unknown): HostJsonResult {
  // The one flat error body in the host: the renderer's `parseGatewayBlocked` reads
  // `record.error === "gateway_blocked"` and `record.status` at the top level, not inside an envelope.
  if (isGatewayBlockedError(error)) {
    return {
      type: "json",
      status: error.status,
      body: { error: error.code, status: error.gateStatus, message: redactSecrets(error.message) },
    };
  }
  if (isSpendGuardErrorLike(error)) {
    const headers = Object.keys(error.headers).length > 0 ? { ...error.headers } : undefined;
    return {
      type: "json",
      status: error.status,
      body: redactSpendGuardPayload(error.payload),
      headers,
    };
  }
  if (error instanceof ApiError) {
    return {
      type: "json",
      status: error.status,
      body: {
        error: {
          code: error.code,
          message: redactSecrets(error.message),
          ...(error.suggestModel ? { suggestModel: error.suggestModel } : {}),
        },
      },
    };
  }
  if (error instanceof ZodError) {
    return {
      type: "json",
      status: 400,
      body: { error: { code: "invalid_request", message: redactSecrets(formatZodIssues(error.issues)) } },
    };
  }
  const message = asMessage(error);
  if (message === "tenant_required" || message === "UNAUTHORIZED") {
    return {
      type: "json",
      status: 401,
      body: { error: { code: "unauthorized", message: LOCAL_OWNER_UNAVAILABLE } },
    };
  }
  return {
    type: "json",
    status: 500,
    body: { error: { code: "internal_error", message: redactSecrets(message) } },
  };
}

export function jsonOk(
  body: unknown,
  status = 200,
  cookies?: HostJsonResult["cookies"],
  headers?: HostJsonResult["headers"],
): HostJsonResult {
  return { type: "json", status, body, cookies, headers };
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}
