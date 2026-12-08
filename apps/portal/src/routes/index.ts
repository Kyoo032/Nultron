/**
 * The route table, registered onto the server `src/server.ts` builds.
 *
 * `createPortalServer(...).register(route)` is the seam (`apps/portal/AGENTS.md`), so the portal's
 * whole surface is a list of route objects rather than a rewrite of that file. One call in
 * `src/main.ts` turns a health-check-only process into the login service.
 */
import type { PortalRuntime } from "../flows/context";
import type { PortalRoute, PortalServer } from "../server";
import { activateRoutes } from "./activate";
import { assetRoutes } from "./assets";
import { authActivityRoutes } from "./auth-activity";
import { authorizeRoutes } from "./authorize";
import { logoutRoutes } from "./logout";
import { mfaRoutes } from "./mfa";
import { oidcRoutes, type OidcSeams } from "./oidc";
import { passwordChangeRoutes } from "./password-change";
import { signInModeRoutes } from "./signin-mode";
import { stepUpRoutes } from "./step-up";
import { tokenRoutes } from "./tokens";

export interface PortalRouteOptions {
  /** Test seams for `routes/oidc.ts` (a stub IdP's `fetch`, a minted-token verifier). */
  readonly oidcSeams?: OidcSeams;
}

export function portalRoutes(runtime: PortalRuntime, options: PortalRouteOptions = {}): readonly PortalRoute[] {
  return Object.freeze([
    ...authorizeRoutes(runtime),
    ...activateRoutes(runtime),
    ...logoutRoutes(runtime),
    ...tokenRoutes(runtime),
    // Empty unless PORTAL_SIGNIN_MODE=password: the default mode's route table is unchanged.
    ...signInModeRoutes(runtime),
    ...authActivityRoutes(runtime),
    ...stepUpRoutes(runtime),
    ...mfaRoutes(runtime),
    // Empty unless PORTAL_SIGNIN_MODE=password: the voluntary in-app password change.
    ...passwordChangeRoutes(runtime),
    // Empty unless a `PORTAL_OIDC_*` provider is configured (F8b): four literal paths per
    // provider (start + callback for google and/or microsoft).
    ...oidcRoutes(runtime, options.oidcSeams),
    // The brand mark the page shell references. Static, unauthenticated, and the only non-text
    // response the portal sends.
    ...assetRoutes(runtime.config.signInMode),
  ]);
}

export function registerPortalRoutes(
  server: PortalServer,
  runtime: PortalRuntime,
  options: PortalRouteOptions = {},
): void {
  for (const route of portalRoutes(runtime, options)) {
    server.register(route);
  }
}

export { requestContext, type RequestContext } from "./support";
