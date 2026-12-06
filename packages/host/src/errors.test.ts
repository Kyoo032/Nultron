import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiError } from "@agentforge/core";
import { z } from "zod";
import { jsonError } from "./errors";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-errors-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;

let SpendGuardErrorCtor: typeof import("./spend-guard").SpendGuardError;

describe("jsonError", () => {
  beforeAll(async () => {
    ({ SpendGuardError: SpendGuardErrorCtor } = await import("./spend-guard"));
  });

  afterAll(async () => {
    const { sql } = await import("@agentforge/db");
    sql.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("does not echo API keys in internal errors", () => {
    const result = jsonError(new Error("upstream 401 Authorization: Bearer sk-secret-key-value"));
    const body = result.body as { error: { message: string } };
    expect(result.status).toBe(500);
    expect(body.error.message).not.toContain("sk-secret-key-value");
    expect(body.error.message).toContain("[REDACTED]");
  });

  it("redacts keys on ApiError bodies too", () => {
    const result = jsonError(new ApiError("probe_failed", "bad key sk-secret-key-value", 502));
    const body = result.body as { error: { message: string } };
    expect(result.status).toBe(502);
    expect(body.error.message).not.toContain("sk-secret-key-value");
  });

  it("maps tenant_required to a local-owner error, not sign-in", () => {
    const result = jsonError(new Error("tenant_required"));
    const body = result.body as { error: { message: string } };
    expect(result.status).toBe(401);
    expect(body.error.message.toLowerCase()).not.toContain("sign in");
  });

  it("preserves SpendGuardError headers and structured payload fields instead of stripping them as plain ApiError", () => {
    const error = new SpendGuardErrorCtor("rate_limited", "Too many requests for sk-secret-key-value", 429, {
      headers: {
        "Retry-After": "12",
        "RateLimit-Limit": "30",
        "RateLimit-Remaining": "0",
      },
      extra: {
        retryAfterSeconds: 12,
        bucket: "text",
      },
    });
    const result = jsonError(error);
    expect(result.status).toBe(429);
    expect(result.headers).toEqual({
      "Retry-After": "12",
      "RateLimit-Limit": "30",
      "RateLimit-Remaining": "0",
    });
    expect(result.body).toEqual({
      error: {
        code: "rate_limited",
        message: "Too many requests for [REDACTED]",
        retryAfterSeconds: 12,
        bucket: "text",
      },
    });
  });

  it("preserves cost_confirmation_required fields on SpendGuardError", () => {
    const error = new SpendGuardErrorCtor("cost_confirmation_required", "Confirm before generating.", 409, {
      extra: {
        estimatedUsd: 1.5,
        thresholdUsd: 1,
        cheaperAlternatives: [{ model: "fast-model", estimatedUsd: 0.25 }],
      },
    });
    const result = jsonError(error);
    expect(result.status).toBe(409);
    expect(result.headers).toBeUndefined();
    expect(result.body).toMatchObject({
      error: {
        code: "cost_confirmation_required",
        estimatedUsd: 1.5,
        thresholdUsd: 1,
        cheaperAlternatives: [{ model: "fast-model", estimatedUsd: 0.25 }],
      },
    });
  });

  it("maps uncaught ZodError to HTTP 400 invalid_request with concise field issues instead of 500 raw JSON", () => {
    const schema = z.object({
      name: z.string().min(1),
      kind: z.enum(["s3", "postgres"]),
    });
    let thrown: unknown;
    try {
      schema.parse({ kind: "invalid" });
    } catch (error) {
      thrown = error;
    }
    const result = jsonError(thrown);
    const body = result.body as { error: { code: string; message: string } };
    expect(result.status).toBe(400);
    expect(body.error.code).toBe("invalid_request");
    expect(body.error.message).toContain("name:");
    expect(body.error.message).toContain("kind:");
    expect(body.error.message.trim().startsWith("[")).toBe(false);
  });

  it("redacts secrets in ZodError custom messages", () => {
    const schema = z.string().superRefine((val, ctx) => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `bad token ${val}` });
    });
    let thrown: unknown;
    try {
      schema.parse("sk-secret-key-value");
    } catch (error) {
      thrown = error;
    }
    const result = jsonError(thrown);
    const body = result.body as { error: { code: string; message: string } };
    expect(result.status).toBe(400);
    expect(body.error.code).toBe("invalid_request");
    expect(body.error.message).not.toContain("sk-secret-key-value");
    expect(body.error.message).toContain("[REDACTED]");
  });
});
