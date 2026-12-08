/**
 * The page shell every screen is poured into.
 *
 * One `<style>` block and no script at all -- the CSP in `src/security/headers.ts` is
 * `script-src 'none'`, so a page that needed JavaScript would not run, which is the point. Every
 * screen here is a form and a button.
 *
 * The shell is also where the locale reaches the document: `<html lang>` and `dir` come from the
 * negotiated locale, so a screen reader and the browser's own translation prompt both get it right.
 */
import { html, raw, type SafeHtml } from "./escape";
import type { PortalLocale } from "./i18n";

/**
 * Where the shell asks for the brand mark. `src/routes/assets.ts` serves exactly this path.
 *
 * It lives here, with the markup that references it, rather than in the route: views never build a
 * route path in this codebase -- `pages.ts` takes every form `action` from its caller -- and this is
 * the one exception, because the mark is part of the shell rather than of any flow, so threading it
 * through all six screens would be ceremony around a constant.
 */
export const LOGO_PATH = "/assets/logo.png";

/**
 * Where the shell asks for the DM Sans latin face. The portal owns its copy in `assets/`, like the
 * logo: it is the backend team's service and reaches into no product package.
 */
export const FONT_PATH = "/assets/dm-sans.woff2";

/** The password-mode helper, served only when password sign-in is enabled. */
export const PORTAL_SCRIPT_PATH = "/assets/portal.js";

