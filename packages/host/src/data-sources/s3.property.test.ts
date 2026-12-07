/**
 * Deterministic seeded property and end-to-end confinement tests for S3 request path construction
 * (DFIND-224: dot-segment traversal must never escape the configured bucket or prefix before
 * SigV4 signing).
 */
import { describe, expect, it, vi } from "vitest";
import type { DataSourceRow } from "./store";

const fetchPublicHttpsMock = vi.fn();

vi.mock("@agentforge/core", async () => {
  const actual = await vi.importActual<typeof import("@agentforge/core")>("@agentforge/core");
  return {
    ...actual,
    assertAllowedDestination: vi.fn(() => ({ host: "s3.example.com", port: 443, allowPrivate: false })),
    fetchPublicHttps: (...args: unknown[]) => fetchPublicHttpsMock(...args),
  };
});

vi.mock("./store", async () => {
  const actual = await vi.importActual<typeof import("./store")>("./store");
  return {
    ...actual,
    openSourceConfig: vi.fn((row: DataSourceRow) => JSON.parse(row.config_sealed)),
    openSourceSecret: vi.fn((row: DataSourceRow) => JSON.parse(row.secret_sealed)),
  };
});

import * as s3Module from "./s3";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  const item = items[Math.floor(rng() * items.length)];
  if (item === undefined) {
    throw new Error("empty item pool");
  }
  return item;
}

function fakeRow(config: s3Module.S3Config): DataSourceRow {
  return {
    id: "ds-s3-test",
    tenant_id: "tenant-a",
    organization_id: "org-a",
    workspace_id: "ws-a",
    name: "Test S3",
    kind: "s3",
    config_sealed: JSON.stringify(config),
    secret_sealed: JSON.stringify({ s3AccessKeyId: "AKIAEXAMPLE", s3SecretAccessKey: "secret-key" }),
    secret_last4: "-key",
    status: "active",
    table_allowlist_sealed: null,
    last_sync_at: null,
    last_sync_result: null,
    created_by: null,
    created_at: 0,
    updated_at: 0,
  };
}

describe("getS3Object bucket confinement (DFIND-224)", () => {
  it("refuses dot-segment traversal keys before signing or fetching", async () => {
    fetchPublicHttpsMock.mockReset();
    fetchPublicHttpsMock.mockResolvedValue({ status: 200, body: Buffer.from("secret-from-other-bucket") });

    const row = fakeRow({
      kind: "s3",
      endpoint: "https://s3.example.com",
      region: "ap-southeast-1",
      bucket: "tenant-bucket",
    });

    const traversals = [
      "../other-bucket/secret.pdf",
      "a/../../other-bucket/secret.pdf",
      "reports/./q1.csv",
      "/../other-bucket/secret.pdf",
      "..",
      ".",
      "nested/..",
      "reports/bad\u0000.txt",
    ];

    for (const key of traversals) {
      await expect(s3Module.getS3Object(row, key)).rejects.toMatchObject({
        code: "invalid_s3_path",
        status: 400,
      });
    }
    expect(fetchPublicHttpsMock).not.toHaveBeenCalled();
  });

  it("refuses keys escaping a configured S3 prefix before fetching", async () => {
    fetchPublicHttpsMock.mockReset();
    fetchPublicHttpsMock.mockResolvedValue({ status: 200, body: Buffer.from("secret") });

    const row = fakeRow({
      kind: "s3",
      endpoint: "https://s3.example.com",
      region: "ap-southeast-1",
      bucket: "tenant-bucket",
      prefix: "finance/2026/",
    });

    await expect(s3Module.getS3Object(row, "hr/payroll.xlsx")).rejects.toMatchObject({
      code: "invalid_s3_path",
      status: 400,
    });
    await expect(s3Module.getS3Object(row, "finance/2026/../2025/secret.xlsx")).rejects.toMatchObject({
      code: "invalid_s3_path",
      status: 400,
    });
    expect(fetchPublicHttpsMock).not.toHaveBeenCalled();
  });

  it("fetches legitimate keys with dots in filenames and stays inside the bucket", async () => {
    fetchPublicHttpsMock.mockReset();
    fetchPublicHttpsMock.mockResolvedValue({ status: 200, body: Buffer.from("ok") });

    const row = fakeRow({
      kind: "s3",
      endpoint: "https://s3.example.com",
      region: "ap-southeast-1",
      bucket: "tenant-bucket",
      prefix: "finance/",
    });

    const body = await s3Module.getS3Object(row, "finance/R&D/Q1's (final) v1.2..3.pdf");
    expect(body.toString("utf8")).toBe("ok");
    expect(fetchPublicHttpsMock).toHaveBeenCalledTimes(1);
    const requestedUrl = new URL(String(fetchPublicHttpsMock.mock.calls[0]?.[0] ?? ""));
    expect(requestedUrl.origin).toBe("https://s3.example.com");
    expect(requestedUrl.pathname.startsWith("/tenant-bucket/")).toBe(true);
  });

  it("fetches leading-slash keys without trimming them and preserves the double slash after the bucket", async () => {
    fetchPublicHttpsMock.mockReset();
    fetchPublicHttpsMock.mockResolvedValue({ status: 200, body: Buffer.from("ok") });

    const row = fakeRow({
      kind: "s3",
      endpoint: "https://s3.example.com",
      region: "ap-southeast-1",
      bucket: "tenant-bucket",
    });

    const body = await s3Module.getS3Object(row, "/reports/q1.txt");
    expect(body.toString("utf8")).toBe("ok");
    expect(fetchPublicHttpsMock).toHaveBeenCalledTimes(1);
    const requestedUrl = new URL(String(fetchPublicHttpsMock.mock.calls[0]?.[0] ?? ""));
    expect(requestedUrl.origin).toBe("https://s3.example.com");
    expect(requestedUrl.pathname).toBe("/tenant-bucket//reports/q1.txt");
  });
  it("fetches keys with literal percent-escape text by escaping '%' to '%25' inside the bucket", async () => {
    fetchPublicHttpsMock.mockReset();
    fetchPublicHttpsMock.mockResolvedValue({ status: 200, body: Buffer.from("ok") });

    const row = fakeRow({
      kind: "s3",
      endpoint: "https://s3.example.com",
      region: "ap-southeast-1",
      bucket: "tenant-bucket",
    });

    const body = await s3Module.getS3Object(row, "reports/%2E%2E/q1.txt");
    expect(body.toString("utf8")).toBe("ok");
    expect(fetchPublicHttpsMock).toHaveBeenCalledTimes(1);
    const requestedUrl = new URL(String(fetchPublicHttpsMock.mock.calls[0]?.[0] ?? ""));
    expect(requestedUrl.origin).toBe("https://s3.example.com");
    expect(requestedUrl.pathname).toBe("/tenant-bucket/reports/%252E%252E/q1.txt");
  });
});

