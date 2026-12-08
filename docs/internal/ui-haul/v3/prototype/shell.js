/*
  Nultron app shell, v3. Include in <head> (no defer) after system.css:
    <script src="../shell.js"></script><script src="../mascot.js"></script>
  It sets theme and rail state on <html> before first paint, then on DOMContentLoaded renders:
    the icon sprite (<svg class="i"><use href="#i-NAME"/></svg>; names in ICONS below),
    the rail into <div class="app"> (first child), a phone menu button into every .topbar,
    the shell popovers (sessions, agents, account), the scrim, the tooltip and the toast stack.
  A screen declares its nav item with <body data-page="chat|dashboard|agents|team|knowledge|channels|customers|mcp|data-sources|usage|activity|settings">.

  URL switches (all screens): ?theme=light|dark · ?rail=expanded|collapsed · ?open=<popover id>
    (?rail and ?theme apply without being remembered; the rail toggle and the theme menu remember in localStorage.)

  Script API (window.Nx), safe to call from a screen's inline script:
    Nx.ready(fn)               run after the shell has rendered (before ?open= is applied)
    Nx.open(id[, trigger]) · Nx.close()      the one popover controller
    Nx.toast({ text, tone, action: { label, run }, timeout })
    Nx.setTheme("light|dark|system") · Nx.setRail("expanded|collapsed")
    Nx.markSession(id, { current, live })    highlight a session row; live shows the running dot
    Nx.icon("name", "i-sm")    an icon's SVG markup, for strings built in script
    Nx.params                  URLSearchParams of the page
  Events: "nx:open" / "nx:close" on a panel · "nx:select" on a role=listbox panel ({ value, label })
          "nx:change" on a .seg ({ value }) · "nx:tab" on a .tabs ({ tab, panel }) · "nx:rail" on document ({ state })

  RAIL GROUPING (why): the rail lists what people open daily; set-up pages sit lower; account pages go behind the avatar.
    Work          Chat, Dashboard (studios), Agents (+ the 7 virtual agents, folded), Knowledge: the daily loop.
    Recent        two sessions from today, two from earlier; "All" opens the session search (Ctrl/Cmd K).
    Organisation  Team, Customers, Channels: the people and inboxes the agents work with.
    Connect       Connectors (MCP), Data sources: set up once, visited when something breaks.
    Account menu  Usage, Activity, Settings, plan + quota, theme, language, sign out. Usage is summarised by the
                  quota ring on the avatar, so the page itself is rarely needed; Settings also keeps a one-click
                  gear beside the account block in the expanded rail.
    The agents list folds by default (a stack of seven tiles previews it) so the whole rail fits 1440x900 without
    scrolling; it opens by default on the Agents page and remembers the reader's choice.
*/
(function () {
  "use strict";
  var html = document.documentElement;
  var params = new URLSearchParams(location.search);
  var store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} }
  };
  var phoneMq = matchMedia("(max-width: 768px)");
  var wideMq = matchMedia("(min-width: 1280px)");
  var darkMq = matchMedia("(prefers-color-scheme: dark)");

  /* ---------- Data: the nav registry and the demo workspace ---------- */
  var NAV = [
    { id: "work", label: "Work", items: [
      { id: "chat", label: "Chat", icon: "chat", href: "chat.html" },
      { id: "dashboard", label: "Dashboard", icon: "dashboard", href: "dashboard.html" },
      { id: "agents", label: "Agents", icon: "bot", href: "agents.html", agents: true },
      { id: "knowledge", label: "Knowledge", icon: "knowledge", href: "knowledge.html" },
      { id: "sessions", label: "Sessions", icon: "clock", pop: "history", collapsedOnly: true }
    ] },
    { id: "recent", label: "Recent", sessions: true },
    { id: "org", label: "Organisation", items: [
      { id: "team", label: "Team", icon: "team", href: "team.html" },
      { id: "customers", label: "Customers", icon: "customers", href: "customers.html", meta: "3", metaLabel: "3 waiting for a reply" },
      { id: "channels", label: "Channels", icon: "channels", href: "channels.html" }
    ] },
    { id: "connect", label: "Connect", items: [
      { id: "mcp", label: "Connectors", icon: "plug", href: "mcp.html" },
      { id: "data-sources", label: "Data sources", icon: "database", href: "data-sources.html" }
    ] }
  ];
  var ACCOUNT_LINKS = [
    { id: "usage", label: "Usage", icon: "usage", href: "usage.html" },
    { id: "activity", label: "Activity log", icon: "activity", href: "activity.html" },
    { id: "settings", label: "Settings", icon: "settings", href: "settings.html" }
  ];
  var AGENTS = [
    { id: "documents", name: "Document Writer", icon: "doc", blurb: "Writes a document from your brief, checked against the sources you give it." },
    { id: "research", name: "Research Analyst", icon: "research", blurb: "Researches a question on the web and writes a dossier where every finding cites a source." },
    { id: "finance", name: "Finance Analyst", icon: "finance", blurb: "Briefs, ratios, budgets and cash flow. The figures are computed, never guessed." },
    { id: "data", name: "Data Analyst", icon: "table", blurb: "Reads a table you add and answers questions about it with real queries." },
    { id: "market", name: "Market Researcher", icon: "market", blurb: "A market briefing from live prices and news, with every number computed by the app." },
    { id: "legal", name: "Legal Counsel", icon: "scale", blurb: "Reviews contracts for a matter: memo, redlines and a check on every citation." },
    { id: "meeting", name: "Meeting Secretary", icon: "mic", blurb: "Turns a recording or a transcript into minutes, decisions and actions." }
  ];
  var SESSIONS = [
    { id: "outlet", title: "Second outlet: South Jakarta", when: "10:42", day: "Today" },
    { id: "supplier", title: "December supplier price check", when: "08:15", day: "Today" },
    { id: "barista", title: "Barista onboarding checklist", when: "Dec 7", day: "Earlier" },
    { id: "holiday", title: "Holiday menu pricing", when: "Dec 5", day: "Earlier" },
    { id: "roastery", title: "Roastery invoice reconciliation", when: "Dec 2", day: "Earlier" },
    { id: "landlord", title: "Kemang landlord meeting notes", when: "Nov 28", day: "Earlier" }
  ];
  var ACCOUNT = { name: "Rina Aulia", initials: "RA", org: "Kopi Senja", role: "Owner", plan: "Pro", quota: 34, resets: "Jan 1" };

  /* ---------- Icons (24px grid, 1.75 stroke). Add new ones here, never inline in a screen. ---------- */
  var ICONS = {
    chat: '<path d="M20 12.5a7.5 7.5 0 0 1-11 6.6L4 20l1-4.4A7.5 7.5 0 1 1 20 12.5z"/>',
    dashboard: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
    bot: '<rect x="4.5" y="8" width="15" height="11.5" rx="4"/><path d="M12 4.5V8M9.5 13.2v.6M14.5 13.2v.6M2.5 13v2M21.5 13v2"/><circle cx="12" cy="3.6" r="1"/>',
    knowledge: '<path d="M5 5.5A2.5 2.5 0 0 1 7.5 3H19v15H7.5A2.5 2.5 0 0 0 5 20.5z"/><path d="M5 20.5A2.5 2.5 0 0 0 7.5 23H19v-5"/>',
    team: '<circle cx="9" cy="8.5" r="3.5"/><path d="M3 20a6 6 0 0 1 12 0"/><path d="M16 5.2a3.5 3.5 0 0 1 0 6.6M18 14.5a6 6 0 0 1 3 5.5"/>',
    customers: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="9" cy="11" r="2.2"/><path d="M5.8 16a3.4 3.4 0 0 1 6.4 0M14.5 10h4M14.5 13.5h3"/>',
    channels: '<circle cx="12" cy="12" r="2"/><path d="M8.5 15.5a5 5 0 0 1 0-7M15.5 8.5a5 5 0 0 1 0 7M5.6 18.4a9 9 0 0 1 0-12.8M18.4 5.6a9 9 0 0 1 0 12.8"/>',
    plug: '<path d="M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0zM12 16v5"/>',
    database: '<ellipse cx="12" cy="6" rx="7" ry="2.8"/><path d="M5 6v6c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8V6M5 12v6c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8v-6"/>',
    usage: '<path d="M4.5 17a8.5 8.5 0 1 1 15 0"/><path d="m12 14 4-5"/><circle cx="12" cy="14.5" r="1.2"/>',
    activity: '<path d="M3 12h4l2.5-6 5 12 2.5-6H21"/>',
    settings: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    panel: '<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M9.5 4.5v15"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h10"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
    chev: '<path d="m6 9 6 6 6-6"/>',
    "chev-right": '<path d="m9 6 6 6-6 6"/>',
    updown: '<path d="m8 9 4-4 4 4M8 15l4 4 4-4"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    send: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    stop: '<rect x="7" y="7" width="10" height="10" rx="2.5" fill="currentColor" stroke="none"/>',
    clip: '<path d="m20 11.5-7.8 7.8a5 5 0 0 1-7.1-7.1l8.2-8.2a3.4 3.4 0 0 1 4.8 4.8l-8.2 8.2a1.7 1.7 0 0 1-2.4-2.4l7.5-7.5"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
    doc: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
    research: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2M8.5 11h5M11 8.5v5"/>',
    finance: '<path d="M4 19h16M6 16v-4M10 16V8M14 16v-6M18 16V5"/>',
    table: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 10h16M4 15h16M10 4v16"/>',
    market: '<path d="m4 16 5-5 4 3 7-7"/><path d="M15 7h5v5"/>',
    scale: '<path d="M12 4v16M6 8l-2.5 6h5zM18 8l-2.5 6h5zM6 8h12M8 20h8"/>',
    globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 3.5 5.4 3.5 8.5s-1 5.9-3.5 8.5c-2.5-2.6-3.5-5.4-3.5-8.5s1-5.9 3.5-8.5z"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
    delegate: '<circle cx="7" cy="7" r="3"/><circle cx="17" cy="17" r="3"/><path d="M10 7h4a3 3 0 0 1 3 3v4"/>',
    plan: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="m4 6 1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2"/>',
    sum: '<path d="M5 6h14M5 10h14M5 14h9M5 18h6"/>',
    pen: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
    out: '<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 16l-4-4 4-4M6 12h10"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
    retry: '<path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/>',
    replay: '<path d="M4 12a8 8 0 1 0 2.3-5.7M4 4v5h5"/><path d="M10.5 9.5v5l4-2.5z"/>',
    more: '<circle cx="5.5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18.5" cy="12" r="1.3"/>',
    sparkle: '<path d="M12 3.5 13.8 10.2 20.5 12 13.8 13.8 12 20.5 10.2 13.8 3.5 12 10.2 10.2z"/>',
    zap: '<path d="M13 3 5 13h6l-1 8 8-10h-6z"/>',
    external: '<path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>',
    info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>',
    alert: '<path d="M12 4 2.8 19.5h18.4z"/><path d="M12 10v4M12 17h.01"/>',
    "check-circle": '<circle cx="12" cy="12" r="8.5"/><path d="m8 12.5 2.8 2.8L16 10"/>',
    filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
    download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
    upload: '<path d="M12 20V9M7 14l5-5 5 5M5 4h14"/>',
    share: '<path d="M12 15V4M8 8l4-4 4 4M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5"/>',
    user: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
    calendar: '<rect x="4" y="5" width="16" height="15" rx="2.5"/><path d="M4 10h16M9 3v4M15 3v4"/>',
    bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0"/>',
    pin: '<path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M16 7l3 3"/>',
    shield: '<path d="M12 3 5 6v5c0 4.5 3 8 7 10 4-2 7-5.5 7-10V6z"/>',
    lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>',
    folder: '<path d="M3.5 7a2 2 0 0 1 2-2H10l2 2.5h6.5a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
    image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="m20.5 16-5-5-9 8.5"/>',
    mail: '<rect x="3.5" y="5.5" width="17" height="13" rx="2.5"/><path d="m4 7 8 6 8-6"/>',
    eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
    moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>'
  };

  /* ---------- Before first paint: theme and rail ---------- */
  function themeFor(choice) { return choice === "dark" || (choice === "system" && darkMq.matches) ? "dark" : choice === "system" ? "light" : choice; }
  var themeChoice = params.get("theme") || store.get("nx-theme") || "system";
  html.dataset.theme = themeFor(themeChoice) || "light";
  var railParam = params.get("rail");
  var railPref = railParam === "expanded" || railParam === "collapsed" ? railParam : store.get("nx-rail");
  function railAuto() { return railPref || (wideMq.matches ? "expanded" : "collapsed"); }
  html.dataset.rail = phoneMq.matches ? "expanded" : railAuto();

  /* ---------- Small helpers ---------- */
  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function icon(name, cls) { return '<svg class="i' + (cls ? " " + cls : "") + '" aria-hidden="true"><use href="#i-' + name + '"/></svg>'; }
  function visible(el) { return !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden"; }
  var FOCUSABLE = "a[href], button:not([disabled]), input:not([type=hidden]), select, textarea, [tabindex]:not([tabindex='-1'])";
  var mac = /Mac|iPhone|iPad/.test(navigator.platform);
  var MOD = mac ? "⌘" : "Ctrl";
  var RING = 2 * Math.PI * 8;

  var readyQ = [], booted = false;
  var Nx = window.Nx = {
    params: params,
    icon: icon,
    nav: NAV, agents: AGENTS, sessions: SESSIONS, account: ACCOUNT,
    ready: function (fn) { if (booted) fn(); else readyQ.push(fn); }
  };

  /* ---------- Rendering ---------- */
  function sprite() {
    var s = '<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>';
    Object.keys(ICONS).forEach(function (k) { s += '<symbol id="i-' + k + '" viewBox="0 0 24 24">' + ICONS[k] + "</symbol>"; });
    s += '<linearGradient id="nx-spark-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1559ff" stop-opacity="0.22"/><stop offset="1" stop-color="#1559ff" stop-opacity="0"/></linearGradient>';
    return s + "</defs></svg>";
  }

  function quotaRing(cls) {
    var len = (RING * ACCOUNT.quota / 100).toFixed(1);
    return '<span class="quota-ring ' + (cls || "") + '"><svg class="ring-svg" viewBox="0 0 20 20" aria-hidden="true"><circle class="track" cx="10" cy="10" r="8" stroke-width="1.6"/><circle class="arc" cx="10" cy="10" r="8" stroke-width="1.6" stroke-dasharray="' + len + " " + RING.toFixed(1) + '"/></svg><span class="avatar avatar-ink">' + ACCOUNT.initials + "</span></span>";
  }

  function navItem(it, page) {
    var cur = it.id === page ? ' aria-current="page"' : "";
    var tip = ' data-tip="' + esc(it.label) + '" data-tip-place="right" data-tip-when="collapsed"';
    var meta = it.meta ? '<span class="ri-meta" aria-label="' + esc(it.metaLabel || it.meta) + '">' + esc(it.meta) + "</span>" : "";
    if (it.pop) {
      return '<button class="ri c-only" type="button" data-pop="' + it.pop + '" aria-haspopup="dialog" aria-expanded="false"' + tip + ">" + icon(it.icon) + '<span class="lbl">' + esc(it.label) + "</span></button>";
    }
    var a = '<a class="ri" href="' + it.href + '" data-nav="' + it.id + '"' + cur + tip + ">" + icon(it.icon) + '<span class="lbl">' + esc(it.label) + "</span>" + meta;
    if (!it.agents) return a + "</a>";
    var peek = '<span class="ri-peek" aria-hidden="true">' + AGENTS.slice(0, 4).map(function (g) { return '<span class="icon-tile">' + icon(g.icon) + "</span>"; }).join("") + "</span>";
    var open = store.get("nx-rail-agents");
    open = open ? open === "open" : page === "agents";
    var list = AGENTS.map(function (g) {
      return '<a class="ri ri-agent" href="chat.html?agent=' + g.id + '"><span class="icon-tile">' + icon(g.icon) + '</span><span class="lbl">' + esc(g.name) + "</span></a>";
    }).join("");
    return '<div class="ri-wrap"' + (open ? " data-open" : "") + ">" + a + peek + '<span class="ri-meta">' + AGENTS.length + "</span></a>" +
      '<button class="ri-disclose" type="button" aria-expanded="' + open + '" aria-controls="rail-agents" aria-label="Show the ' + AGENTS.length + ' virtual agents">' + icon("chev", "i-sm") + "</button></div>" +
      '<div class="rail-agents" id="rail-agents"><div>' + list + "</div></div>";
  }

  function sessionsGroup() {
    var out = '<div class="rail-group rail-recent" role="group" aria-label="Recent sessions"><div class="rail-label"><span>Recent</span><button class="link" type="button" data-pop="history" aria-haspopup="dialog" aria-expanded="false" style="border:0;cursor:pointer">All ' + SESSIONS.length + "</button></div>";
    ["Today", "Earlier"].forEach(function (day) {
      out += '<p class="rail-sub">' + day + "</p>";
      SESSIONS.filter(function (s) { return s.day === day; }).slice(0, 2).forEach(function (s) {
        out += '<a class="ri ri-session" href="chat.html" data-session="' + s.id + '" title="' + esc(s.title) + '"><span class="lbl">' + esc(s.title) + '</span><span class="ri-meta">' + esc(s.when) + "</span></a>";
      });
    });
    return out + "</div>";
  }

  function rail(page) {
    var groups = NAV.map(function (g) {
      if (g.sessions) return sessionsGroup();
      return '<div class="rail-group" role="group" aria-label="' + esc(g.label) + '"><div class="rail-label"><span>' + esc(g.label) + "</span></div>" +
        g.items.map(function (it) { return navItem(it, page); }).join("") + "</div>";
    }).join("");
    var acctPage = ACCOUNT_LINKS.some(function (l) { return l.id === page; });
    var settingsCur = page === "settings" ? ' aria-current="page"' : "";
    return (
      '<aside class="rail" id="rail" data-id="nav" aria-label="Navigation" tabindex="-1">' +
      '<span class="sheet-grab" aria-hidden="true"></span>' +
      '<div class="rail-head">' +
        '<a class="rail-brand" href="chat.html" aria-label="Nultron, go to Chat"><nx-mascot size="34" class="rail-mark"></nx-mascot><span class="rail-brand-name">Nul<b>tron</b></span></a>' +
        '<button class="btn btn-ghost btn-sm btn-icon rail-toggle" type="button" aria-controls="rail" data-tip-place="right">' + icon("panel") + "</button>" +
      "</div>" +
      '<div class="rail-actions">' +
        '<a class="btn btn-secondary rail-new" href="chat.html?view=empty" data-tip="New chat" data-tip-place="right" data-tip-when="collapsed">' + icon("plus") + '<span class="x-only">New chat</span></a>' +
        '<button class="btn btn-ghost btn-icon" type="button" data-pop="history" aria-haspopup="dialog" aria-expanded="false" aria-label="Search sessions" data-tip="Search sessions" data-kbd="' + MOD + ' K" data-tip-place="right">' + icon("search") + "</button>" +
      "</div>" +
      '<nav class="rail-scroll" aria-label="Main">' + groups + "</nav>" +
      '<div class="rail-foot" style="display:flex;align-items:center;gap:4px">' +
        '<button class="rail-acct" type="button" data-pop="account" aria-haspopup="dialog" aria-expanded="false" aria-controls="pop-account"' + (acctPage ? ' data-current' : "") +
          ' aria-label="Account: ' + esc(ACCOUNT.name) + ", " + ACCOUNT.plan + " plan, " + ACCOUNT.quota + '% of quota used" data-tip="' + esc(ACCOUNT.name) + " · " + ACCOUNT.quota + '% used" data-tip-place="right" data-tip-when="collapsed">' +
          quotaRing() +
          '<span class="rail-acct-text"><span class="rail-acct-name">' + esc(ACCOUNT.name) + '</span><span class="rail-acct-plan"><span class="badge badge-sm" data-tone="accent">' + ACCOUNT.plan + "</span>" + ACCOUNT.quota + "% of quota</span></span>" +
          icon("updown", "i-sm") +
        "</button>" +
        '<a class="btn btn-ghost btn-icon x-only" href="settings.html" aria-label="Settings" data-tip="Settings"' + settingsCur + ">" + icon("settings") + "</a>" +
      "</div>" +
      "</aside>"
    );
  }

  function shellPops(page) {
    var hist = "";
    ["Today", "Earlier"].forEach(function (day) {
      hist += '<p class="grp">' + day + "</p>";
      SESSIONS.filter(function (s) { return s.day === day; }).forEach(function (s) {
        hist += '<a class="mi hs" href="chat.html" data-session="' + s.id + '"><span class="t"><b>' + esc(s.title) + '</b></span><span class="meta mono">' + esc(s.when) + "</span></a>";
      });
    });
    var agents = AGENTS.map(function (g) {
      return '<a class="mi" href="chat.html?agent=' + g.id + '"><span class="icon-tile icon-tile-sm">' + icon(g.icon) + '</span><span class="t"><b>' + esc(g.name) + "</b><span>" + esc(g.blurb) + "</span></span></a>";
    }).join("");
    var links = ACCOUNT_LINKS.map(function (l) {
      return '<a class="mi" href="' + l.href + '"' + (l.id === page ? ' aria-current="page"' : "") + ">" + icon(l.icon) + '<span class="t"><b>' + l.label + "</b></span></a>";
    }).join("");
    return (
      '<div class="pop" id="pop-history" data-id="history" data-place="rail" role="dialog" aria-labelledby="hs-h" tabindex="-1">' +
        '<span class="sheet-grab" aria-hidden="true"></span>' +
        '<div class="pop-head"><h2 id="hs-h">Sessions</h2><span class="kbd" style="margin-right:8px">' + MOD + " K</span></div>" +
        '<label class="search">' + icon("search", "i-sm") + '<span class="sr-only">Search sessions</span><input type="search" class="hs-q" placeholder="Search sessions"></label>' +
        '<div class="pop-body">' + hist + '<p class="none hs-none" hidden>No sessions match.</p></div>' +
      "</div>" +
      '<div class="pop pop-md" id="pop-agents" data-id="agents" data-place="rail" role="dialog" aria-labelledby="ag-h" tabindex="-1">' +
        '<span class="sheet-grab" aria-hidden="true"></span>' +
        '<div class="pop-head"><h2 id="ag-h">Virtual agents</h2><a class="btn btn-ghost btn-sm" href="agents.html">Open Agents' + icon("arrow", "i-sm i-nudge") + "</a></div>" +
        '<div class="pop-body">' + agents + "</div>" +
      "</div>" +
      '<div class="pop" id="pop-account" data-id="account" data-place="rail-end" role="dialog" aria-labelledby="ac-h" tabindex="-1" style="width:340px">' +
        '<span class="sheet-grab" aria-hidden="true"></span>' +
        '<div style="display:flex;align-items:center;gap:12px;padding:16px 16px 12px">' + quotaRing() + '<span><b id="ac-h" style="display:block;font-weight:700">' + esc(ACCOUNT.name) + '</b><span class="muted t-sm">' + esc(ACCOUNT.org) + " · " + esc(ACCOUNT.role) + "</span></span></div>" +
        '<div class="pop-body">' +
          '<a class="card card-link" href="usage.html" style="display:block;padding:12px 14px;margin:0 8px 8px;box-shadow:none;background:var(--surface)">' +
            '<span style="display:flex;align-items:center;justify-content:space-between;gap:8px"><b class="t-sm" style="font-weight:700">' + ACCOUNT.plan + ' plan</b><span class="muted t-xs num">' + ACCOUNT.quota + "% of this month</span></span>" +
            '<span class="progress" role="progressbar" aria-label="Quota used" aria-valuenow="' + ACCOUNT.quota + '" aria-valuemin="0" aria-valuemax="100" style="display:block;margin-top:8px"><i style="width:' + ACCOUNT.quota + '%"></i></span>' +
            '<span class="muted t-xs" style="display:block;margin-top:6px">Resets ' + ACCOUNT.resets + "</span>" +
          "</a>" +
          links +
          '<div class="pop-sec" style="padding-inline:0;margin-top:4px">' +
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:44px;padding:0 8px"><span class="t-sm" style="font-weight:600">Theme</span><span class="seg seg-sm" role="group" aria-label="Theme"><button type="button" data-theme-set="light">Light</button><button type="button" data-theme-set="dark">Dark</button><button type="button" data-theme-set="system">System</button></span></div>' +
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:44px;padding:0 8px"><span class="t-sm" style="font-weight:600">Language</span><span class="seg seg-sm" role="group" aria-label="Language"><button type="button" aria-pressed="true">English</button><button type="button" aria-pressed="false">Bahasa</button></span></div>' +
          "</div>" +
          '<div class="pop-sec" style="padding:4px 0 0"><a class="mi" href="#">' + icon("out") + '<span class="t"><b>Sign out</b></span></a></div>' +
        "</div>" +
      "</div>"
    );
  }

  /* ---------- Popover controller: one open at a time ---------- */
  var cur = null; /* { id, panel, trigger } */
  function panelFor(id) { return id === "nav" ? $("#rail") : $('.pop[data-id="' + id + '"]'); }
  function triggers(id) { return $$('[data-pop="' + id + '"]'); }
  function isModal(p) { return phoneMq.matches || p.dataset.place === "side" || p.dataset.place === "center"; }

  function place() {
    if (!cur) return;
    var p = cur.panel, t = cur.trigger, where = p.dataset.place;
    p.style.left = p.style.top = p.style.right = p.style.bottom = "";
    if (phoneMq.matches || !where || where === "side" || where === "center" || !t) return;
    var r = t.getBoundingClientRect(), m = 12, railEl = $("#rail");
    var railRight = (railEl ? railEl.getBoundingClientRect().right : r.right) + 8;
    var w = p.offsetWidth, h = p.offsetHeight;
    if (where === "rail") {
      p.style.left = railRight + "px";
      p.style.top = Math.max(m, Math.min(r.top - 6, innerHeight - m - h)) + "px";
    } else if (where === "rail-end") {
      p.style.left = railRight + "px";
      p.style.bottom = Math.max(m, innerHeight - r.bottom) + "px";
    } else if (where === "above") {
      p.style.left = Math.max(m, Math.min(r.left, innerWidth - m - w)) + "px";
      p.style.bottom = innerHeight - r.top + 8 + "px";
    } else if (where === "below-start") {
      p.style.left = Math.max(m, Math.min(r.left, innerWidth - m - w)) + "px";
      p.style.top = r.bottom + 8 + "px";
    } else {
      p.style.top = r.bottom + 8 + "px";
      p.style.right = Math.max(m, innerWidth - r.right) + "px";
    }
  }

  function open(id, trigger, viaKey) {
    var p = panelFor(id);
    if (!p || (id === "nav" && !phoneMq.matches)) return;
    if (cur && cur.id === id) { close(true); return; }
    if (cur) close(false);
    var ts = triggers(id);
    cur = { id: id, panel: p, trigger: trigger || ts.filter(visible)[0] || ts[0] || null };
    ts.forEach(function (t) { t.setAttribute("aria-expanded", "true"); });
    if (p.getAttribute("role") === "listbox") listboxSync(p);
    p.dispatchEvent(new CustomEvent("nx:open", { bubbles: true, detail: { id: id } }));
    place();
    p.setAttribute("data-open", "");
    if (isModal(p)) html.setAttribute("data-modal", ""); else html.removeAttribute("data-modal");
    hideTip();
    var target = p;
    if (viaKey && p.getAttribute("role") !== "listbox") target = p.querySelector("input, .mi, " + FOCUSABLE) || p;
    if (p.querySelector("input[type=search]") && !phoneMq.matches) target = p.querySelector("input[type=search]");
    requestAnimationFrame(function () { target.focus({ preventScroll: true }); });
  }

  function close(refocus) {
    if (!cur) return;
    var c = cur; cur = null;
    c.panel.removeAttribute("data-open");
    html.removeAttribute("data-modal");
    triggers(c.id).forEach(function (t) { t.setAttribute("aria-expanded", "false"); });
    c.panel.dispatchEvent(new CustomEvent("nx:close", { bubbles: true, detail: { id: c.id } }));
    if (!refocus) return;
    var back = c.trigger;
    if (phoneMq.matches && back && $("#rail").contains(back)) back = $(".topbar .nx-menu");
    if (back && visible(back)) back.focus({ preventScroll: true });
  }
  Nx.open = function (id, trigger) { open(id, trigger, false); };
  Nx.close = function () { close(true); };

  /* Listbox popovers: options are [role=option][data-value]; the trigger's .js-value shows the pick. */
  function listboxSync(p) {
    var opts = $$('[role="option"]', p), sel = opts.findIndex(function (o) { return o.getAttribute("aria-selected") === "true"; });
    mark(p, Math.max(0, sel));
  }
  function mark(p, i) {
    var opts = $$('[role="option"]', p);
    opts.forEach(function (o, j) { if (j === i) o.setAttribute("data-active", ""); else o.removeAttribute("data-active"); });
    p._hi = i;
    if (opts[i]) p.setAttribute("aria-activedescendant", opts[i].id || "");
  }
  function pick(p, o) {
    $$('[role="option"]', p).forEach(function (x) { x.setAttribute("aria-selected", String(x === o)); });
    var label = o.dataset.label || (o.querySelector("b") || o).textContent;
    triggers(p.dataset.id).forEach(function (t) { var v = $(".js-value", t); if (v) v.textContent = label; });
    p.dispatchEvent(new CustomEvent("nx:select", { bubbles: true, detail: { value: o.dataset.value, label: label } }));
    close(true);
  }

  /* ---------- Tooltip ---------- */
  var tipEl, tipT;
  function hideTip() { clearTimeout(tipT); if (tipEl) tipEl.removeAttribute("data-on"); }
  function showTip(el) {
    if (phoneMq.matches || !el.isConnected || el.getAttribute("aria-expanded") === "true") return;
    if (el.dataset.tipWhen === "collapsed" && html.dataset.rail !== "collapsed") return;
    var r = el.getBoundingClientRect(), where = el.dataset.tipPlace || "top";
    tipEl.innerHTML = esc(el.dataset.tip) + (el.dataset.kbd ? '<span class="kbd">' + esc(el.dataset.kbd) + "</span>" : "");
    var x, y, tx = "-50%", ty = "-100%";
    if (where === "right") { x = r.right + 10; y = r.top + r.height / 2; tx = "0"; ty = "-50%"; }
    else if (where === "bottom") { x = r.left + r.width / 2; y = r.bottom + 8; ty = "0"; }
    else { x = r.left + r.width / 2; y = r.top - 8; }
    tipEl.style.left = Math.max(70, Math.min(x, innerWidth - 70)) + "px";
    tipEl.style.top = y + "px";
    tipEl.style.setProperty("--tx", tx); tipEl.style.setProperty("--ty", ty);
    tipEl.setAttribute("data-on", "");
  }

  /* ---------- Tabs ---------- */
  function tabsInit(list) {
    var ind = $(".tabs-ind", list);
    if (!ind) { ind = document.createElement("span"); ind.className = "tabs-ind"; ind.setAttribute("aria-hidden", "true"); list.appendChild(ind); }
    var tabs = $$('[role="tab"]', list);
    function sel(t, focus) {
      tabs.forEach(function (x) {
        var on = x === t;
        x.setAttribute("aria-selected", String(on)); x.tabIndex = on ? 0 : -1;
        var panel = x.getAttribute("aria-controls") && document.getElementById(x.getAttribute("aria-controls"));
        if (panel) panel.hidden = !on;
      });
      ind.style.width = t.offsetWidth + "px"; ind.style.transform = "translateX(" + t.offsetLeft + "px)";
      if (focus) t.focus();
      list.dispatchEvent(new CustomEvent("nx:tab", { bubbles: true, detail: { tab: t, panel: document.getElementById(t.getAttribute("aria-controls")) } }));
    }
    tabs.forEach(function (t, i) {
      t.addEventListener("click", function () { sel(t); });
      t.addEventListener("keydown", function (e) {
        var k = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
        if (k) { e.preventDefault(); sel(tabs[(i + k + tabs.length) % tabs.length], true); }
      });
    });
    var first = tabs.filter(function (t) { return t.getAttribute("aria-selected") === "true"; })[0] || tabs[0];
    if (first) { sel(first); requestAnimationFrame(function () { ind.style.width = first.offsetWidth + "px"; ind.style.transform = "translateX(" + first.offsetLeft + "px)"; }); }
  }

  /* ---------- Toasts ---------- */
  var TONE_ICON = { ok: "check-circle", warn: "alert", danger: "alert", info: "info" };
  Nx.toast = function (o) {
    o = typeof o === "string" ? { text: o } : o;
    var box = $(".toasts"), t = document.createElement("div");
    t.className = "toast"; if (o.tone) t.dataset.tone = o.tone;
    t.innerHTML = icon(TONE_ICON[o.tone] || "sparkle") + '<span style="flex:1">' + esc(o.text) + "</span>" +
      (o.action ? '<button class="btn btn-ghost btn-sm" type="button">' + esc(o.action.label) + "</button>" : "") +
      '<button class="btn btn-ghost btn-sm btn-icon" type="button" aria-label="Dismiss">' + icon("close", "i-sm") + "</button>";
    function leave() { if (t.hasAttribute("data-leaving")) return; t.setAttribute("data-leaving", ""); setTimeout(function () { t.remove(); }, 220); }
    var btns = $$("button", t);
    if (o.action) btns[0].addEventListener("click", function () { o.action.run(); leave(); });
    btns[btns.length - 1].addEventListener("click", leave);
    box.appendChild(t);
    setTimeout(leave, o.timeout || 4200);
    return t;
  };

  /* ---------- Theme and rail ---------- */
  Nx.setTheme = function (choice, keep) {
    themeChoice = choice;
    html.dataset.theme = themeFor(choice);
    if (keep !== false) store.set("nx-theme", choice);
    $$("[data-theme-set]").forEach(function (b) { b.setAttribute("aria-pressed", String(b.dataset.themeSet === choice)); });
  };
  darkMq.addEventListener("change", function () { if (themeChoice === "system") Nx.setTheme("system", false); });

  function railSync() {
    var collapsed = html.dataset.rail === "collapsed";
    $$(".rail-toggle").forEach(function (b) {
      b.setAttribute("aria-expanded", String(!collapsed));
      b.setAttribute("aria-label", collapsed ? "Expand navigation" : "Collapse navigation");
      b.dataset.tip = collapsed ? "Expand navigation" : "Collapse navigation";
    });
    var ag = $('.ri[data-nav="agents"]');
    if (ag) { if (collapsed) ag.setAttribute("aria-haspopup", "dialog"); else ag.removeAttribute("aria-haspopup"); }
  }
  Nx.setRail = function (state, keep) {
    if (phoneMq.matches) return;
    html.dataset.rail = state === "collapsed" ? "collapsed" : "expanded";
    if (keep !== false) { railPref = html.dataset.rail; store.set("nx-rail", railPref); }
    railSync(); hideTip();
    document.dispatchEvent(new CustomEvent("nx:rail", { detail: { state: html.dataset.rail } }));
    setTimeout(place, 340);
  };
  function railMedia() {
    if (phoneMq.matches) html.dataset.rail = "expanded";
    else html.dataset.rail = railAuto();
    if (cur && cur.id === "nav" && !phoneMq.matches) close(false);
    railSync();
  }
  phoneMq.addEventListener("change", railMedia);
  wideMq.addEventListener("change", function () { if (!railPref && !phoneMq.matches) railMedia(); });

  Nx.markSession = function (id, o) {
    o = o || {};
    $$("[data-session]").forEach(function (a) {
      var me = a.dataset.session === id;
      if ("current" in o) { if (me && o.current) a.setAttribute("aria-current", "page"); else if (me || o.current) a.removeAttribute("aria-current"); }
      if (me && "live" in o) {
        var dot = $(".live", a);
        if (o.live && !dot && a.classList.contains("ri-session")) a.insertAdjacentHTML("afterbegin", '<span class="live" aria-label="Working"></span>');
        if (!o.live && dot) dot.remove();
      }
    });
  };

  /* ---------- Boot ---------- */
  function boot() {
    var body = document.body, page = body.dataset.page || "";
    body.insertAdjacentHTML("afterbegin", sprite());
    var app = $(".app");
    if (app) app.insertAdjacentHTML("afterbegin", rail(page));
    $$(".topbar").forEach(function (bar) {
      bar.insertAdjacentHTML("afterbegin", '<button class="btn btn-ghost btn-icon nx-menu" type="button" data-pop="nav" aria-label="Open menu" aria-haspopup="dialog" aria-expanded="false" aria-controls="rail">' + icon("menu") + "</button>");
    });
    body.insertAdjacentHTML("beforeend", shellPops(page) + '<div class="scrim" aria-hidden="true"></div><span class="tip" aria-hidden="true"></span><div class="toasts" role="status" aria-live="polite"></div>');
    tipEl = $(".tip");
    if (body.dataset.session) Nx.markSession(body.dataset.session, { current: true });
    Nx.setTheme(themeChoice, false);
    railSync();
    $$(".tabs[role=tablist]").forEach(tabsInit);

    /* Clicks: popover triggers, close buttons, rail toggle, agents disclosure, theme, seg groups, listbox options, mock links. */
    document.addEventListener("click", function (e) {
      var t = e.target.closest("[data-pop]");
      if (t) { e.preventDefault(); open(t.dataset.pop, t, e.detail === 0); return; }
      if (e.target.closest(".js-close")) { close(true); return; }
      if (e.target.closest(".rail-toggle")) { Nx.setRail(html.dataset.rail === "collapsed" ? "expanded" : "collapsed"); return; }
      var dis = e.target.closest(".ri-disclose");
      if (dis) {
        var wrap = dis.parentNode, on = !wrap.hasAttribute("data-open");
        wrap.toggleAttribute("data-open", on); dis.setAttribute("aria-expanded", String(on));
        store.set("nx-rail-agents", on ? "open" : "closed");
        return;
      }
      var ag = e.target.closest('.ri[data-nav="agents"]');
      if (ag && html.dataset.rail === "collapsed" && !phoneMq.matches) { e.preventDefault(); open("agents", ag, e.detail === 0); return; }
      var th = e.target.closest("[data-theme-set]");
      if (th) Nx.setTheme(th.dataset.themeSet);
      var sb = e.target.closest(".seg button");
      if (sb && !sb.closest("[data-multi]")) {
        var seg = sb.parentNode;
        $$("button", seg).forEach(function (b) { b.setAttribute("aria-pressed", String(b === sb)); });
        seg.dispatchEvent(new CustomEvent("nx:change", { bubbles: true, detail: { value: sb.dataset.value || sb.dataset.themeSet || sb.textContent.trim() } }));
      }
      var opt = e.target.closest('[role="listbox"] [role="option"]');
      if (opt) { pick(opt.closest('[role="listbox"]'), opt); return; }
      var a = e.target.closest('a[href="#"]');
      if (a) { e.preventDefault(); if (cur && cur.panel.contains(a)) close(true); }
    });
    document.addEventListener("pointerdown", function (e) {
      if (!cur) return;
      if (e.target.closest(".scrim")) { close(true); return; }
      if (cur.panel.contains(e.target) || e.target.closest('[data-pop="' + cur.id + '"]')) return;
      if (cur.id === "agents" && e.target.closest('.ri[data-nav="agents"]')) return;
      close(false);
    });
    document.addEventListener("focusin", function (e) {
      var el = e.target.closest && e.target.closest("[data-tip]");
      if (el && el.matches(":focus-visible")) showTip(el);
      if (!cur || cur.panel.contains(e.target) || e.target.closest('[data-pop="' + cur.id + '"]')) return;
      if (isModal(cur.panel)) {
        var f = $$(FOCUSABLE, cur.panel).filter(visible);
        (f[0] || cur.panel).focus({ preventScroll: true });
      } else close(false);
    });
    document.addEventListener("focusout", hideTip);
    document.addEventListener("mouseover", function (e) {
      var el = e.target.closest("[data-tip]");
      if (!el || el.contains(e.relatedTarget)) return;
      clearTimeout(tipT); tipT = setTimeout(function () { showTip(el); }, html.dataset.rail === "collapsed" && el.closest(".rail") ? 60 : 280);
    });
    document.addEventListener("mouseout", function (e) {
      var el = e.target.closest("[data-tip]");
      if (el && !el.contains(e.relatedTarget)) hideTip();
    });
    document.addEventListener("keydown", function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); open("history", null, true); return; }
      if (!cur) return;
      if (e.key === "Escape") { e.preventDefault(); close(true); return; }
      var p = cur.panel;
      if (p.getAttribute("role") === "listbox") {
        var opts = $$('[role="option"]', p);
        if (e.key === "ArrowDown") { mark(p, (p._hi + 1) % opts.length); e.preventDefault(); }
        else if (e.key === "ArrowUp") { mark(p, (p._hi + opts.length - 1) % opts.length); e.preventDefault(); }
        else if (e.key === "Enter" || e.key === " ") { pick(p, opts[p._hi]); e.preventDefault(); }
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      var items = cur.id === "nav" ? $$(".ri, .rail-brand, .rail-new", p).filter(visible) : $$(".mi", p).filter(visible);
      if (!items.length) return;
      var i = items.indexOf(document.activeElement);
      i = e.key === "ArrowDown" ? (i + 1) % items.length : (i <= 0 ? items.length - 1 : i - 1);
      items[i].focus(); e.preventDefault();
    });
    document.addEventListener("mouseover", function (e) {
      var o = e.target.closest('[role="listbox"] [role="option"]');
      if (o) { var p = o.closest('[role="listbox"]'); mark(p, $$('[role="option"]', p).indexOf(o)); }
    });
    window.addEventListener("resize", function () { place(); hideTip(); });

    /* Session search */
    var q = $(".hs-q"), hp = $("#pop-history");
    function filter() {
      var s = q.value.trim().toLowerCase(), n = 0;
      $$(".hs", hp).forEach(function (a) { var m = a.textContent.toLowerCase().indexOf(s) >= 0; a.hidden = !m; if (m) n++; });
      $$(".grp", hp).forEach(function (g) { g.hidden = !!s; });
      $(".hs-none", hp).hidden = n > 0;
    }
    q.addEventListener("input", filter);
    q.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown") { var f = $$(".hs", hp).filter(visible)[0]; if (f) { f.focus(); e.preventDefault(); e.stopPropagation(); } }
    });
    hp.addEventListener("nx:close", function () { q.value = ""; filter(); });

    booted = true;
    readyQ.splice(0).forEach(function (fn) { fn(); });

    /* Chrome lands initial focus on the first link (the brand) after the page loads. While no
       user has interacted yet, keep clearing that focus so a plain load shows no focus ring. */
    var interacted = false;
    function clearInitialFocus() {
      var el = document.activeElement;
      if (el && el.classList && (el.classList.contains("rail-brand") || el.classList.contains("nx-menu"))) el.blur();
      hideTip();
    }
    function markInteraction() { interacted = true; }
    document.addEventListener("pointerdown", markInteraction, true);
    document.addEventListener("keydown", markInteraction, true);
    clearInitialFocus();
    requestAnimationFrame(clearInitialFocus);
    var focusGuard = setInterval(function () {
      if (interacted) { clearInterval(focusGuard); return; }
      clearInitialFocus();
    }, 80);
    setTimeout(function () { clearInterval(focusGuard); }, 2000);

    var want = (params.get("open") || "").toLowerCase();
    if (want) requestAnimationFrame(function () { requestAnimationFrame(function () { open(want, null, false); }); });
    if (document.fonts) document.fonts.ready.then(function () { place(); $$(".tabs[role=tablist]").forEach(function (l) { var s = $('[aria-selected="true"]', l), ind = $(".tabs-ind", l); if (s && ind) { ind.style.width = s.offsetWidth + "px"; ind.style.transform = "translateX(" + s.offsetLeft + "px)"; } }); });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