const STYLE = `
@font-face{font-family:"DM Sans";font-style:normal;font-weight:400;font-display:swap;src:url("${FONT_PATH}") format("woff2")}
:root{color-scheme:light;--surface:#ffffff;--surface-2:#f3f5fa;--line:#e4e7ef;--text:#0b1020;--text-2:#2c3244;--text-3:#5a6072;--accent:#0e58f0;--accent-edge:color-mix(in srgb,var(--accent) 72%,#000);--danger:#b42318;--nultron-blue:#1277c8;--nultron-cyan:#19bddc;--nultron-blue-text:#116eb8;--nultron-cyan-text:#107589;--shadow-float:0 10px 30px -12px color-mix(in srgb,var(--accent) 38%,transparent);--font:"DM Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--surface:#1a1d26;--surface-2:#232734;--line:#313646;--text:#f2f4fa;--text-2:#c9cedc;--text-3:#9aa1b4;--accent:#6ea4ff;--danger:#f87171;--nultron-blue-text:#5fb0f1;--nultron-cyan-text:#44e3eb;--shadow-float:0 10px 30px -12px color-mix(in srgb,var(--accent) 26%,transparent)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;color:var(--text);font:16px/1.5 var(--font);background-color:var(--surface);background-image:radial-gradient(55% 38% at 92% -4%,color-mix(in srgb,var(--nultron-cyan) 12%,transparent),transparent 72%),radial-gradient(60% 30% at 8% 104%,color-mix(in srgb,var(--nultron-blue) 8%,transparent),transparent 70%),linear-gradient(180deg,color-mix(in srgb,var(--nultron-blue) 10%,var(--surface)) 0,color-mix(in srgb,var(--nultron-cyan) 5%,var(--surface)) 46%,var(--surface) 80%)}
main{width:min(100%,420px);border:1px solid var(--line);border-radius:18px;background:var(--surface);box-shadow:var(--shadow-float);padding:28px 24px 24px}
.brand{display:flex;align-items:center;gap:10px;margin:0 0 22px;color:var(--text)}
.brand img{width:36px;height:36px;flex:0 0 36px;object-fit:contain;border-radius:10px}
.wordmark{width:fit-content;margin:0;font-size:22px;font-weight:700;letter-spacing:-.035em;line-height:1;color:var(--nultron-blue-text);background:linear-gradient(100deg,var(--nultron-blue-text) 0%,var(--nultron-blue-text) 38%,var(--nultron-cyan-text) 100%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
h1{margin:0;font-size:28px;font-weight:600;letter-spacing:-.035em;line-height:1.15}
p{margin:8px 0 0;color:var(--text-2);font-size:15px;line-height:1.6}
p.lead{color:var(--text-2)}
label{display:block;margin:0 0 5px;font-size:13px;font-weight:400;line-height:1.4;color:color-mix(in srgb,var(--text) 70%,transparent)}
form{margin-top:22px;display:grid;gap:16px}
input{width:100%;border:1px solid var(--line);background:transparent;color:var(--text);font:inherit;font-size:16px;line-height:1.4;padding:8px 10px;border-radius:10px}
input:focus{outline:none;border-color:var(--accent)}
input[aria-invalid="true"]{border-color:var(--danger)}
button{display:inline-flex;align-items:center;justify-content:center;width:100%;margin-top:4px;border:1px solid var(--accent);background:var(--accent);color:var(--surface);font:inherit;font-size:15px;font-weight:600;line-height:1;padding:12px 14px;border-radius:10px;box-shadow:0 3px 0 var(--accent-edge);cursor:pointer;transition:translate 120ms cubic-bezier(.22,.61,.36,1),box-shadow 120ms cubic-bezier(.22,.61,.36,1),filter 120ms cubic-bezier(.22,.61,.36,1)}
button:hover{filter:brightness(1.08)}
button:focus-visible,a.sso:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button:active:not(:disabled){translate:0 2px;box-shadow:0 1px 0 var(--accent-edge)}
button:disabled{background:var(--line);border-color:var(--line);color:var(--text-3);box-shadow:none;filter:none;cursor:not-allowed}
button.secondary{background:var(--surface);color:var(--accent);border-color:var(--line);box-shadow:none}
button.secondary:hover{border-color:var(--accent);filter:none;background:color-mix(in srgb,var(--accent) 6%,var(--surface))}
.bad{margin:18px 0 0;padding:10px 12px;border:1px solid color-mix(in srgb,var(--danger) 45%,var(--line));border-radius:10px;background:color-mix(in srgb,var(--danger) 12%,var(--surface));color:var(--danger);font-size:15px;line-height:1.5;font-weight:500}
.notice{margin:18px 0 0;padding:10px 12px;border:1px solid color-mix(in srgb,var(--accent) 35%,var(--line));border-radius:10px;background:color-mix(in srgb,var(--accent) 8%,var(--surface));color:var(--text);font-size:15px;line-height:1.5}
.account{margin:0 0 18px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface-2)}
.account p{margin:0 0 10px;font-size:14px;color:var(--text-2)}
.account button.secondary{width:auto;margin:0;padding:7px 10px;font-size:13px}
dl{margin:18px 0 0;display:grid;grid-template-columns:auto 1fr;gap:8px 14px;font-size:15px}
dt{color:var(--text-3)}
dd{margin:0;font-weight:600;word-break:break-word;color:var(--text)}
.code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:20px;letter-spacing:.12em}
.warn{margin:18px 0 0;padding-left:12px;border-left:3px solid var(--accent);color:var(--text-2)}
.sso-divider{display:flex;align-items:center;gap:12px;margin:20px 0 12px;color:var(--text-3);font-size:13px;line-height:1.4}
.sso-divider::before,.sso-divider::after{content:"";height:1px;flex:1;background:var(--line)}
a.sso{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;margin-top:8px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface-2);color:var(--text);font-size:15px;font-weight:600;line-height:1.3;text-decoration:none;transition:border-color 120ms cubic-bezier(.22,.61,.36,1),background-color 120ms cubic-bezier(.22,.61,.36,1)}
a.sso:hover{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 6%,var(--surface-2))}
a.sso svg{width:18px;height:18px;flex:0 0 18px}
@media (prefers-reduced-motion:reduce){button,a.sso{transition:none}}
@media (forced-colors:active){.wordmark{background:none;color:LinkText;-webkit-text-fill-color:currentColor}}
footer{margin:20px 0 0;font-size:12px;line-height:1.5;color:var(--text-3);text-align:center}
`.trim();

export interface PageOptions {
  readonly locale: PortalLocale;
  readonly title: string;
  readonly product: string;
  readonly body: SafeHtml;
  readonly footer?: string;
  /**
   * CSS added after the shared block, for the screens that need more than it has (a form with several
   * fields). Absent, the page is byte for byte what it was, which is the point: a screen that does not
   * ask for this -- every screen of the e-mailed-code sign-in -- is unchanged.
   */
  readonly extraStyle?: string;
  /** External same-origin script path. Omitted, the shell is byte for byte unchanged. */
  readonly scriptSrc?: string;
}

export function page(options: PageOptions): string {
  const script = options.scriptSrc ? `${html`<script src="${options.scriptSrc}" defer></script>`}\n` : "";
  return `<!doctype html>${html`<html lang="${options.locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${options.title} — ${options.product}</title>
<style>${raw(STYLE)}${raw(options.extraStyle ?? "")}</style>
${raw(script)}</head>
<body>
<main>
<div class="brand"><img src="${LOGO_PATH}" alt="${options.product}" width="24" height="24"><span class="wordmark">${options.product}</span></div>
${options.body}
${options.footer ? html`<footer>${options.footer}</footer>` : ""}
</main>
</body>
</html>`}`;
}
