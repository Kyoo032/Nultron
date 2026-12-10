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
 * Where the shell asks for the Plus Jakarta Sans latin face (the v3 "Brand line" typeface, SIL OFL 1.1 --
 * `assets/plus-jakarta-sans-OFL.txt`). The portal owns its copy in `assets/`, like the logo: it is the
 * backend team's service and reaches into no product package. One variable file covers 400-800.
 */
export const FONT_PATH = "/assets/plus-jakarta-sans.woff2";

/**
 * The v3 "Brand line" tokens (`docs/internal/ui-haul/v3/design-system.md`): warm paper, one brand
 * blue for action and focus, ink text at measured contrast, and status hues only for status. No
 * violet, lavender or pink anywhere, and no second hue in the backdrop -- one soft blue glow from the
 * top. Type never drops under 13px, and inputs stay at 16px so iOS never zooms into a field.
 *
 * The rhythm is compact on purpose: every screen fits one 1280x800 viewport with no scrolling, the
 * two-factor setup included (it widens to `main.wide` and splits into two columns instead of growing
 * tall).
 */
/** The password-mode helper, served only when password sign-in is enabled. */
export const PORTAL_SCRIPT_PATH = "/assets/portal.js";

const STYLE = `
@font-face{font-family:"Plus Jakarta Sans";font-style:normal;font-weight:400 800;font-display:swap;src:url("${FONT_PATH}") format("woff2")}
:root{color-scheme:light;--bg:#f4f6fa;--surface:#eaf0f7;--card:#ffffff;--wash:#e2e9f3;--line:#d0dae8;--line-strong:#aebcd0;--ink:#0a0f1c;--ink-2:#202a3d;--ink-3:#414e66;--accent:#1559ff;--accent-hover:#0f47e0;--accent-ink:#0a3bc4;--accent-soft:#e6eeff;--on-accent:#ffffff;--danger:#b8321a;--danger-soft:#ffeae6;--ok:#0a7353;--ok-soft:#def4ee;--warn:#8a5300;--warn-soft:#fff4e0;--glow:rgba(21,89,255,.10);--e1:0 1px 2px rgba(12,18,34,.05),0 1px 1px rgba(12,18,34,.03);--e2:0 1px 2px rgba(12,18,34,.05),0 10px 28px -10px rgba(10,59,196,.20);--r-xs:6px;--r-sm:10px;--r-md:14px;--r-lg:20px;--ctl:40px;--ctl-lg:44px;--ease:cubic-bezier(.2,.7,.2,1);--font:"Plus Jakarta Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#090e1a;--surface:#0f172a;--card:#162138;--wash:#1c2841;--line:#2e3e60;--line-strong:#445882;--ink:#f8faff;--ink-2:#dae2f1;--ink-3:#a8b5ce;--accent:#2f64ff;--accent-hover:#3468ff;--accent-ink:#92bbff;--accent-soft:#172952;--on-accent:#ffffff;--danger:#ff8a72;--danger-soft:#3a1f1a;--ok:#3fd3a3;--ok-soft:#0f3329;--warn:#ffc24d;--warn-soft:#3a2c10;--glow:rgba(47,100,255,.16);--e1:0 1px 2px rgba(0,0,0,.35);--e2:0 1px 2px rgba(0,0,0,.35),0 12px 30px -10px rgba(0,0,0,.6)}}
@media (max-width:639px){:root{--ctl:44px}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:16px;color:var(--ink);font:16px/1.5 var(--font);font-weight:450;background:radial-gradient(900px 420px at 50% -10%,var(--glow),transparent 70%),var(--bg)}
@media (prefers-color-scheme:dark){body{-webkit-font-smoothing:antialiased}}
main{width:min(100%,420px);border:1px solid var(--line);border-radius:var(--r-lg);background:var(--card);box-shadow:var(--e2);padding:24px 28px}
main.wide{width:min(100%,760px)}
@media (max-width:479px){main{padding:20px}}
.brand{display:flex;align-items:center;gap:10px;margin:0 0 18px;color:var(--ink)}
.brand img{width:32px;height:32px;flex:0 0 32px;object-fit:contain;border-radius:var(--r-sm)}
.wordmark{margin:0;font-size:20px;font-weight:800;letter-spacing:-.025em;line-height:1;color:var(--ink)}
h1{margin:0;font-size:24px;font-weight:750;letter-spacing:-.022em;line-height:32px;color:var(--ink)}
p{margin:6px 0 0;color:var(--ink-2);font-size:14px;font-weight:500;line-height:22px}
p.lead{font-size:16px;font-weight:500;line-height:24px;color:var(--ink-2)}
form{margin-top:16px;display:grid;gap:12px}
.field{display:grid;gap:6px;min-width:0}
label{display:block;margin:0;font-size:14px;font-weight:650;line-height:20px;color:var(--ink)}
input{width:100%;height:var(--ctl);border:1px solid var(--line-strong);background:var(--card);color:var(--ink);font:inherit;font-size:16px;line-height:1.4;padding:0 12px;border-radius:var(--r-sm);transition:border-color 120ms var(--ease),box-shadow 200ms var(--ease)}
input::placeholder{color:var(--ink-3);opacity:1;font-weight:450}
input:hover{border-color:color-mix(in srgb,var(--ink-3) 55%,var(--line-strong))}
input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 4px color-mix(in srgb,var(--accent) 16%,transparent)}
input[aria-invalid="true"]{border-color:var(--danger)}
button{display:inline-flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:var(--ctl-lg);margin:0;border:1px solid transparent;background:linear-gradient(180deg,var(--accent),color-mix(in srgb,var(--accent) 88%,#000));color:var(--on-accent);font:inherit;font-size:16px;font-weight:650;line-height:20px;text-align:center;padding:8px 16px;border-radius:var(--r-sm);box-shadow:inset 0 1px 0 rgba(255,255,255,.18),0 1px 2px rgba(10,59,196,.25);cursor:pointer;transition:background 120ms var(--ease),border-color 120ms var(--ease),box-shadow 200ms var(--ease),transform 200ms var(--ease)}
button:hover{background:var(--accent-hover)}
button:active:not(:disabled){transform:scale(.98)}
button:focus-visible,a.sso:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button:disabled{background:var(--wash);color:var(--ink-3);box-shadow:none;cursor:not-allowed}
button.secondary{min-height:var(--ctl);background:var(--card);color:var(--ink);border-color:var(--line-strong);box-shadow:var(--e1);font-size:14px}
button.secondary:hover{border-color:color-mix(in srgb,var(--accent) 45%,var(--line-strong));background:color-mix(in srgb,var(--accent-soft) 55%,var(--card))}
form+form{margin-top:10px}
.actions-row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:10px}
.actions-row form{margin:0}
.actions-row button{padding:8px}
.warn+.actions-row{margin-top:16px}
@media (max-width:479px){.actions-row{grid-template-columns:minmax(0,1fr)}}
.bad{margin:12px 0 0;padding:10px 12px;border:1px solid color-mix(in srgb,var(--danger) 35%,var(--line));border-radius:var(--r-sm);background:var(--danger-soft);color:var(--danger);font-size:14px;line-height:20px;font-weight:600}
.notice{margin:12px 0 0;padding:10px 12px;border:1px solid color-mix(in srgb,var(--accent) 30%,var(--line));border-radius:var(--r-sm);background:var(--accent-soft);color:var(--ink);font-size:14px;line-height:20px}
.account{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;margin:0 0 16px;padding:8px 8px 8px 12px;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--wash)}
.account p{margin:0;min-width:0;font-size:14px;line-height:20px;color:var(--ink-2);overflow-wrap:anywhere}
.account form{margin:0}
.account button.secondary{width:auto;min-height:32px;padding:4px 12px;font-size:13px}
dl{margin:12px 0 0;display:grid;grid-template-columns:auto minmax(0,1fr);gap:6px 14px;padding:12px 14px;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--wash);font-size:14px;line-height:22px}
dt{color:var(--ink-3);font-weight:500}
dd{margin:0;font-weight:650;word-break:break-word;color:var(--ink)}
.code{font-family:var(--mono);font-size:18px;letter-spacing:.12em}
.warn{margin:12px 0 0;padding:8px 12px;border-left:3px solid var(--warn);border-radius:0 var(--r-xs) var(--r-xs) 0;background:var(--warn-soft);color:var(--ink);font-size:14px;line-height:20px}
.sso-divider{display:flex;align-items:center;gap:12px;margin:16px 0 4px;color:var(--ink-3);font-size:13px;font-weight:500;line-height:20px}
.sso-divider::before,.sso-divider::after{content:"";height:1px;flex:1;background:var(--line)}
a.sso{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:var(--ctl);margin-top:8px;padding:8px 12px;border:1px solid var(--line-strong);border-radius:var(--r-sm);background:var(--card);color:var(--ink);font-size:14px;font-weight:650;line-height:20px;text-decoration:none;box-shadow:var(--e1);transition:border-color 120ms var(--ease),background-color 120ms var(--ease)}
a.sso:hover{border-color:color-mix(in srgb,var(--accent) 45%,var(--line-strong));background:color-mix(in srgb,var(--accent-soft) 55%,var(--card))}
a.sso svg{width:18px;height:18px;flex:0 0 18px}
@media (prefers-reduced-motion:reduce){input,button,a.sso{transition:none}button:active:not(:disabled){transform:none}}
@media (forced-colors:active){button,a.sso,input{border-color:ButtonText}}
footer{margin:16px 0 0;font-size:13px;font-weight:500;line-height:20px;color:var(--ink-3);text-align:center}
`.trim();

/** The last rule of the shared sheet. `extraStyle` is appended straight after it, so tests can pin the seam. */
export const SHARED_STYLE_LAST_RULE = "footer{margin:16px 0 0;font-size:13px;font-weight:500;line-height:20px;color:var(--ink-3);text-align:center}";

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
  /**
   * Widens the card to `main.wide` (760px) for the screens that carry a two-column body -- the
   * authenticator setup and the recovery codes -- so they grow sideways on a desktop instead of
   * scrolling. Absent, `<main>` has no class and every other screen is unchanged.
   */
  readonly wide?: boolean;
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
<main${options.wide ? html` class="wide"` : ""}>
<div class="brand"><img src="${LOGO_PATH}" alt="${options.product}" width="24" height="24"><span class="wordmark">${options.product}</span></div>
${options.body}
${options.footer ? html`<footer>${options.footer}</footer>` : ""}
</main>
</body>
</html>`}`;
}
