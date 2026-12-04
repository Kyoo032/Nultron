import * as schema from "@agentforge/db";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { sendSecurityNoticeEmail } from "./notices";

const { send, sqlite } = vi.hoisted(() => ({
  send: vi.fn(),
  sqlite: { prepare: vi.fn() },
}));

vi.mock("@agentforge/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@agentforge/db")>(),
  sql: sqlite,
}));
vi.mock("./outbound", () => ({
  createMailer: () => ({ send }),
  fromDomain: () => "example.test",
}));

const db = new Database(":memory:");

beforeAll(() => {
  schema.ensureSchema(db);
  sqlite.prepare.mockImplementation(db.prepare.bind(db));
});

afterAll(() => db.close());

it("does not report SMTP delivery for a newly provisioned Portal owner's placeholder", async () => {
  const tenant = await schema.ensurePortalOwner(drizzle(db, { schema }), {
    tenantId: "portal-tenant",
    orgId: "portal-org",
    userId: "portal-owner",
    role: "owner",
  });
  expect(await sendSecurityNoticeEmail(tenant.workspaceId, "gateway_key_changed", "Gateway key changed", {}))
    .toBe("unconfigured");
  expect(send).not.toHaveBeenCalled();
});
