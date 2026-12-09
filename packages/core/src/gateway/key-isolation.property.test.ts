/**
 * Formal property checks for gateway key & assigned-endpoint isolation (SR-216 / SR-290 / SR-297).
 *
 * Proves across generated keys, endpoints, and deployment modes that:
 *   1. In server mode, an operator-assigned endpoint NEVER receives `settings.openaiApiKey` or
 *      process-env `OPENAI_API_KEY` — only the bound `assignedGatewayKey()`.
 *   2. When an assigned endpoint has no bound key in server mode, BOTH `resolveProviderKeys().openai`
 *      and `hasLiveProvider({ openaiApiKey })` refuse the org's `settings.openaiApiKey`.
 *   3. An assigned-endpoint key is NEVER borrowed for third-party direct providers (`anthropic`,
 *      `google`, `volcengine`), regardless of key prefix shape (`sk-ant-`, `AIza`, etc.).
 *   4. On standalone preview desks (`!serverMode` + `PREVIEW_BASIC_USER/PASSWORD`), a valid
 *      `PREVIEW_ASSIGNED_GATEWAY_ENDPOINT` uses `settings.openaiApiKey` against that endpoint,
 *      while a misconfigured preview endpoint fails closed (`openai: undefined`, `hasLiveProvider: false`).
 *   5. Without an assigned endpoint in server mode, `settings.openaiApiKey` resolves to the pinned
 *      gateway and process-env `OPENAI_API_KEY` is never borrowed.
 */
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  assignedGatewayEndpoint,
  hasLiveProvider,
  PINNED_GATEWAY_BASE_URL,
  registerAssignedGatewayEndpointReader,
  registerAssignedGatewayKeyReader,
  resolveProviderKeys,
} from "../index";

const HTTPS_ENDPOINT_ARB = fc
  .tuple(
    fc.stringMatching(/^[a-z][a-z0-9-]{2,14}$/),
    fc.constantFrom("example", "test", "gateway.local"),
    fc.constantFrom("/v1", "/api/v1", ""),
  )
  .map(([sub, dom, suffix]) => `https://${sub}.${dom}${suffix}`);

const KEY_ARB = fc
  .tuple(
    fc.constantFrom("sk-", "sk-ant-", "AIza", "pusat-"),
    fc.stringMatching(/^[A-Za-z0-9_-]{12,32}$/),
  )
  .map(([prefix, body]) => `${prefix}${body}`);

afterEach(() => {
  registerAssignedGatewayEndpointReader(null);
  registerAssignedGatewayKeyReader(null);
});

describe("gateway key isolation properties (core)", () => {
  it("never leaks org settings.openaiApiKey or env OPENAI_API_KEY to an assigned endpoint in server mode", () => {
    fc.assert(
      fc.property(
        HTTPS_ENDPOINT_ARB,
        KEY_ARB,
        KEY_ARB,
        fc.option(KEY_ARB, { nil: null }),
        (endpoint, orgKey, envKey, boundKey) => {
          fc.pre(orgKey !== boundKey && envKey !== boundKey);
          registerAssignedGatewayEndpointReader(() => endpoint);
          registerAssignedGatewayKeyReader(() => boundKey);
          const env = {
            AGENTFORGE_SERVER: "1",
            NODE_ENV: "production",
            OPENAI_API_KEY: envKey,
          } as NodeJS.ProcessEnv;

          const resolved = resolveProviderKeys({ openaiApiKey: orgKey }, env);
          expect(resolved.openaiBaseUrl).toBe(endpoint);
          expect(resolved.openai).toBe(boundKey ?? undefined);
          expect(resolved.openai).not.toBe(orgKey);
          expect(resolved.openai).not.toBe(envKey);

          // `hasLiveProvider` must agree with `resolveProviderKeys`: org's Toko key must not
          // make a keyless assigned-endpoint session look live.
          expect(hasLiveProvider({ openaiApiKey: orgKey }, env)).toBe(Boolean(boundKey));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("never borrows an assigned-endpoint key for direct Anthropic, Google, or Volcengine providers", () => {
    fc.assert(
      fc.property(HTTPS_ENDPOINT_ARB, KEY_ARB, (endpoint, boundKey) => {
        registerAssignedGatewayEndpointReader(() => endpoint);
        registerAssignedGatewayKeyReader(() => boundKey);
        const env = { AGENTFORGE_SERVER: "1", NODE_ENV: "production" } as NodeJS.ProcessEnv;

        const resolved = resolveProviderKeys({}, env);
        expect(resolved.openai).toBe(boundKey);
        expect(resolved.openaiBaseUrl).toBe(endpoint);
        expect(resolved.anthropic).toBeUndefined();
        expect(resolved.google).toBeUndefined();
        expect(resolved.volcengine).toBeUndefined();
      }),
      { numRuns: 150 },
    );
  });

  it("honours valid standalone preview assigned endpoints and fails closed on misconfiguration (DFIND-227)", () => {
    fc.assert(
      fc.property(HTTPS_ENDPOINT_ARB, KEY_ARB, (endpoint, deskKey) => {
        registerAssignedGatewayEndpointReader(null);
        registerAssignedGatewayKeyReader(null);

        const validPreviewEnv = {
          NODE_ENV: "production",
          PREVIEW_BASIC_USER: "pusat01",
          PREVIEW_BASIC_PASSWORD: "secret",
          PREVIEW_ASSIGNED_GATEWAY_ENDPOINT: endpoint,
        } as NodeJS.ProcessEnv;

        expect(assignedGatewayEndpoint(validPreviewEnv)).toBe(endpoint);
        const validResolved = resolveProviderKeys({ openaiApiKey: deskKey }, validPreviewEnv);
        expect(validResolved.openaiBaseUrl).toBe(endpoint);
        expect(validResolved.openai).toBe(deskKey);
        expect(hasLiveProvider({ openaiApiKey: deskKey }, validPreviewEnv)).toBe(true);

        const badPreviewEnv = {
          NODE_ENV: "production",
          PREVIEW_BASIC_USER: "pusat01",
          PREVIEW_BASIC_PASSWORD: "secret",
          PREVIEW_ASSIGNED_GATEWAY_ENDPOINT: "http://insecure.example/v1",
        } as NodeJS.ProcessEnv;

        expect(assignedGatewayEndpoint(badPreviewEnv)).toBeNull();
        const badResolved = resolveProviderKeys({ openaiApiKey: deskKey }, badPreviewEnv);
        expect(badResolved.openai).toBeUndefined();
        expect(hasLiveProvider({ openaiApiKey: deskKey }, badPreviewEnv)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it("keeps default unassigned server-mode desks on the pinned gateway with settings.openaiApiKey only", () => {
    fc.assert(
      fc.property(fc.option(KEY_ARB, { nil: undefined }), KEY_ARB, (orgKey, envKey) => {
        fc.pre(orgKey !== envKey);
        registerAssignedGatewayEndpointReader(null);
        registerAssignedGatewayKeyReader(null);
        const env = {
          AGENTFORGE_SERVER: "1",
          NODE_ENV: "production",
          OPENAI_API_KEY: envKey,
        } as NodeJS.ProcessEnv;

        const resolved = resolveProviderKeys({ ...(orgKey ? { openaiApiKey: orgKey } : {}) }, env);
        expect(resolved.openaiBaseUrl).toBe(PINNED_GATEWAY_BASE_URL);
        expect(resolved.openai).toBe(orgKey);
        expect(hasLiveProvider({ ...(orgKey ? { openaiApiKey: orgKey } : {}) }, env)).toBe(Boolean(orgKey));
      }),
      { numRuns: 150 },
    );
  });
});
