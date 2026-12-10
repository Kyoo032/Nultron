import { ApiError, isServerMode } from "@agentforge/core";
import { changeAccountPassword } from "../auth/password";
import { jsonError, jsonOk } from "../errors";
import type { HostRequest, HostResult } from "../types";

const NO_STORE = { "cache-control": "no-store" } as const;

function passwordField(body: Record<string, unknown>, name: "currentPassword" | "newPassword" | "confirmPassword"): string {
  const value = body[name];
  if (typeof value !== "string" || value.length === 0 || value.length > 800) {
    throw new ApiError("invalid_request", "Valid current, new, and confirmation passwords are required.", 400);
  }
  return value;
}

export async function handlePostSettingsPassword(request: HostRequest): Promise<HostResult> {
  try {
    if (!isServerMode()) {
      throw new ApiError("not_found", "Not available in local desk mode.", 404);
    }
    const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
      ? request.body as Record<string, unknown>
      : {};
    const code = body.code;
    if (code !== undefined && (typeof code !== "string" || code.length > 64)) {
      throw new ApiError("invalid_request", "The authenticator or recovery code is not valid.", 400);
    }
    const result = await changeAccountPassword(request, {
      currentPassword: passwordField(body, "currentPassword"),
      newPassword: passwordField(body, "newPassword"),
      confirmPassword: passwordField(body, "confirmPassword"),
      ...(code === undefined ? {} : { code }),
    });
    return jsonOk(result, 200, undefined, { ...NO_STORE });
  } catch (error) {
    return jsonError(error);
  }
}
