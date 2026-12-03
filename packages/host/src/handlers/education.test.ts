import { afterEach, describe, expect, it } from "vitest";
import { SPEND_QUOTA_EXCEEDED_CODE, resetSpendGuardState } from "../spend-guard";
import type { HostRequest } from "../types";
import { handlePostEducationExam } from "./education";

function request(body: unknown): HostRequest {
  return {
    method: "POST",
    path: "/api/v1/education/exam",
    query: {},
    params: {},
    headers: {},
    body,
  };
}

afterEach(() => {
  delete process.env.AGENTFORGE_DAILY_SPEND_CAP_USD;
  delete process.env.AGENTFORGE_MONTHLY_SPEND_CAP_USD;
  resetSpendGuardState();
});

describe("education exam spend gate", () => {
  it("refuses before retrieval when the spend reservation cannot fit the cap", async () => {
    process.env.AGENTFORGE_DAILY_SPEND_CAP_USD = "0.01";
    process.env.AGENTFORGE_MONTHLY_SPEND_CAP_USD = "10";
    resetSpendGuardState();
    const result = await handlePostEducationExam(request({ topic: "rain" }));
    expect(result.type).toBe("json");
    expect(result.status).toBe(429);
    if (result.type === "json") {
      expect(result.body).toMatchObject({ error: { code: SPEND_QUOTA_EXCEEDED_CODE, period: "day" } });
      expect(result.headers?.["Retry-After"]).toBeDefined();
    }
  });
});
