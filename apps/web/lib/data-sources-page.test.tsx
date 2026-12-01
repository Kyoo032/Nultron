import { afterEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DataSourcesPage,
  formatDataSourceError,
  validateDataSourceForm,
  type DataSourceForm,
} from "@/components/data-sources-page";
import { applyLocale, resetLocaleForTests } from "./i18n";

const EMPTY: DataSourceForm = {
  name: "",
  kind: "s3",
  endpoint: "",
  region: "",
  bucket: "",
  prefix: "",
  s3AccessKeyId: "",
  s3SecretAccessKey: "",
  host: "",
  port: "5432",
  database: "",
  user: "",
  secret: "",
  tableAllowlist: "",
};

describe("DataSourcesPage validation and error formatting", () => {
  afterEach(() => {
    resetLocaleForTests();
  });

  it("validates required S3 fields and endpoint URL in English and Indonesian", () => {
    applyLocale("en");
    const missingEn = validateDataSourceForm(EMPTY);
    expect(missingEn).toContain("Name");
    expect(missingEn).toContain("Endpoint");
    expect(missingEn).toContain("Bucket");

    const badUrl = validateDataSourceForm({
      ...EMPTY,
      name: "Docs bucket",
      endpoint: "not-a-url",
      region: "us-east-1",
      bucket: "acme-docs",
      s3AccessKeyId: "AKIA123",
      s3SecretAccessKey: "secret",
    });
    expect(badUrl).toContain("http://");

    const validS3 = validateDataSourceForm({
      ...EMPTY,
      name: "Docs bucket",
      endpoint: "https://s3.example.com",
      region: "us-east-1",
      bucket: "acme-docs",
      s3AccessKeyId: "AKIA123",
      s3SecretAccessKey: "secret",
    });
    expect(validS3).toBeNull();

    applyLocale("id");
    const missingId = validateDataSourceForm(EMPTY);
    expect(missingId).toContain("Nama");
    expect(missingId).toContain("kolom wajib");
  });

  it("validates required SQL fields and port range", () => {
    applyLocale("en");
    const missingSql = validateDataSourceForm({ ...EMPTY, kind: "postgres" });
    expect(missingSql).toContain("Host");
    expect(missingSql).toContain("Database");
    expect(missingSql).toContain("Password");

    const badPort = validateDataSourceForm({
      ...EMPTY,
      kind: "postgres",
      name: "Analytics",
      host: "db.example.com",
      port: "70000",
      database: "warehouse",
      user: "readonly",
      secret: "pw",
    });
    expect(badPort).toContain("65535");

    const validSql = validateDataSourceForm({
      ...EMPTY,
      kind: "mysql",
      name: "Orders",
      host: "db.example.com",
      port: "3306",
      database: "orders",
      user: "readonly",
      secret: "pw",
    });
    expect(validSql).toBeNull();
  });

  it("never dumps raw JSON arrays (e.g. Zod issues) into the error banner", () => {
    applyLocale("en");
    const zodDump = JSON.stringify([
      { origin: "string", code: "too_small", minimum: 1, path: ["name"], message: "Too small" },
    ]);
    const formattedEn = formatDataSourceError(new Error(zodDump));
    expect(formattedEn).not.toContain("too_small");
    expect(formattedEn).not.toContain("[");
    expect(formattedEn).toContain("Check the required fields");

    applyLocale("id");
    const formattedId = formatDataSourceError(new Error(zodDump));
    expect(formattedId).not.toContain("too_small");
    expect(formattedId).toContain("Periksa kolom yang wajib diisi");

    // Plain human-readable server messages pass through intact.
    expect(formatDataSourceError(new Error("Destination host is not on allowlist."))).toBe(
      "Destination host is not on allowlist.",
    );
  });

  it("renders the data sources form without raw i18n keys", () => {
    applyLocale("en");
    const markup = renderToStaticMarkup(<DataSourcesPage />);
    expect(markup).toContain('data-testid="data-sources-page"');
    expect(markup).toContain("noValidate");
    expect(markup).not.toContain("settings.dataSources.");
  });
});
