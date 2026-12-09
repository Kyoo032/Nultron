"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { t } from "@/lib/i18n";
import {
  createDataSource,
  deleteDataSourceCredentials,
  disableDataSource,
  listDataSources,
  syncDataSource,
  testDataSource,
  type CreateDataSourceInput,
  type DataSource,
} from "@/lib/data-sources-client";

type Kind = "s3" | "postgres" | "mysql";

type LoadState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "ready"; readonly sources: readonly DataSource[] };

const EMPTY_FORM = {
  name: "",
  kind: "s3" as Kind,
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

export type DataSourceForm = typeof EMPTY_FORM;

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/** Friendly client-side validation before posting so empty/invalid forms never hit raw schema errors. */
export function validateDataSourceForm(form: DataSourceForm): string | null {
  const missing: string[] = [];
  if (!form.name.trim()) {
    missing.push(t("settings.dataSources.name"));
  }
  if (form.kind === "s3") {
    if (!form.endpoint.trim()) {
      missing.push(t("settings.dataSources.endpoint"));
    }
    if (!form.region.trim()) {
      missing.push(t("settings.dataSources.region"));
    }
    if (!form.bucket.trim()) {
      missing.push(t("settings.dataSources.bucket"));
    }
    if (!form.s3AccessKeyId.trim()) {
      missing.push(t("settings.dataSources.accessKeyId"));
    }
    if (form.s3SecretAccessKey.length === 0) {
      missing.push(t("settings.dataSources.secretAccessKey"));
    }
    if (missing.length > 0) {
      return t("settings.dataSources.missingFields", { fields: missing.join(", ") });
    }
    if (!isValidHttpUrl(form.endpoint.trim())) {
      return t("settings.dataSources.invalidEndpoint");
    }
    return null;
  }
  if (!form.host.trim()) {
    missing.push(t("settings.dataSources.host"));
  }
  if (!form.port.trim()) {
    missing.push(t("settings.dataSources.port"));
  }
  if (!form.database.trim()) {
    missing.push(t("settings.dataSources.database"));
  }
  if (!form.user.trim()) {
    missing.push(t("settings.dataSources.user"));
  }
  if (form.secret.length === 0) {
    missing.push(t("settings.dataSources.password"));
  }
  if (missing.length > 0) {
    return t("settings.dataSources.missingFields", { fields: missing.join(", ") });
  }
  const port = Number(form.port.trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return t("settings.dataSources.invalidPort");
  }
  return null;
}

/** Never dump raw serialized JSON arrays/objects (such as Zod issue lists) into the UI banner. */
export function formatDataSourceError(err: unknown, fallbackKey = "settings.dataSources.actionFailed"): string {
  const raw = err instanceof Error ? err.message.trim() : typeof err === "string" ? err.trim() : "";
  if (!raw) {
    return t(fallbackKey);
  }
  if (raw.startsWith("[") || raw.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) || (parsed && typeof parsed === "object")) {
        return t("settings.dataSources.validationFailed");
      }
    } catch {
      // Not valid JSON; fall through to display plain message.
    }
  }
  return raw;
}

