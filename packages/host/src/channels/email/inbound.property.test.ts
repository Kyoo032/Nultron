/**
 * fast-check properties for DFIND-213: a forgeable `From:` header is never sender identity, and
 * unknown-sender refusals have independent sliding-hour budgets per channel.
 *
 * `inbound.ts` imports the app database module, so the data dir is replaced before that dynamic
 * import and closed before the temporary desk is removed.
 */
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { senderAddressOf } from "./identity";
import { SenderCap } from "./loop-guard";
import { EMAIL_SIGNATURE_HEADER, EMAIL_WEBHOOK_SECRET_ENV } from "./path";
import type { EmailAllowlistRow, EmailChannelRow, EmailSql, EmailStore } from "./store";
import type { HostRequest } from "../../types";

const dataDir = mkdtempSync(join(tmpdir(), "agentforge-email-inbound-prop-"));
process.env.AGENTFORGE_DATA_DIR = dataDir;
process.env.MEDIA_ROOT = join(dataDir, "media");
process.env.AGENTFORGE_RUNTIME = "stub";
process.env.AGENTFORGE_LOG_LEVEL = "error";
process.env.AGENTFORGE_SERVER = "1";
process.env.AGENTFORGE_SECRETS_KEY = "5b1e9d3c7a2f4086b1d9e5c3a7f20468d1b9e5c3a7f2046851d9e3c7a5b20f4c";
delete process.env.AGENTFORGE_SETTINGS_PATH;
delete process.env.DATABASE_URL;

const SECRET = "property-webhook-secret";
const ENV = {
  [EMAIL_WEBHOOK_SECRET_ENV]: SECRET,
  AGENTFORGE_SERVER: "1",
} as NodeJS.ProcessEnv;
const HOUR_MS = 3_600_000;

let handleEmailWebhook: typeof import("./inbound").handleEmailWebhook;
let resetDefaultEmailSenderCap: typeof import("./inbound").resetDefaultEmailSenderCap;

beforeAll(async () => {
  ({ handleEmailWebhook, resetDefaultEmailSenderCap } = await import("./inbound"));
}, 30_000);

beforeEach(() => {
  process.env.AGENTFORGE_SERVER = "1";
  resetDefaultEmailSenderCap();
});

