"use client";

import { useState } from "react";
import { Badge, Button, Card, CardBody, CardHead, Field, Input } from "@/components/ui";
import { t } from "@/lib/i18n";
import { useSession } from "@/lib/session";

const ROLES = ["owner", "admin", "member", "auditor"] as const;

/**
 * Settings → Users & Roles.
 *
 * What each of the four seats may do, and the one new control this page adds: inviting an
 * auditor. There is no invite API — invites are an operator CLI action (`apps/portal`), so the
 * form's job is to produce the exact command an operator pastes into their shell. Rendering the
 * command instead of hiding a broken button keeps the seat honest: the owner sees the right
 * command and hands it to whoever runs the portal.
 */
/**
 * One POSIX single-quoted word: the command is pasted into an operator's shell, so every value a
 * person types here is quoted before it becomes syntax. `'` inside a value ends and restarts the
 * quoted word around an escaped quote.
 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function UsersRolesPage() {
  const session = useSession();
  const ownRole = session.identity?.role;
  const passwordMode = session.signInMode === "password";
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [tenant, setTenant] = useState("");
  const [ttlDays, setTtlDays] = useState("7");
  const [copied, setCopied] = useState(false);

  const trimmedEmail = email.trim().toLowerCase();
  const trimmedUsername = username.trim();
  // Password deployments have no invites (the `invite` CLI refuses there): the operator creates the
  // account directly with `account create`, which needs a username besides the address.
  const ready = passwordMode ? trimmedEmail.length > 0 && trimmedUsername.length > 0 : trimmedEmail.length > 0;
  const command = !ready
    ? null
    : passwordMode
      ? [
          "docker compose exec -T portal sh /app/webapp-deploy/portal-entry.sh node dist/scripts/account.mjs create",
          `--username ${shellQuote(trimmedUsername)}`,
          `--email ${shellQuote(trimmedEmail)}`,
          "--role auditor",
          tenant.trim() ? `--tenant ${shellQuote(tenant.trim().toLowerCase())}` : null,
        ]
          .filter(Boolean)
          .join(" ")
      : [
          "docker compose exec -T portal sh /app/webapp-deploy/portal-entry.sh node dist/scripts/invite.mjs",
          `--email ${shellQuote(trimmedEmail)}`,
          "--role auditor",
          tenant.trim() ? `--tenant ${shellQuote(tenant.trim().toLowerCase())}` : null,
          `--ttl-days ${shellQuote(ttlDays.trim() || "7")}`,
        ]
          .filter(Boolean)
          .join(" ");

  async function copyCommand() {
    if (!command) {
      return;
    }
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-[var(--read-max)] flex-col gap-5 px-6 py-7" data-testid="users-roles-page">
      <Card as="section">
        <CardHead
          level={2}
          title={t("settings.usersRoles.rolesTitle")}
          sub={t("settings.usersRoles.rolesBlurb")}
        />
        <CardBody>
          <ul className="divide-y divide-[var(--line)]">
            {ROLES.map((role) => (
              <li
                key={role}
                className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0"
                data-testid={`role-row-${role}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-control font-semibold text-[var(--ink)]">
                    {t(`settings.usersRoles.role.${role}.name`)}
                  </span>
                  {ownRole === role ? (
                    <Badge tone="accent" size="sm">
                      {t("settings.usersRoles.you")}
                    </Badge>
                  ) : null}
                </div>
                <span className="text-label text-[var(--ink-2)]">{t(`settings.usersRoles.role.${role}.blurb`)}</span>
              </li>
            ))}
          </ul>
        </CardBody>
      </Card>

      <Card as="section">
        <CardHead
          level={2}
          title={t("settings.usersRoles.inviteTitle")}
          sub={t(passwordMode ? "settings.usersRoles.inviteBlurbPassword" : "settings.usersRoles.inviteBlurb")}
        />
        <CardBody className="space-y-4">
          <div className="grid gap-3.5 sm:grid-cols-2">
            {passwordMode ? (
              <Field label={t("settings.usersRoles.usernameLabel")}>
                <Input
                  type="text"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder={t("settings.usersRoles.usernamePlaceholder")}
                  data-testid="invite-auditor-username"
                />
              </Field>
            ) : null}
            <Field label={t("settings.usersRoles.emailLabel")}>
              <Input
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder={t("settings.usersRoles.emailPlaceholder")}
                data-testid="invite-auditor-email"
              />
            </Field>
            <Field label={t("settings.usersRoles.tenantLabel")}>
              <Input
                type="text"
                value={tenant}
                onChange={(event) => setTenant(event.target.value)}
                placeholder="nultron"
                data-testid="invite-auditor-tenant"
              />
            </Field>
            {passwordMode ? null : (
              <Field label={t("settings.usersRoles.ttlLabel")}>
                <Input
                  type="number"
                  min={1}
                  max={30}
                  value={ttlDays}
                  onChange={(event) => setTtlDays(event.target.value)}
                  data-testid="invite-auditor-ttl"
                />
              </Field>
            )}
          </div>

          {command ? (
            <div className="rounded-control border border-[var(--line)] bg-[var(--surface)] p-4">
              <p className="mb-2 text-label font-semibold text-[var(--ink-3)]">{t("settings.usersRoles.commandHint")}</p>
              <code
                className="block break-all rounded-chip border border-[var(--line)] bg-[var(--card)] p-3 font-mono text-label text-[var(--ink)]"
                data-testid="invite-auditor-command"
              >
                {command}
              </code>
              <div className="mt-3">
                <Button type="button" variant="primary" size="sm" onClick={copyCommand} data-testid="invite-auditor-copy">
                  {copied ? t("settings.usersRoles.copied") : t("settings.usersRoles.copy")}
                </Button>
              </div>
            </div>
          ) : null}
        </CardBody>
      </Card>
    </div>
  );
}