describe("buildS3RequestUrl deterministic properties (DFIND-224)", () => {
  const base = new URL("https://s3.example.com");
  const configWithBucket = (bucket: string): s3Module.S3Config => ({
    kind: "s3",
    endpoint: "https://s3.example.com",
    region: "us-east-1",
    bucket,
  });
  const safeSegments = [
    "finance",
    "R&D",
    "Q1's (draft)!",
    "v1.2..3.pdf",
    ".hidden-file",
    "file..",
    "..leading-dots",
    "100% pure",
    "%2E%2E",
    "%2e",
    "laporan-keuangan-2026.xlsx",
    "dir with spaces",
  ] as const;

  it("preserves a leading slash as part of the object key", () => {
    const config = configWithBucket("acme-bucket-01");
    expect(s3Module.bucketPath(config, "/reports/q1.txt")).toBe("/acme-bucket-01//reports/q1.txt");
    const url = s3Module.buildS3RequestUrl(base, config, "/reports/q1.txt");
    expect(url.origin).toBe(base.origin);
    expect(url.pathname).toBe("/acme-bucket-01//reports/q1.txt");
  });

  it("never lets any generated valid key escape base.origin or /<bucket>/ (200 seeds)", () => {
    const rng = mulberry32(0x5330_2241);
    const config: s3Module.S3Config = {
      kind: "s3",
      endpoint: "https://s3.example.com",
      region: "us-east-1",
      bucket: "acme-bucket-01",
    };

    for (let i = 0; i < 200; i += 1) {
      const depth = 1 + Math.floor(rng() * 5);
      const parts = Array.from({ length: depth }, () => pick(rng, safeSegments));
      const key = parts.join("/");
      const url = s3Module.buildS3RequestUrl(base, config, key);
      expect(url.origin).toBe(base.origin);
      expect(url.pathname.startsWith("/acme-bucket-01/")).toBe(true);
      expect(url.pathname).toBe(s3Module.bucketPath(config, key));
    }
  });

  it("rejects every generated key containing a '.' or '..' segment at any position (200 seeds)", () => {
    const rng = mulberry32(0x5330_2242);
    const config: s3Module.S3Config = {
      kind: "s3",
      endpoint: "https://s3.example.com",
      region: "us-east-1",
      bucket: "acme-bucket-01",
    };

    for (let i = 0; i < 200; i += 1) {
      const before = Array.from({ length: Math.floor(rng() * 3) }, () => pick(rng, safeSegments));
      const dot = pick(rng, ["..", "."] as const);
      const after = Array.from({ length: Math.floor(rng() * 3) }, () => pick(rng, safeSegments));
      const key = [...before, dot, ...after].join("/");
      expect(() => s3Module.buildS3RequestUrl(base, config, key)).toThrowError(/dot path segments/i);
    }
  });

  it("rejects invalid bucket names that could escape or forge paths", () => {
    for (const bucket of ["", ".", "..", "a/b", "a\\b", "bad\u0000bucket"]) {
      const config: s3Module.S3Config = {
        kind: "s3",
        endpoint: "https://s3.example.com",
        region: "us-east-1",
        bucket,
      };
      expect(() => s3Module.buildS3RequestUrl(base, config, "ok.txt")).toThrowError(/bucket/i);
    }
  });
});
