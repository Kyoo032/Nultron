import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ApiError } from "@agentforge/core";
import { jsonError } from "./errors";
import { parseServerOutput } from "./output-schema";

const HOST_SRC_DIR = path.resolve(import.meta.dirname);
const RAW_SCHEMA_PARSE = /\b(?:[A-Za-z0-9_]*[Ss]chema|PAYLOAD_SCHEMAS\[[^\]]+\])\.parse\s*\(/g;

function walkHostSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "handlers" || entry.name === "__fixtures__") {
        continue;
      }
      out.push(...walkHostSources(full));
      continue;
    }
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts") || entry.name.endsWith(".d.ts")) {
      continue;
    }
    out.push(full);
  }
  return out;
}

/**
 * Tool-argument schemas validate model/caller tool inputs inside AgentRuntime rather than HTTP
 * responses routed through `jsonError()`.
 */
const ALLOWED_TOOL_INPUT_FILES = new Set(["data-sources/query-tool.ts"]);

describe("server/model/upstream output schema guard", () => {
  it("maps parseServerOutput failures to ApiError 502 (never ZodError 400) through jsonError", () => {
    const schema = z.object({ title: z.string().min(1) });
    let thrown: unknown;
    try {
      parseServerOutput(schema, { title: "" }, "finance_output_invalid", "The generated brief could not be validated");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ApiError);
    const response = jsonError(thrown);
    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      error: {
        code: "finance_output_invalid",
        message: "The generated brief could not be validated",
      },
    });
  });

  it("allows custom 500 status for internal store invariants", () => {
    const schema = z.object({ id: z.string().min(1) });
    let thrown: unknown;
    try {
      parseServerOutput(schema, { id: "" }, "internal_error", "The record could not be validated", 500);
    } catch (error) {
      thrown = error;
    }
    expect(jsonError(thrown).status).toBe(500);
  });

  it("forbids raw *Schema.parse() outside HTTP handlers so non-input ZodErrors cannot leak as HTTP 400", () => {
    const offenders: string[] = [];
    for (const file of walkHostSources(HOST_SRC_DIR)) {
      const rel = path.relative(HOST_SRC_DIR, file).replace(/\\/g, "/");
      if (ALLOWED_TOOL_INPUT_FILES.has(rel)) {
        continue;
      }
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, index) => {
        if (RAW_SCHEMA_PARSE.test(line)) {
          offenders.push(`${rel}:${index + 1}: ${line.trim()}`);
        }
        RAW_SCHEMA_PARSE.lastIndex = 0;
      });
    }
    expect(
      offenders,
      "Use parseServerOutput() from packages/host/src/output-schema.ts (or .safeParse()) instead of raw .parse() so server/model/upstream validation failures return 502/500 rather than HTTP 400 invalid_request.",
    ).toEqual([]);
  });
});
