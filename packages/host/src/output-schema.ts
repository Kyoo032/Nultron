import { ApiError } from "@agentforge/core";

export type SafeParseSchema<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
};

/**
 * Validate a server-assembled, model-produced, or upstream-fetched value without throwing a raw
 * `ZodError` into `jsonError()`, which reserves `ZodError` for HTTP 400 `invalid_request` caller input.
 */
export function parseServerOutput<T>(
  schema: SafeParseSchema<T>,
  value: unknown,
  code: string,
  message: string,
  status = 502,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ApiError(code, message, status);
  }
  return parsed.data;
}