function inputFor(kind: Kind, f: typeof EMPTY_FORM): CreateDataSourceInput {
  const base = { name: f.name.trim(), kind };
  if (kind === "s3") {
    const prefix = f.prefix.trim();
    return {
      ...base,
      endpoint: f.endpoint.trim(),
      region: f.region.trim(),
      bucket: f.bucket.trim(),
      ...(prefix ? { prefix } : {}),
      s3AccessKeyId: f.s3AccessKeyId.trim(),
      s3SecretAccessKey: f.s3SecretAccessKey,
    };
  }
  return {
    ...base,
    host: f.host.trim(),
    port: Number(f.port.trim()),
    database: f.database.trim(),
    user: f.user.trim(),
    secret: f.secret,
    tableAllowlist: f.tableAllowlist
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

export function DataSourcesPage() {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [form, setForm] = useState(EMPTY_FORM);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setState({ status: "ready", sources: await listDataSources() });
    } catch (e) {
      setState({ status: "failed", message: formatDataSourceError(e, "settings.dataSources.loadFailed") });
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const set = (key: keyof typeof EMPTY_FORM) => (event: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [key]: event.target.value }));

  async function run<T>(id: string, action: () => Promise<T>, done: (r: T) => string): Promise<void> {
    setBusy(id);
    setError(null);
    setNotice(null);
    try {
      setNotice(done(await action()));
      await reload();
    } catch (e) {
      setError(formatDataSourceError(e));
    } finally {
      setBusy(null);
    }
  }

  async function onCreate(event: FormEvent) {
    event.preventDefault();
    const validationError = validateDataSourceForm(form);
    if (validationError) {
      setNotice(null);
      setError(validationError);
      return;
    }
    await run(
      "create",
      () => createDataSource(inputFor(form.kind, form)),
      () => {
        setForm(EMPTY_FORM);
        return t("settings.dataSources.created");
      },
    );
  }

  const field = (
    key: keyof typeof EMPTY_FORM,
    labelKey: string,
    opts: { type?: string; placeholder?: string; required?: boolean } = {},
  ) => (
    <label className="flex flex-col gap-1 text-xs text-[var(--text-3)]" key={key}>
      {t(labelKey)}
      <input
        className="rounded border border-[var(--line)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
        type={opts.type ?? "text"}
        value={form[key]}
        placeholder={opts.placeholder}
        aria-required={opts.required ? "true" : undefined}
        onChange={set(key)}
      />
    </label>
  );

  return (
    <div
      className="mx-auto flex w-full max-w-[var(--content-wide)] flex-col gap-6 px-6 py-6"
      data-testid="data-sources-page"
    >
      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold text-[var(--text)]">{t("settings.dataSources.title")}</h2>
        <p className="text-xs text-[var(--text-3)]">{t("settings.dataSources.hint")}</p>
        {state.status === "loading" && (
          <p className="text-xs text-[var(--text-3)]">{t("settings.dataSources.loading")}</p>
        )}
        {state.status === "failed" && <p className="text-xs text-[var(--danger)]">{state.message}</p>}
        {state.status === "ready" && state.sources.length === 0 && (
          <p className="text-xs text-[var(--text-3)]">{t("settings.dataSources.empty")}</p>
        )}
        {state.status === "ready" &&
          state.sources.map((source) => (
            <div
              key={source.id}
              className="flex items-center justify-between gap-3 rounded border border-[var(--line)] p-3"
            >
              <div className="flex flex-col gap-0.5">
                <span className="text-sm font-medium text-[var(--text)]">
                  {source.name} <span className="text-xs text-[var(--text-3)]">({source.kind})</span>
                </span>
                <span className="text-xs text-[var(--text-3)]">
                  {source.status}
                  {source.secretLast4 ? ` · ····${source.secretLast4}` : ""}
                  {source.lastSyncResult ? ` · ${source.lastSyncResult}` : ""}
                </span>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="rounded border border-[var(--line)] px-2 py-1 text-xs"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(
                      source.id,
                      () => testDataSource(source.id),
                      () => t("settings.dataSources.testOk"),
                    )
                  }
                >
                  {t("settings.dataSources.test")}
                </button>
                {source.kind === "s3" && source.status === "active" && (
                  <button
                    type="button"
                    className="rounded border border-[var(--line)] px-2 py-1 text-xs"
                    disabled={busy !== null}
                    onClick={() =>
                      void run(
                        source.id,
                        () => syncDataSource(source.id),
                        (r) =>
                          t("settings.dataSources.synced", { ok: String(r.filesOk), failed: String(r.filesFailed) }),
                      )
                    }
                  >
                    {t("settings.dataSources.sync")}
                  </button>
                )}
                {source.status === "active" && (
                  <button
                    type="button"
                    className="rounded border border-[var(--line)] px-2 py-1 text-xs"
                    disabled={busy !== null}
                    onClick={() =>
                      void run(
                        source.id,
                        () => disableDataSource(source.id),
                        () => t("settings.dataSources.disabled"),
                      )
                    }
                  >
                    {t("settings.dataSources.disable")}
                  </button>
                )}
                {source.hasCredentials && (
                  <button
                    type="button"
                    className="rounded border border-[var(--line)] px-2 py-1 text-xs text-[var(--danger)]"
                    disabled={busy !== null}
                    onClick={() =>
                      void run(
                        source.id,
                        () => deleteDataSourceCredentials(source.id),
                        () => t("settings.dataSources.credsRemoved"),
                      )
                    }
                  >
                    {t("settings.dataSources.removeCreds")}
                  </button>
                )}
              </div>
            </div>
          ))}
        {notice && (
          <p className="text-xs text-[var(--ok)]" role="status" data-testid="data-sources-notice">
            {notice}
          </p>
        )}
        {error && (
          <p className="text-xs text-[var(--danger)]" role="alert" data-testid="data-sources-error">
            {error}
          </p>
        )}
      </section>

      <form className="flex flex-col gap-3 rounded border border-[var(--line)] p-4" onSubmit={onCreate} noValidate>
        <h3 className="text-sm font-semibold text-[var(--text)]">{t("settings.dataSources.add")}</h3>
        <label className="flex flex-col gap-1 text-xs text-[var(--text-3)]">
          {t("settings.dataSources.kind")}
          <select
            className="rounded border border-[var(--line)] bg-[var(--surface)] px-2 py-1.5 text-sm text-[var(--text)]"
            value={form.kind}
            onChange={(e) => {
              const kind = e.target.value as Kind;
              setForm((f) => ({ ...f, kind, port: kind === "mysql" ? "3306" : "5432" }));
            }}
          >
            <option value="s3">S3</option>
            <option value="postgres">PostgreSQL</option>
            <option value="mysql">MySQL</option>
            <option value="azure_blob" disabled>
              Azure Blob — {t("settings.dataSources.pendingW3")}
            </option>
          </select>
        </label>
        {field("name", "settings.dataSources.name", { required: true })}
        {form.kind === "s3" && (
          <>
            {field("endpoint", "settings.dataSources.endpoint", { placeholder: "https://s3.example.com", required: true })}
            {field("region", "settings.dataSources.region", { placeholder: "us-east-1", required: true })}
            {field("bucket", "settings.dataSources.bucket", { required: true })}
            {field("prefix", "settings.dataSources.prefix")}
            {field("s3AccessKeyId", "settings.dataSources.accessKeyId", { required: true })}
            {field("s3SecretAccessKey", "settings.dataSources.secretAccessKey", { type: "password", required: true })}
          </>
        )}
        {(form.kind === "postgres" || form.kind === "mysql") && (
          <>
            {field("host", "settings.dataSources.host", { required: true })}
            {field("port", "settings.dataSources.port", { required: true })}
            {field("database", "settings.dataSources.database", { required: true })}
            {field("user", "settings.dataSources.user", { required: true })}
            {field("secret", "settings.dataSources.password", { type: "password", required: true })}
            {field("tableAllowlist", "settings.dataSources.tableAllowlist", { placeholder: "orders, customers" })}
          </>
        )}
        <button
          type="submit"
          className="self-start rounded bg-[var(--accent)] px-3 py-1.5 text-sm text-[var(--accent-contrast)]"
          disabled={busy !== null}
        >
          {t("settings.dataSources.save")}
        </button>
      </form>
    </div>
  );
}
