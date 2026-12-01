import { afterEach, describe, expect, it, vi } from "vitest";
import { installAuditWriter } from "../audit/sink";
import type { AuditEventInput } from "../audit/events";
import {
  installJudgeUsageSink,
  injectionJudgeMinChars,
  injectionJudgeModel,
  INJECTION_JUDGE_MAX_CHARS_DEFAULT,
  INJECTION_JUDGE_MIN_CHARS_DEFAULT,
  judgeUntrusted,
  setJudgeCallForTests,
} from "./injection-judge";
import { isSupersededModel } from "../models/superseded";
import type { TenantContext } from "../tenancy/types";

const tenant: TenantContext = {
  tenantId: "t1",
  organizationId: "o1",
  workspaceId: "w1",
  userId: "u1",
  role: "builder",
};

afterEach(() => {
  setJudgeCallForTests(null);
  installJudgeUsageSink(null);
});

describe("injectionJudgeModel", () => {
  it("defaults to gpt-6-luna, which is not superseded, when the env override is unset", () => {
    const prev = process.env.AGENTFORGE_INJECTION_JUDGE_MODEL;
    try {
      delete process.env.AGENTFORGE_INJECTION_JUDGE_MODEL;
      expect(injectionJudgeModel()).toBe("gpt-6-luna");
      expect(isSupersededModel(injectionJudgeModel())).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.AGENTFORGE_INJECTION_JUDGE_MODEL;
      else process.env.AGENTFORGE_INJECTION_JUDGE_MODEL = prev;
    }
  });

  it("honours the trimmed AGENTFORGE_INJECTION_JUDGE_MODEL override", () => {
    const prev = process.env.AGENTFORGE_INJECTION_JUDGE_MODEL;
    try {
      process.env.AGENTFORGE_INJECTION_JUDGE_MODEL = "  gpt-6-sol  ";
      expect(injectionJudgeModel()).toBe("gpt-6-sol");
    } finally {
      if (prev === undefined) delete process.env.AGENTFORGE_INJECTION_JUDGE_MODEL;
      else process.env.AGENTFORGE_INJECTION_JUDGE_MODEL = prev;
    }
  });
});

