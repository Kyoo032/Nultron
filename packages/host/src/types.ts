/**
 * A cookie a handler asks the adapter to set. Attributes default to the strictest form the
 * workspace cookie has always had (`SameSite=Strict; HttpOnly`, session-scoped, no `Secure`); a
 * handler overrides only what it needs, e.g. the portal session cookie (`Lax`, `Secure` on the
 * hosted server, `Max-Age` for its lifetime).
 */
export type HostCookie = {
  name: string;
  value: string;
  path?: string;
  sameSite?: "Strict" | "Lax" | "None";
  httpOnly?: boolean;
  secure?: boolean;
  /** Seconds; `0` clears the cookie. Omitted = session cookie. */
  maxAge?: number;
};

export type HostFile = {
  field: string;
  filename: string;
  mime: string;
  bytes: Uint8Array;
};

/**
 * Who a verified browser session belongs to, as the router's session gate resolved it
 * (packages/host/src/router.ts, docs/internal/web-security-spec.md row T1).
 *
 * The ids only — never the record, never a portal token. Present on a hosted request that passed
 * the gate; absent on the desktop (IPC) and webdev, which have no session at all.
 */
export type HostSession = {
  readonly id: string;
  readonly tenantId: string;
  readonly orgId: string;
  readonly userId: string;
  /** Operator-assigned API gateway base URL for this user, or `null` / omitted for default. */
  readonly gatewayEndpoint?: string | null;
  /** In-memory bearer key the portal issued for `gatewayEndpoint` (DFIND-155); never persisted raw. */
  readonly gatewayEndpointKey?: string | null;
  /** Non-secret fingerprint of the portal-issued key for `gatewayEndpoint`, or null for none. */
  readonly gatewayPortalKeyFingerprint?: string | null;
};

export type HostRequest = {
  method: string;
  path: string;
  query: Record<string, string>;
  params: Record<string, string>;
  headers: Record<string, string | undefined>;
  body?: unknown;
  /**
   * The exact bytes of the body, set only for the WhatsApp webhook. Its signature is an HMAC of
   * these bytes, so they must reach the handler untouched and unparsed (`body` is left unset on that
   * route: nothing is parsed until the signature has passed).
   */
  rawBody?: Uint8Array;
  files?: HostFile[];
  /** Cookie or host-process selected workspace. */
  workspaceId?: string | null;
  /**
   * The signed-in caller, in server mode only. Phase 3 (spec row T2) is what makes `getTenant()`
   * read it; until then no handler scopes anything by it and the hosted server is single-tenant.
   */
  session?: HostSession;
  /**
   * When PreviewGate is active (non-server preview desks), timestamp (ms) of the last successful
   * `POST /login/reauth` on the caller's preview session, or `null` if not yet re-authenticated.
   * Left `undefined` when PreviewGate is not mounted.
   */
  previewReauthAt?: number | null;
  /** Packaged IPC / client disconnect. Closes a wedged run stream. */
  abortSignal?: AbortSignal;
};

export type HostJsonResult = {
  type: "json";
  status: number;
  body: unknown;
  cookies?: HostCookie[];
  /** Extra response headers, e.g. `Retry-After` on a 429. */
  headers?: Record<string, string>;
};

export type HostStreamResult = {
  type: "stream";
  status: number;
  events: AsyncIterable<string>;
};

export type HostBytesResult = {
  type: "bytes";
  status: number;
  bytes: Uint8Array;
  contentType: string;
  filename?: string;
  /** Extra response headers, e.g. Accept-Ranges / Content-Range for media seeking. */
  headers?: Record<string, string>;
};

export type HostResult = HostJsonResult | HostStreamResult | HostBytesResult;

export type HostHandler = (request: HostRequest) => Promise<HostResult>;
