/**
 * The brand mark, and nothing else.
 *
 * The page shell (`views/layout.ts`) shows the product's mark beside its name. The mark is the
 * Nultron logo tile (the painted head in a blue rounded square) and the NAME everywhere is Nultron,
 * so this file is the mark and
 * `locales/<locale>/portal.json` is the name. `assets/logo.png` is a
 * byte-for-byte copy of what the product ships at `apps/web/public/brand/logo.png` -- a copy and
 * not a reach across the workspace, because
 * `apps/portal/AGENTS.md` is explicit that the portal is the backend team's service and imports
 * nothing from this repo. Replacing the mark means replacing both files.
 *
 * **One exact path, one file, read once at module load.** There is no directory to list, no path
 * segment taken from the request and no `join` of anything a caller sent, so the traversal class of
 * bug has nothing to traverse. The route table in `src/server.ts` matches `route.path === path`
 * exactly, which is what makes that true rather than merely likely.
 *
 * `Cache-Control: public, max-age=31536000, immutable` -- the opposite of every other response
 * here, and deliberately so. The server's blanket `no-store` exists because portal pages carry
 * one-time codes; a logo carries nothing, and re-fetching 110 KB on every screen of a sign-in over
 * a phone connection is a cost paid for no reason. A changed mark ships as a changed file, and the
 * portal is redeployed, which is when a year-long cache is a problem worth solving with a
 * fingerprint. Today it is one file on a service the operator restarts by hand.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SignInMode } from "../config";
import { PORTAL_ROOT } from "../paths";
import type { PortalRoute } from "../server";
import { FONT_PATH, LOGO_PATH, PORTAL_SCRIPT_PATH } from "../views/layout";

export { FONT_PATH, LOGO_PATH, PORTAL_SCRIPT_PATH };

const ASSETS_DIR = join(PORTAL_ROOT, "assets");

/**
 * Read once, at module load, and held. It is 110 KB and it never changes while the process runs, so
 * a read per request would be filesystem work to produce the same bytes. A missing file is a broken
 * build and throws here, at boot, rather than 500ing the first sign-in page somebody opens.
 */
const LOGO_BYTES: Buffer = readFileSync(join(ASSETS_DIR, "logo.png"));
const FONT_BYTES: Buffer = readFileSync(join(ASSETS_DIR, "plus-jakarta-sans-latin.woff2"));
const PORTAL_SCRIPT_BYTES: Buffer = readFileSync(join(ASSETS_DIR, "portal.js"));

const ONE_YEAR_SECONDS = 31_536_000;

export function logoBytes(): Buffer {
  return LOGO_BYTES;
}

export function fontBytes(): Buffer {
  return FONT_BYTES;
}

export function portalScriptBytes(): Buffer {
  return PORTAL_SCRIPT_BYTES;
}

export function assetRoutes(signInMode: SignInMode = "code"): readonly PortalRoute[] {
  return Object.freeze([
    {
      method: "GET" as const,
      path: LOGO_PATH,
      handle() {
        return {
          status: 200,
          headers: {
            "content-type": "image/png",
            // Overrides the server's `no-store`; see the header of this file.
            "cache-control": `public, max-age=${ONE_YEAR_SECONDS}, immutable`,
            "x-content-type-options": "nosniff",
          },
          bytes: LOGO_BYTES,
        };
      },
    },
    ...(signInMode === "password" ? [{
      method: "GET" as const,
      path: PORTAL_SCRIPT_PATH,
      handle() {
        return {
          status: 200,
          headers: {
            "content-type": "application/javascript; charset=utf-8",
            "cache-control": `public, max-age=${ONE_YEAR_SECONDS}, immutable`,
            "x-content-type-options": "nosniff",
          },
          bytes: PORTAL_SCRIPT_BYTES,
        };
      },
    }] : []),
    {
      method: "GET" as const,
      path: FONT_PATH,
      handle() {
        return {
          status: 200,
          headers: {
            "content-type": "font/woff2",
            "cache-control": `public, max-age=${ONE_YEAR_SECONDS}, immutable`,
            "x-content-type-options": "nosniff",
          },
          bytes: FONT_BYTES,
        };
      },
    },
  ]);
}