describe("judgeUntrusted", () => {
  it("skips payloads under the size threshold without calling the judge", async () => {
    let called = 0;
    setJudgeCallForTests(async () => {
      called += 1;
      return { malicious: true, category: "x", inputTokens: 1, outputTokens: 1 };
    });
    expect(await judgeUntrusted("short", tenant)).toBeNull();
    expect(called).toBe(0);
  });

  it("asks the judge on masked text only and meters the call", async () => {
    let body = "";
    const ledger: { model: string; inputTokens: number; outputTokens: number }[] = [];
    // A shape the masker definitely rewrites — the judge must never see it.
    const piiText = `${"data ".repeat(120)}rina.wijaya@example.com ${"more ".repeat(60)}`;
    setJudgeCallForTests(async (masked) => {
      body = masked;
      return { malicious: true, category: "exfil", inputTokens: 100, outputTokens: 5 };
    });
    installJudgeUsageSink((t, usage) => {
      expect(t.tenantId).toBe("t1");
      ledger.push(usage);
    });
    const verdict = await judgeUntrusted(piiText, tenant);
    expect(verdict).toEqual({ malicious: true, category: "exfil" });
    // S1: whatever the judge was shown, the raw PII digits are not in it.
    expect(body).not.toContain("rina.wijaya@example.com");
    // The ledger row under the judge's own mode.
    expect(ledger).toHaveLength(1);
    expect(ledger[0].inputTokens).toBe(100);
  });

  it("fails open when the judge itself fails and emits a guardrail.decision audit event", async () => {
    const events: AuditEventInput[] = [];
    installAuditWriter((event) => events.push(event));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setJudgeCallForTests(async () => {
      throw new Error("gateway down");
    });
    try {
      expect(await judgeUntrusted("x".repeat(INJECTION_JUDGE_MIN_CHARS_DEFAULT + 10), tenant)).toBeNull();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        tenantId: tenant.tenantId,
        orgId: tenant.organizationId,
        event: "guardrail.decision",
        targetKind: "injection_judge",
        outcome: "failed",
        rule: "judge_error",
      });
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      installAuditWriter(null);
    }
  });

  it("F6-H2: preserves a malicious verdict even when usageSink throws", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setJudgeCallForTests(async () => ({
      malicious: true,
      category: "exfil",
      inputTokens: 50,
      outputTokens: 5,
    }));
    installJudgeUsageSink(() => {
      throw new Error("sqlite busy");
    });
    try {
      const verdict = await judgeUntrusted("x".repeat(INJECTION_JUDGE_MIN_CHARS_DEFAULT + 50), tenant);
      expect(verdict).toEqual({ malicious: true, category: "exfil" });
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("F6-H2: redacts secrets and masks JSON-quoted PII before handing payloads to the judge", async () => {
    let sentFromJsonString = "";
    let sentFromObject = "";
    const payloadObj = {
      name: "Budi Santoso",
      nik: "3174010101900001",
      secret: "sk-ant-api03-SUPERSECRETKEY1234567890",
      bearer: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123",
      pad: "x".repeat(400),
    };
    setJudgeCallForTests(async (masked) => {
      sentFromJsonString = masked;
      return { malicious: false, category: "benign", inputTokens: 10, outputTokens: 2 };
    });
    await judgeUntrusted(JSON.stringify(payloadObj), tenant);
    for (const leaked of [
      "sk-ant-api03-SUPERSECRETKEY1234567890",
      "eyJhbGciOiJIUzI1NiJ9",
      "Budi Santoso",
      "3174010101900001",
    ]) {
      expect(sentFromJsonString).not.toContain(leaked);
    }

    setJudgeCallForTests(async (masked) => {
      sentFromObject = masked;
      return { malicious: false, category: "benign", inputTokens: 10, outputTokens: 2 };
    });
    await judgeUntrusted(payloadObj, tenant);
    for (const leaked of [
      "sk-ant-api03-SUPERSECRETKEY1234567890",
      "eyJhbGciOiJIUzI1NiJ9",
      "Budi Santoso",
      "3174010101900001",
    ]) {
      expect(sentFromObject).not.toContain(leaked);
    }
  });

  it("F6-H2: caps multi-MB judge inputs to INJECTION_JUDGE_MAX_CHARS_DEFAULT", async () => {
    let seenLen = 0;
    setJudgeCallForTests(async (masked) => {
      seenLen = masked.length;
      return { malicious: false, category: "benign", inputTokens: 1, outputTokens: 1 };
    });
    const fiveMb = "benign text ".repeat(450_000);
    await judgeUntrusted(fiveMb, tenant);
    expect(seenLen).toBeGreaterThan(0);
    expect(seenLen).toBeLessThanOrEqual(INJECTION_JUDGE_MAX_CHARS_DEFAULT);
  });

  it("honours AGENTFORGE_INJECTION_JUDGE_MIN_CHARS", async () => {
    const prev = process.env.AGENTFORGE_INJECTION_JUDGE_MIN_CHARS;
    try {
      process.env.AGENTFORGE_INJECTION_JUDGE_MIN_CHARS = "10";
      expect(injectionJudgeMinChars()).toBe(10);
      let called = 0;
      setJudgeCallForTests(async () => {
        called += 1;
        return { malicious: false, category: "benign", inputTokens: 0, outputTokens: 0 };
      });
      expect(await judgeUntrusted("twenty characters here", tenant)).toEqual({ malicious: false, category: "benign" });
      expect(called).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.AGENTFORGE_INJECTION_JUDGE_MIN_CHARS;
      else process.env.AGENTFORGE_INJECTION_JUDGE_MIN_CHARS = prev;
    }
  });
});
