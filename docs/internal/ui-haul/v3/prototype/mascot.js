/*
  <nx-mascot>: the Nultron character as inline SVG. Styles live in system.css (== Mascot).

  Attributes
    state     idle (default) | thinking   loop states, held until changed
              wave | celebrate            once states (1.1 s / 1.2 s), then back to `rest` (default idle)
    size      px, default 40. >= 64 draws the full character (orbit ring with travelling dots, hands, shadow,
              confetti); < 64 draws the head only: the status character for chips, turns and rows.
    interactive   pointer enter waves (at most every 1.6 s), click celebrates
    greeting  text for a speech bubble shown with the hover wave ("Ready when you are")
    hold      a once state loops instead of ending (for screenshots)
    label     accessible name; without it the mascot is decorative (aria-hidden)

  Script
    el.state = "thinking"        same as setting the attribute
    el.play("celebrate")         run a once state now; returns to the loop state after
    el.say("Done!", 2400)        speech bubble for ms

  Reduced motion: no orbit loop, no CSS loops; each state shows a still pose (system.css, == Reduced motion).
*/
(function () {
  "use strict";
  if (customElements.get("nx-mascot")) return;

  var LOOP = { idle: 1, thinking: 1 };
  var ONCE_MS = { wave: 1100, celebrate: 1200 };
  /* Orbit dots per state: count and seconds per lap. */
  var ORBIT = { idle: [1, 9], thinking: [3, 1.7], wave: [1, 9], celebrate: [3, 1.1] };
  var MOUTH = {
    idle: "M73 93 q7 5.5 14 0",
    wave: "M71 92 q9 8 18 0",
    thinking: "M76 95 q4 -1.6 8 0",
    celebrate: "M71 91 q9 11 18 0 z"
  };
  var reduce = matchMedia("(prefers-reduced-motion: reduce)");
  var uid = 0;

  /* Ellipse of the orbit: centre (80, 88), radii 70 x 17, tilted -12 degrees. */
  var OC = { x: 80, y: 88, rx: 70, ry: 17, cos: Math.cos(-12 * Math.PI / 180), sin: Math.sin(-12 * Math.PI / 180) };
  function orbitPoint(t) {
    var x = OC.rx * Math.cos(t), y = OC.ry * Math.sin(t);
    return { x: OC.x + x * OC.cos - y * OC.sin, y: OC.y + x * OC.sin + y * OC.cos, back: Math.sin(t) < 0 };
  }

  function svg(id, full) {
    var g = function (n) { return id + "-" + n; };
    var confetti = "", sparks = "", dots = "";
    if (full) {
      var bits = [
        [-58, -52, "#1559ff", "r", 160], [-34, -70, "#18b6e0", "c"], [-8, -78, "#ffb020", "r", -120], [22, -74, "#5fb0ff", "c"],
        [46, -62, "#1559ff", "r", 200], [62, -36, "#ffb020", "c"], [-66, -22, "#18b6e0", "r", -200], [70, -8, "#0a3bc4", "r", 140],
        [-48, 6, "#ffb020", "c"], [52, 14, "#18b6e0", "r", 220], [-20, -60, "#0a3bc4", "c"], [8, -50, "#18b6e0", "r", 90]
      ];
      confetti = bits.map(function (b) {
        var st = ' style="--dx:' + b[0] + 'px;--dy:' + b[1] + 'px;--r:' + (b[4] || 0) + 'deg"';
        return b[3] === "r"
          ? '<rect class="nx-tb" x="78" y="64" width="4.5" height="9" rx="1.5" fill="' + b[2] + '"' + st + "/>"
          : '<circle class="nx-tb" cx="80" cy="68" r="3" fill="' + b[2] + '"' + st + "/>";
      }).join("");
      for (var i = 0; i < 3; i++) {
        dots += '<circle class="nx-dot-b" r="3.4" fill="#1559ff" opacity="0.55"/>';
      }
    }
    var star = function (x, y, s) {
      return '<path class="nx-tb" fill="#ffb020" d="M' + x + " " + (y - s) + " Q" + x + " " + y + " " + (x + s) + " " + y + " Q" + x + " " + y + " " + x + " " + (y + s) + " Q" + x + " " + y + " " + (x - s) + " " + y + " Q" + x + " " + y + " " + x + " " + (y - s) + 'z"/>';
    };
    sparks = full ? star(34, 40, 7) + star(130, 36, 5) + star(138, 104, 6) : star(36, 30, 9) + star(126, 26, 7);

    return (
      '<svg viewBox="' + (full ? "0 0 160 160" : "19 10 122 122") + '" aria-hidden="true" focusable="false">' +
      "<defs>" +
      '<radialGradient id="' + g("helmet") + '" cx="34%" cy="28%" r="78%"><stop offset="0" stop-color="#63b3ff"/><stop offset="0.45" stop-color="#1f63ff"/><stop offset="1" stop-color="#0a3bc4"/></radialGradient>' +
      '<radialGradient id="' + g("pod") + '" cx="40%" cy="30%" r="80%"><stop offset="0" stop-color="#3b7bff"/><stop offset="1" stop-color="#0a2f9e"/></radialGradient>' +
      '<radialGradient id="' + g("gem") + '" cx="40%" cy="35%" r="70%"><stop offset="0" stop-color="#b6f0ff"/><stop offset="0.5" stop-color="#18b6e0"/><stop offset="1" stop-color="#0a7fa3"/></radialGradient>' +
      '<linearGradient id="' + g("visor") + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fbf6ee"/><stop offset="1" stop-color="#e9dfcf"/></linearGradient>' +
      '<linearGradient id="' + g("scan") + '" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#18b6e0" stop-opacity="0"/><stop offset="0.5" stop-color="#18b6e0" stop-opacity="0.35"/><stop offset="1" stop-color="#18b6e0" stop-opacity="0"/></linearGradient>' +
      (full
        ? '<radialGradient id="' + g("halo") + '" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#1559ff" stop-opacity="0.2"/><stop offset="1" stop-color="#1559ff" stop-opacity="0"/></radialGradient>' +
          '<radialGradient id="' + g("shadow") + '" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#0a3bc4" stop-opacity="0.4"/><stop offset="1" stop-color="#0a3bc4" stop-opacity="0"/></radialGradient>'
        : "") +
      '<clipPath id="' + g("vclip") + '"><rect x="50" y="66" width="60" height="36" rx="18"/></clipPath>' +
      "</defs>" +
      (full ? '<ellipse class="nx-shadow" cx="80" cy="150" rx="34" ry="5.5" fill="url(#' + g("shadow") + ')"/>' : "") +
      '<g class="nx-float"><g class="nx-body">' +
      (full ? '<circle cx="80" cy="84" r="76" fill="url(#' + g("halo") + ')"/>' : "") +
      (full ? '<g class="nx-back"><path class="nx-orbit" d="M10 88 A70 17 0 0 1 150 88" transform="rotate(-12 80 88)" fill="none" stroke="#1559ff" stroke-opacity="0.28" stroke-width="1.6"/>' + dots + "</g>" : "") +
      (full ? '<g class="nx-hand nx-hand-l"><circle cx="34" cy="116" r="9.5" fill="url(#' + g("helmet") + ')"/><circle cx="41" cy="110" r="3.6" fill="#1f63ff"/></g>' : "") +
      '<g class="nx-head">' +
      (full ? "" : '<circle class="nx-ring-head" cx="80" cy="80" r="54" fill="none" stroke="#1559ff" stroke-width="4" stroke-linecap="round" stroke-dasharray="70 270"/>') +
      '<path d="M80 38 V27" stroke="#0a3bc4" stroke-width="3.2" stroke-linecap="round"/>' +
      '<path class="nx-gem" d="M80 12 l7.5 9.5 -7.5 9.5 -7.5 -9.5z" fill="url(#' + g("gem") + ')"/>' +
      '<rect x="29" y="68" width="11" height="26" rx="5.5" fill="url(#' + g("pod") + ')"/><rect x="120" y="68" width="11" height="26" rx="5.5" fill="url(#' + g("pod") + ')"/>' +
      '<circle cx="34.5" cy="75" r="1.8" fill="#18b6e0"/><circle cx="125.5" cy="75" r="1.8" fill="#18b6e0"/>' +
      '<circle cx="80" cy="80" r="44" fill="url(#' + g("helmet") + ')"/>' +
      '<rect x="50" y="66" width="60" height="36" rx="18" fill="url(#' + g("visor") + ')"/>' +
      '<rect x="50" y="66" width="60" height="36" rx="18" fill="none" stroke="#0a3bc4" stroke-opacity="0.35" stroke-width="1.5"/>' +
      '<g clip-path="url(#' + g("vclip") + ')"><rect class="nx-scan" x="68" y="66" width="24" height="36" fill="url(#' + g("scan") + ')"/></g>' +
      '<g class="nx-eyes nx-tb"><rect x="64.5" y="75" width="9" height="13.5" rx="4.5" fill="#0c1222"/><rect x="86.5" y="75" width="9" height="13.5" rx="4.5" fill="#0c1222"/>' +
      '<circle cx="71" cy="78.6" r="1.7" fill="#fff"/><circle cx="93" cy="78.6" r="1.7" fill="#fff"/></g>' +
      '<g class="nx-happy" fill="none" stroke="#0c1222" stroke-width="3.2" stroke-linecap="round"><path d="M63.5 84 q5.5 -8 11 0"/><path d="M85.5 84 q5.5 -8 11 0"/></g>' +
      '<path class="nx-mouth" d="' + MOUTH.idle + '" fill="none" stroke="#0c1222" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<ellipse cx="60" cy="54" rx="13" ry="6.5" fill="#fff" opacity="0.3" transform="rotate(-32 60 54)"/>' +
      '<path d="M108 106 a44 44 0 0 1 -28 18" fill="none" stroke="#63b3ff" stroke-opacity="0.45" stroke-width="2" stroke-linecap="round"/>' +
      "</g>" +
      (full ? '<g class="nx-hand nx-hand-r"><circle cx="126" cy="116" r="9.5" fill="url(#' + g("helmet") + ')"/><circle cx="119" cy="110" r="3.6" fill="#1f63ff"/></g>' : "") +
      (full ? '<g class="nx-front"><path class="nx-orbit" d="M150 88 A70 17 0 0 1 10 88" transform="rotate(-12 80 88)" fill="none" stroke="#1559ff" stroke-opacity="0.5" stroke-width="1.6"/>' + dots.replace(/nx-dot-b/g, "nx-dot-f").replace(/opacity="0.55"/g, 'opacity="1"') + "</g>" : "") +
      '<g class="nx-sparks">' + sparks + "</g>" +
      (full ? '<g class="nx-confetti">' + confetti + "</g>" : "") +
      "</g></g></svg>"
    );
  }

  /* One rAF loop moves the orbit dots of every full-size mascot on the page. */
  var live = new Set(), raf = 0, last = 0;
  function frame(now) {
    var dt = last ? Math.min(64, now - last) / 1000 : 0;
    last = now;
    live.forEach(function (m) { m._tick(dt); });
    raf = live.size ? requestAnimationFrame(frame) : 0;
    if (!raf) last = 0;
  }
  function wake() { if (!raf && !reduce.matches && live.size) raf = requestAnimationFrame(frame); }
  reduce.addEventListener("change", function () { live.forEach(function (m) { m._tick(0); }); wake(); });

  class NxMascot extends HTMLElement {
    static get observedAttributes() { return ["state", "size"]; }

    connectedCallback() {
      if (!this._root) this._build();
      if (this.hasAttribute("label")) { this.setAttribute("role", "img"); this.setAttribute("aria-label", this.getAttribute("label")); this.removeAttribute("aria-hidden"); }
      else this.setAttribute("aria-hidden", "true");
      this._enterState();
      if (this._full) { live.add(this); wake(); }
      if (this.hasAttribute("interactive") && !this._wired) {
        this._wired = true;
        var self = this, lastWave = 0;
        this.addEventListener("pointerenter", function () {
          if (self._mode !== "idle" || Date.now() - lastWave < 1600) return;
          lastWave = Date.now();
          self.play("wave");
          if (self.getAttribute("greeting")) self.say(self.getAttribute("greeting"), 2200);
        });
        this.addEventListener("click", function () { self.play("celebrate"); });
      }
    }
    disconnectedCallback() { live.delete(this); }
    attributeChangedCallback(name) {
      if (!this._root) return;
      if (name === "size") { this._build(); if (this._full) { live.add(this); wake(); } else live.delete(this); }
      this._enterState();
    }

    get state() { return this.getAttribute("state") || "idle"; }
    set state(v) { this.setAttribute("state", v); }

    _build() {
      var size = parseFloat(this.getAttribute("size")) || 40;
      this.style.setProperty("--nx-size", size + "px");
      this._full = size >= 64;
      this.innerHTML = svg("nx" + (++uid), this._full) + '<span class="nx-bubble" aria-hidden="true"></span>';
      this._root = this.firstChild;
      this._mouth = this.querySelector(".nx-mouth");
      this._bubble = this.querySelector(".nx-bubble");
      this._dotsB = this.querySelectorAll(".nx-dot-b");
      this._dotsF = this.querySelectorAll(".nx-dot-f");
      this._phase = 0;
      this._mode = null;
    }

    /* The loop state to return to after a once state. */
    _rest() {
      var s = this.state;
      return LOOP[s] ? s : (this.getAttribute("rest") || "idle");
    }
    _enterState() {
      var s = this.state;
      if (ONCE_MS[s]) this.play(s); else this._setMode(LOOP[s] ? s : "idle");
    }
    _setMode(mode) {
      this._mode = mode;
      this.dataset.mode = mode;
      this._mouth.setAttribute("d", MOUTH[mode] || MOUTH.idle);
      this._mouth.setAttribute("fill", mode === "celebrate" ? "#0c1222" : "none");
      if (this._full) this._tick(0);
    }

    play(mode) {
      if (!ONCE_MS[mode]) { this._setMode(mode); return; }
      clearTimeout(this._t);
      this.removeAttribute("data-mode");
      void this.offsetWidth; /* restart the CSS animation when the same state plays twice */
      this._setMode(mode);
      if (this.hasAttribute("hold")) { this.dataset.hold = ""; return; }
      var self = this;
      this._t = setTimeout(function () { self._setMode(self._rest()); }, reduce.matches ? 1400 : ONCE_MS[mode]);
    }

    say(text, ms) {
      var b = this._bubble;
      b.textContent = text;
      b.setAttribute("data-on", "");
      clearTimeout(this._sayT);
      this._sayT = setTimeout(function () { b.removeAttribute("data-on"); }, ms || 2400);
    }

    _tick(dt) {
      var o = ORBIT[this._mode] || ORBIT.idle, n = o[0];
      if (reduce.matches) this._phase = -0.7;
      else this._phase += (dt / o[1]) * Math.PI * 2;
      for (var i = 0; i < this._dotsB.length; i++) {
        var on = i < n, p = orbitPoint(this._phase + (i * Math.PI * 2) / n);
        var b = this._dotsB[i], f = this._dotsF[i];
        b.setAttribute("cx", p.x.toFixed(2)); b.setAttribute("cy", p.y.toFixed(2));
        f.setAttribute("cx", p.x.toFixed(2)); f.setAttribute("cy", p.y.toFixed(2));
        b.style.display = on && p.back ? "" : "none";
        f.style.display = on && !p.back ? "" : "none";
      }
    }
  }

  customElements.define("nx-mascot", NxMascot);
})();
