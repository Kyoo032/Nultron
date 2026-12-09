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
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardFoot,
  CardHead,
  EmptyState,
  Field,
  IconTile,
  Input,
  PageHeader,
  Select,
  Skeleton,
} from "@/components/ui";
import { ModeIcon } from "@/components/mode-icons";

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

const TH =
  "sticky top-0 z-[1] border-b border-[var(--line)] bg-[var(--surface)] px-4 py-2.5 text-left text-label font-bold whitespace-nowrap text-[var(--ink-3)]";
const TD = "border-b border-[var(--line)] px-4 py-3 align-middle text-control text-[var(--ink-2)] group-last:border-b-0";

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

function sourceStatusTone(status: string): "ok" | "warn" | "danger" | "neutral" {
  if (status === "active") {
    return "ok";
  }
  if (status === "error" || status === "failed") {
    return "danger";
  }
  if (status === "disabled") {
    return "neutral";
  }
  return "warn";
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
    <Field key={key} label={t(labelKey)}>
      <Input
        type={opts.type ?? "text"}
        value={form[key]}
        placeholder={opts.placeholder}
        aria-required={opts.required ? "true" : undefined}
        onChange={set(key)}
      />
    </Field>
  );

  const activeCount = state.status === "ready" ? state.sources.filter((s) => s.status === "active").length : 0;

  return (
    <main
      className="mx-auto flex w-full max-w-page flex-col gap-6 px-6 py-8 text-[var(--ink)]"
      data-testid="data-sources-page"
      data-mode="data"
    >
      <PageHeader
        title={t("settings.dataSources.title")}
        description={t("settings.dataSources.hint")}
        actions={
          state.status === "ready" ? (
            <Badge tone={activeCount > 0 ? "ok" : "neutral"} dot={activeCount > 0} className="tabular-nums">
              {activeCount} / {state.sources.length}
            </Badge>
          ) : null
        }
      />

      {notice ? (
        <div
          className="rounded-card border border-[var(--ok)]/30 bg-[var(--ok-soft)] px-4 py-3 text-control text-[var(--ok)]"
          role="status"
          data-testid="data-sources-notice"
        >
          {notice}
        </div>
      ) : null}
      {error ? (
        <div
          className="rounded-card border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-4 py-3 text-control text-[var(--danger)]"
          role="alert"
          data-testid="data-sources-error"
        >
          {error}
        </div>
      ) : null}

      <Card as="section" className="overflow-hidden">
        {state.status === "loading" ? (
          <CardBody className="space-y-3">
            <Skeleton height={44} />
            <p className="text-control text-[var(--ink-3)]">{t("settings.dataSources.loading")}</p>
          </CardBody>
        ) : state.status === "failed" ? (
          <CardBody>
            <p className="text-control text-[var(--danger)]" role="alert">
              {state.message}
            </p>
          </CardBody>
        ) : state.sources.length === 0 ? (
          <EmptyState title={t("settings.dataSources.empty")} description={t("settings.dataSources.hint")} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-separate border-spacing-0 text-control">
              <thead>
                <tr>
                  <th className={TH}>{t("settings.dataSources.name")}</th>
                  <th className={TH}>{t("settings.dataSources.kind")}</th>
                  <th className={TH}>{t("settings.activity.columns.outcome")}</th>
                  <th className={TH} />
                </tr>
              </thead>
              <tbody>
                {state.sources.map((source) => (
                  <tr
                    key={source.id}
                    className="group transition-colors hover:bg-[color-mix(in_srgb,var(--wash)_60%,transparent)]"
                  >
                    <td className={`${TD} text-[var(--ink)]`}>
                      <div className="flex items-center gap-3">
                        <IconTile size="sm">
                          <ModeIcon name="data" size={14} />
                        </IconTile>
                        <div className="min-w-0">
                          <span className="block truncate font-semibold text-[var(--ink)]">{source.name}</span>
                          {source.secretLast4 || source.lastSyncResult ? (
                            <span className="block truncate font-mono text-label text-[var(--ink-3)]">
                              {[source.secretLast4 ? `····${source.secretLast4}` : null, source.lastSyncResult]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </td>
                    <td className={TD}>
                      <Badge size="sm">{source.kind}</Badge>
                    </td>
                    <td className={TD}>
                      <Badge tone={sourceStatusTone(source.status)} size="sm" dot>
                        {source.status}
                      </Badge>
                    </td>
                    <td className={`${TD} text-right`}>
                      <div className="flex flex-wrap justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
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
                        </Button>
                        {source.kind === "s3" && source.status === "active" ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy !== null}
                            onClick={() =>
                              void run(
                                source.id,
                                () => syncDataSource(source.id),
                                (r) =>
                                  t("settings.dataSources.synced", {
                                    ok: String(r.filesOk),
                                    failed: String(r.filesFailed),
                                  }),
                              )
                            }
                          >
                            {t("settings.dataSources.sync")}
                          </Button>
                        ) : null}
                        {source.status === "active" ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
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
                          </Button>
                        ) : null}
                        {source.hasCredentials ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            tone="danger"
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
                          </Button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card as="section">
        <CardHead level={2} title={t("settings.dataSources.add")} sub={t("settings.dataSources.hint")} />
        <form onSubmit={onCreate} noValidate>
          <CardBody>
            <div className="grid gap-4 md:grid-cols-2">
              <Field label={t("settings.dataSources.kind")}>
                <Select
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
                </Select>
              </Field>
              {field("name", "settings.dataSources.name", { required: true })}
              {form.kind === "s3" ? (
                <>
                  {field("endpoint", "settings.dataSources.endpoint", {
                    placeholder: "https://s3.example.com",
                    required: true,
                  })}
                  {field("region", "settings.dataSources.region", { placeholder: "us-east-1", required: true })}
                  {field("bucket", "settings.dataSources.bucket", { required: true })}
                  {field("prefix", "settings.dataSources.prefix")}
                  {field("s3AccessKeyId", "settings.dataSources.accessKeyId", { required: true })}
                  {field("s3SecretAccessKey", "settings.dataSources.secretAccessKey", {
                    type: "password",
                    required: true,
                  })}
                </>
              ) : null}
              {form.kind === "postgres" || form.kind === "mysql" ? (
                <>
                  {field("host", "settings.dataSources.host", { required: true })}
                  {field("port", "settings.dataSources.port", { required: true })}
                  {field("database", "settings.dataSources.database", { required: true })}
                  {field("user", "settings.dataSources.user", { required: true })}
                  {field("secret", "settings.dataSources.password", { type: "password", required: true })}
                  {field("tableAllowlist", "settings.dataSources.tableAllowlist", {
                    placeholder: "orders, customers",
                  })}
                </>
              ) : null}
            </div>
          </CardBody>
          <CardFoot>
            <Button type="submit" variant="primary" busy={busy === "create"} disabled={busy !== null}>
              {t("settings.dataSources.save")}
            </Button>
          </CardFoot>
        </form>
      </Card>
    </main>
  );
}
