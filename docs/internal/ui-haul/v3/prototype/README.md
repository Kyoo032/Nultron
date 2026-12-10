# Nultron app prototype, v3 — how to build a screen

Throwaway design prototype. No build step, no framework. Every screen is one HTML file that links the
shared design system and shell. Do not copy these into the app; they exist so the owner can approve a look.

```
v3/
  system.css        tokens + every shared component (class index at the top of the file, "== Name")
  shell.js          theme, rail, icon sprite, popovers, toasts, tooltips
  mascot.js         <nx-mascot> custom element
  screens/            every screen lives here
  shots/              screenshots
```

## A screen file

```html
<!DOCTYPE html>
<html lang="en" data-theme="light" data-rail="expanded">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Nultron · Dashboard</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;750;800&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="../system.css">
  <script src="../shell.js"></script>
  <script src="../mascot.js"></script>
</head>
<body data-page="dashboard">
  <div class="app">
    <main class="pane">
      <div class="topbar">
        <div class="topbar-title"><h1>Dashboard</h1></div>
        <button class="btn btn-ghost btn-icon" data-pop="details" aria-haspopup="dialog" aria-expanded="false" aria-controls="pop-details" aria-label="Chat details"><svg class="i"><use href="#i-panel"/></svg></button>
      </div>
      <div class="page">
        <div class="page-wrap">
          <header class="page-head">…</header>
          …cards, tables, lists…
        </div>
      </div>
    </main>
  </div>
  <!-- screen popovers here: <div class="pop" id="pop-details" data-id="details" role="dialog" tabindex="-1">… -->
  <script>Nx.ready(function () { /* screen behaviour */ });</script>
</body>
</html>
```

- `shell.js` is loaded in `<head>` **without** defer: it applies theme and rail state before first paint,
  then mounts the icon sprite, the rail (first child of `.app`), the phone menu button into every
  `.topbar`, the shell popovers (history, agents, account), the scrim, tooltips and toasts.
- `data-page` on `<body>` marks the active rail item: `chat dashboard agents team knowledge channels customers mcp data-sources usage activity settings`.
- Nav hrefs are relative to `screens/` (`dashboard.html`, `agents.html`, …). Build every one in the table below
  or the rail link 404s.

## URL switches (screenshots and review)

`?theme=light|dark` · `?rail=expanded|collapsed` · `?open=<popover id>` · screen-specific ones
(`?view=empty|thread|thinking`, `?open=dossier|tier|details` on chat).

## What to use for what (see system.css for details)

| Need | Use |
| --- | --- |
| Page title + description + actions | `.page-head` → `.page-head-row`, `.h1`, `.page-desc`, `.page-actions` |
| Cards | `.card` (one recipe) → `.card-pad` / `.card-head`/`.card-body`/`.card-foot`, `.card-link` |
| Stats | `.card.stat` + `.stat-label` `.stat-value` `.stat-foot` `.delta[data-dir]` `.spark` |
| Tables | `.card.table-wrap > table.table`, `td.num`, `.cell-main` |
| Lists | `.card > ul.list > li.row` (`.row-lead` `.row-main`/`.row-title`/`.row-sub` `.row-meta` `.row-actions`) |
| Status | `.badge[data-tone="neutral|accent|ok|warn|danger|info"]`, `.dot`, `[data-live]` |
| Buttons | `.btn` + `.btn-primary` / `.btn-secondary` / `.btn-ghost`; sizes `.btn-sm` `.btn-lg`; `.btn-icon` `.btn-block` |
| Forms | `.field` + `.field-label` + `.input` / `.textarea` / `.search`; errors `.field-error` + `aria-invalid` |
| Tabs | `.tabs[role=tablist]` + `[role=tab]` + `[role=tabpanel]` (shell switches panels, fires `nx:tab`) |
| Segmented | `.seg[role=group]` + `aria-pressed` buttons (fires `nx:change`) |
| Wizards | `.stepper` / `.stepper-v` + `.step[data-state=done|current|todo]` |
| Popovers, menus, sheets, modals | `.pop` + `data-id` + `data-place` (`below`, `below-start`, `above`, `rail`, `rail-end`, `side`, `center`), trigger `data-pop="id"`; parts `.pop-head` `.pop-body` `.pop-sec` `.pop-foot`, items `.mi`; controller `Nx.open/close` |
| Empty state | `.empty-state` + `<nx-mascot>` + `.h2` + one sentence + `.cluster` actions |
| Mascot | `<nx-mascot state="idle|thinking|wave|celebrate" size="140" interactive hold>`, under 64 = head only |
| Loading | `.skel` `.skel-text` `.skel-circle` |
| Chat thread | `.thread > .col > .turns > .turn` (see screens/chat.html for the full conversation kit) |
| Toasts | `Nx.toast({ text, tone, action })` |
| Tooltips | `data-tip="Label" data-tip-place="right|bottom|top"` |

## Rules

- One brand blue (`--accent`). Mint/sun/coral/sky are **status only**. No violet, lavender or pink.
- One card recipe, one hairline, three button variants. Nothing under 13px.
- Every control answers hover and press; honours `prefers-reduced-motion`.
- Real copy from the app's `locales/en/*.json` wherever the string exists. Never invent testimonials or figures
  presented as real — demo numbers are fine but must read as plausible stand-ins.
- Add an icon by adding it to `ICONS` in shell.js, never inline in a screen.
- Look at your screen in headless Chrome before handing it over:
  `python3 -m http.server 8765 --bind 127.0.0.1` in `v3/`, then
  `google-chrome --headless=new --no-sandbox --hide-scrollbars --user-data-dir=/tmp/chrome-prof --window-size=1440,900 --virtual-time-budget=4000 --screenshot=shots/x.png "http://127.0.0.1:8765/screens/x.html?theme=light"`.

## Screens and who builds them

| File | Screen |
| --- | --- |
| chat.html | Chat (reference screen; exists) |
| dashboard.html + studio.html | Dashboard home, one shared studio layout (Research/Finance/Images full; other studios same frame) |
| agents.html | Agents list + agent detail |
| team.html | Team: roster, creation wizard, team session |
| channels.html | Omnichannel: channel list + conversation inbox |
| customers.html | Customers list + detail |
| knowledge.html | Knowledge: sources, graph, memory/soul |
| mcp.html | Connectors (MCP) |
| data-sources.html | Data sources |
| usage.html | Usage + quota |
| activity.html | Activity log |
| settings.html | Settings (all tabs) |
| pricing.html, sign-in.html | Pricing, sign-in |