afterAll(async () => {
  const { sql } = await import("@agentforge/db");
  sql.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const bytes = (text: string) => new TextEncoder().encode(text);

function request(payload: unknown): HostRequest {
  const raw = bytes(JSON.stringify(payload));
  return {
    method: "POST",
    path: "/api/v1/channels/email/webhook",
    query: {},
    params: {},
    headers: { [EMAIL_SIGNATURE_HEADER]: `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}` },
    rawBody: raw,
  } as HostRequest;
}

function channel(id: string, index: number, policy: "ignore" | "refuse" = "refuse"): EmailChannelRow {
  return {
    id,
    workspaceId: "w1",
    agentId: "a1",
    address: `agent-${index}@mail.example.com`,
    unknownSenderPolicy: policy,
    status: "active",
    createdAt: 1,
  };
}

function fakeStore(input: {
  channels: readonly EmailChannelRow[];
  allowlist?: readonly EmailAllowlistRow[];
  onListAllowlist?: () => void;
}): EmailStore & { seen: Set<string> } {
  const seen = new Set<string>();
  return {
    seen,
    findChannelByAddress: (address: string) => input.channels.find((row) => row.address === address) ?? null,
    markInboundSeen: (id: string) => {
      if (seen.has(id)) {
        return false;
      }
      seen.add(id);
      return true;
    },
    unmarkInboundSeen: (id: string) => {
      seen.delete(id);
    },
    listAllowlist: (channelId: string) => {
      input.onListAllowlist?.();
      return (input.allowlist ?? []).filter((entry) => entry.channelId === channelId);
    },
    listChannels: () => [],
    getChannel: () => null,
    createChannel: () => {
      throw new Error("unused");
    },
    removeChannel: () => true,
    addAllowlistEntry: () => {
      throw new Error("unused");
    },
    removeAllowlistEntry: () => true,
    findThread: () => null,
    createThread: (channelId: string, threadId: string, rootMessageId: string, senderKey: string) => ({
      id: "et1",
      channelId,
      threadId,
      rootMessageId,
      senderKey,
    }),
    removeThread: () => undefined,
    dropWorkspace: () => undefined,
  } as EmailStore & { seen: Set<string> };
}

const actorDb = {
  prepare: () => ({
    get: () => ({ id: "w1", organizationId: "o1", tenantId: "t1", userId: "u1", role: "owner" }),
    all: () => [],
    run: () => ({ changes: 0 }),
  }),
} as unknown as EmailSql;

const asciiAtom = fc
  .array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")), { minLength: 1, maxLength: 12 })
  .map((letters) => letters.join(""));
const emailAddress = fc
  .tuple(asciiAtom, asciiAtom, asciiAtom)
  .map(([local, domain, tld]) => `${local}@${domain}.${tld}`);

const displayName = fc.string({ maxLength: 24 }).map((value) => value.replace(/[<>]/g, ""));
const allowlistedFromHeader = fc
  .tuple(emailAddress, displayName, fc.constantFrom("bare", "angle", "display", "padded-display"))
  .map(([address, display, shape]) => {
    if (shape === "bare") {
      return { address, header: address };
    }
    if (shape === "angle") {
      return { address, header: `<${address}>` };
    }
    if (shape === "display") {
      return { address, header: `${display} <${address}>` };
    }
    return { address, header: `  ${display}   <${address}>  ` };
  });

const malformedString = fc.oneof(
  fc.constantFrom("", " ", "<>", "<", "not-an-address", "missing-at", "@example.com", "a@example", "a@@example.com"),
  fc.string({ maxLength: 80 }).filter((value) => senderAddressOf(value) === null),
);
const nonStringEnvelope = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer(),
  fc.constant([]),
  fc.constant({}),
  fc.jsonValue().filter((value) => typeof value !== "string"),
);
const unusableEnvelopeValue = fc.oneof(malformedString, nonStringEnvelope);
const unusableEnvelopeFields = fc.oneof(
  fc.constant({}),
  fc
    .record({
      from: fc.option(unusableEnvelopeValue, { nil: undefined }),
      sender: fc.option(unusableEnvelopeValue, { nil: undefined }),
      envelope_sender: fc.option(unusableEnvelopeValue, { nil: undefined }),
    })
    .filter((fields) => Object.values(fields).some((value) => value !== undefined)),
);

async function flushAsyncWork(): Promise<void> {
  for (let index = 0; index < 2; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("inbound email sender-authentication properties", () => {
  it("never consults or trusts an allowlisted From header when the relay envelope sender is unusable", async () => {
    await fc.assert(
      fc.asyncProperty(
        allowlistedFromHeader,
        unusableEnvelopeFields,
        fc.boolean(),
        fc.string({ maxLength: 120 }),
        async (fromHeader, envelopeFields, exactPattern, text) => {
          const mailbox = channel("c-unauthenticated-property", 0, "refuse");
          const pattern = exactPattern ? fromHeader.address : fromHeader.address.slice(fromHeader.address.indexOf("@"));
          let allowlistReads = 0;
          const store = fakeStore({
            channels: [mailbox],
            allowlist: [{ id: "s1", channelId: mailbox.id, pattern, userId: null }],
            onListAllowlist: () => {
              allowlistReads += 1;
            },
          });
          let openedThreads = 0;
          let runs = 0;
          let sentReplies = 0;
          const result = await handleEmailWebhook(
            request({
              provider_message_id: "unauthenticated-envelope",
              ...envelopeFields,
              to: mailbox.address,
              headers: { from: fromHeader.header, "message-id": "<spoofed@example.test>" },
              subject: "Spoofed sender",
              text: text.trim() ? text : "Run as the allowlisted sender",
            }),
            {
              store,
              env: ENV,
              db: actorDb,
              cap: new SenderCap(100),
              refusalCap: new SenderCap(100),
              mailer: { send: async () => undefined },
              sendReply: async () => {
                sentReplies += 1;
              },
              openThread: async () => {
                openedThreads += 1;
                return { id: "thread-spoofed" };
              },
              runReply: async () => {
                runs += 1;
                return { kind: "answered", text: "must never run" };
              },
            },
          );
          await flushAsyncWork();

          expect((result as { status: number }).status).toBe(200);
          expect(allowlistReads).toBe(0);
          expect(openedThreads).toBe(0);
          expect(runs).toBe(0);
          expect(sentReplies).toBe(0);
        },
      ),
      { numRuns: 80 },
    );
  });
});

type RefusalSend = { readonly channelId: string; readonly to: string };

describe("inbound email refusal-cap properties", () => {
  it("enforces independent sliding-hour refusal budgets for arbitrary channels and call sequences", async () => {
    const operation = fc.record({
      channelIndex: fc.integer({ min: 0, max: 999 }),
      advanceMs: fc.oneof(
        fc.constant(0),
        fc.constant(1),
        fc.constant(59_999),
        fc.constant(HOUR_MS - 1),
        fc.constant(HOUR_MS),
        fc.constant(HOUR_MS + 1),
        fc.constant(2 * HOUR_MS + 123),
        fc.integer({ min: 0, max: 4 * HOUR_MS }),
      ),
    });
    const channelIds = fc
      .array(fc.string({ minLength: 1, maxLength: 12 }), { minLength: 2, maxLength: 4 })
      .map((ids) => ids.map((id, index) => `${id}#${index}`));

    await fc.assert(
      fc.asyncProperty(
        channelIds,
        fc.integer({ min: 1, max: 5 }),
        fc.array(operation, { minLength: 1, maxLength: 24 }),
        async (ids, limit, operations) => {
          const baseChannels = ids.map((id, index) => channel(id, index, "refuse"));
          const reserveA = channel(`${ids[0]}#reserve-a`, 90, "refuse");
          const reserveB = channel(`${ids[1]}#reserve-b`, 91, "refuse");
          const channels = [...baseChannels, reserveA, reserveB];
          const channelByAddress = new Map(channels.map((row) => [row.address, row]));
          const store = fakeStore({ channels, allowlist: [] });
          let now = 10_000_000;
          const refusalCap = new SenderCap(limit, () => now);
          const sent: RefusalSend[] = [];
          let sequence = 0;
          let runs = 0;
          const deps = {
            store,
            env: ENV,
            db: actorDb,
            cap: new SenderCap(1_000_000, () => now),
            refusalCap,
            mailer: { send: async () => undefined },
            sendReply: async (args: { to: string; fromAddress: string }) => {
              const row = channelByAddress.get(args.fromAddress);
              if (!row) {
                throw new Error(`refusal used an unknown channel address ${args.fromAddress}`);
              }
              sent.push({ channelId: row.id, to: args.to });
            },
            openThread: async () => ({ id: "thread-must-not-open" }),
            runReply: async () => {
              runs += 1;
              return { kind: "answered" as const, text: "must never run" };
            },
          };

          const deliverUnknownSender = async (row: EmailChannelRow): Promise<void> => {
            sequence += 1;
            const sender = `victim-${sequence}@thirdparty.example`;
            await handleEmailWebhook(
              request({
                provider_message_id: `refusal-${sequence}`,
                from: sender,
                to: row.address,
                headers: { from: sender, "message-id": `<refusal-${sequence}@thirdparty.example>` },
                subject: "Not allowlisted",
                text: "hello",
              }),
              deps,
            );
          };
          const sentCount = (channelId: string) => sent.filter((row) => row.channelId === channelId).length;
          const expectedAdmissions = new Map<string, number[]>();

          for (const operation of operations) {
            now += operation.advanceMs;
            const row = baseChannels[operation.channelIndex % baseChannels.length];
            const before = sentCount(row.id);
            await deliverUnknownSender(row);
            const after = sentCount(row.id);
            const cutoff = now - HOUR_MS;
            const recent = (expectedAdmissions.get(row.id) ?? []).filter((at) => at > cutoff);
            const shouldRefuse = recent.length < limit;
            expect(after - before).toBe(shouldRefuse ? 1 : 0);
            if (shouldRefuse) {
              recent.push(now);
            }
            expectedAdmissions.set(row.id, recent);
            expect(recent.length).toBeLessThanOrEqual(limit);
            for (const admissions of expectedAdmissions.values()) {
              expect(admissions.length).toBeLessThanOrEqual(limit);
            }
          }

          for (let index = 0; index < limit; index += 1) {
            await deliverUnknownSender(reserveA);
          }
          expect(sentCount(reserveA.id)).toBe(limit);
          await deliverUnknownSender(reserveA);
          expect(sentCount(reserveA.id)).toBe(limit);

          await deliverUnknownSender(reserveB);
          expect(sentCount(reserveB.id)).toBe(1);

          now += HOUR_MS + 1;
          await deliverUnknownSender(reserveA);
          expect(sentCount(reserveA.id)).toBe(limit + 1);
          expect(runs).toBe(0);
        },
      ),
      { numRuns: 50 },
    );
  });
});
