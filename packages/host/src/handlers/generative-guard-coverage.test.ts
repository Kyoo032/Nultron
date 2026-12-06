import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const HANDLERS_DIR = import.meta.dirname;
const HOST_SRC_DIR = path.resolve(HANDLERS_DIR, "..");

/**
 * Thin handlers that check `requireGatewayAllowed*` at the HTTP edge and immediately delegate
 * execution (and SEC-05 spend/RPM enforcement) to a shared host module. Each entry is paired
 * with the delegate file, which this test verifies enforces SEC-05 spend/RPM admission.
 */
const DELEGATING_GATEWAY_HANDLERS: Record<string, string> = {
  "enhance-prompt.ts": "job-regen.ts",
  "runs.ts": "runs.ts",
};

/**
 * Non-generative `streamJob()` routes that never reach a model or spend tenant quota
 * (machine-wide first-run component installer, refused in hosted server mode).
 */
const MACHINE_SCOPED_STREAM_HANDLERS = new Set(["components.ts"]);

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

/**
 * Extracts the top-level 2nd argument (options object) of every `streamJob(run, options)` call.
 */
function extractStreamJobSecondArgs(code: string): Array<string | null> {
  const results: Array<string | null> = [];
  const callRe = /\bstreamJob\s*\(/g;
  for (const match of code.matchAll(callRe)) {
    const start = (match.index ?? 0) + match[0].length;
    let depthParen = 1;
    let depthBrace = 0;
    let depthBracket = 0;
    let quote: string | null = null;
    let escaped = false;
    let secondArgStart = -1;
    let endIndex = -1;

    for (let i = start; i < code.length; i++) {
      const ch = code[i];
      if (quote) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(") depthParen++;
      else if (ch === ")") {
        depthParen--;
        if (depthParen === 0) {
          endIndex = i;
          break;
        }
      } else if (ch === "{") depthBrace++;
      else if (ch === "}") depthBrace--;
      else if (ch === "[") depthBracket++;
      else if (ch === "]") depthBracket--;
      else if (ch === "," && depthParen === 1 && depthBrace === 0 && depthBracket === 0 && secondArgStart === -1) {
        secondArgStart = i + 1;
      }
    }

    if (secondArgStart !== -1 && endIndex !== -1) {
      results.push(code.slice(secondArgStart, endIndex).trim());
    } else {
      results.push(null);
    }
  }
  return results;
}

describe("host handler generative guard & tenant run-cap coverage (SEC-05 / SR-138)", () => {
  const handlerFiles = readdirSync(HANDLERS_DIR)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .sort();

  it("enforces SEC-05 spend/RPM guard in every gateway-gated handler (or its verified delegate)", () => {
    const missing: string[] = [];

    for (const file of handlerFiles) {
      const code = stripComments(readFileSync(path.join(HANDLERS_DIR, file), "utf8"));
      if (!/\brequireGatewayAllowed(?:For)?\s*\(/.test(code)) {
        continue;
      }
      const delegate = DELEGATING_GATEWAY_HANDLERS[file];
      if (delegate) {
        const delegateCode = stripComments(readFileSync(path.join(HOST_SRC_DIR, delegate), "utf8"));
        if (!/\b(?:enforceGenerativeRouteGuard|admitInternalGenerativeCall)\s*\(/.test(delegateCode)) {
          missing.push(`${file} -> delegate ${delegate} missing SEC-05 spend/RPM guard`);
        }
        continue;
      }
      if (!/\benforceGenerativeRouteGuard\s*\(/.test(code)) {
        missing.push(`${file}: calls requireGatewayAllowed* without enforceGenerativeRouteGuard`);
      }
      if (/\bstreamJob\s*\(/.test(code) && !/\bwithGenerativeGuardScope\s*\(/.test(code)) {
        missing.push(`${file}: streams a gated job without withGenerativeGuardScope`);
      }
    }

    expect(missing).toEqual([]);
  });

  it("passes tenant into every generative streamJob() call for SR-138 concurrent run caps", () => {
    const missing: string[] = [];

    for (const file of handlerFiles) {
      if (MACHINE_SCOPED_STREAM_HANDLERS.has(file)) {
        continue;
      }
      const code = stripComments(readFileSync(path.join(HANDLERS_DIR, file), "utf8"));
      const optionsArgs = extractStreamJobSecondArgs(code);
      optionsArgs.forEach((optionsArg, index) => {
        if (!optionsArg || !/\btenant\b/.test(optionsArg)) {
          missing.push(`${file}: streamJob call #${index + 1} missing tenant in options (${optionsArg ?? "no options"})`);
        }
      });
    }

    expect(missing).toEqual([]);
  });
});
