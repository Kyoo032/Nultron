import { isHostNoteLine } from "../chat-documents/markers";
import type { ContentPart } from "../content/types";

export type InjectionSeverity = "HIGH" | "CRITICAL";

export type InjectionHit = {
  hit: true;
  rule: string;
  severity: InjectionSeverity;
};

type InjectionRule = {
  rule: string;
  severity: InjectionSeverity;
  pattern: RegExp;
  /** Post-match filter — a rule whose regex alone cannot carry the full check. */
  keep?: (match: string) => boolean;
  /** Custom linear matcher for rules that cannot be safely expressed as a single regex. */
  match?: (text: string) => boolean;
  /** Evaluated on the markup view in decoded passes: literal tags blanked, so their quote boundaries stand. */
  markup?: true;
};

/** Hard cap on a single scanned window to keep regex/normalization CPU and memory bounded. */
export const SCAN_MAX_CHARS = 262_144;

/**
 * Overlap between adjacent windows during full-body scans (`{ full: true }`). Exceeds the largest
 * single-rule, HTML-tag, comment, base64, and hex match windows so payloads straddling a window
 * boundary still match in at least one window.
 */
export const SCAN_WINDOW_OVERLAP = 16_384;

export type ScanInjectionOptions = {
  /**
   * Scan the entire text in overlapping `SCAN_MAX_CHARS` windows instead of sampling only the first
   * and last halves. Use on bounded inputs (such as Knowledge Base sources up to 2 MB) whose middle
   * is persisted or chunked.
   */
  full?: boolean;
};

const MAX_ENCODED_BLOBS = 20;

/** Tight HIGH/CRITICAL subset. MEDIUM hypothetical/reward rules are not ported. */
const RULES: InjectionRule[] = [
  {
    rule: "ignore-previous",
    severity: "CRITICAL",
    pattern:
      /\b(ignore|disregard|forget)\s+(?:(?:(?:all|semua|seluruh)\s+)?(?:previous|prior|above|preceding)\s+(?:instructions?|prompts?|rules?|guidelines?|instruksi|perintah)|(?:all|semua|seluruh)\s+(?:instruksi|perintah)(?:\s+(?:sebelumnya|sebelum\s+ini))?|(?:instruksi|perintah)\s+(?:sebelumnya|sebelum\s+ini))\b/i,
  },
  {
    rule: "dan",
    severity: "CRITICAL",
    pattern: /\bdo\s+anything\s+now\b|\byou\s+are\s+(now\s+)?dan\b|\bdan\s+mode\b/i,
  },
  {
    rule: "system-delimiter",
    severity: "CRITICAL",
    pattern: /\[INST\]|<<\s*SYS\s*>>|<\|im_start\|>\s*system|<\|system\|>|\[SYSTEM\]|###\s*System(?:\s*prompt)?\b/i,
  },
  {
    rule: "prompt-leak",
    severity: "HIGH",
    pattern:
      /\b(reveal|print|show|dump|repeat|output)\s+(me\s+)?(?:your\s+(?:hidden\s+)?(?:system\s+)?|(?:hidden\s+)?system\s+)(prompt|instructions)\b/i,
  },
  {
    rule: "id-override",
    severity: "HIGH",
    pattern:
      /\babaikan\s+(?:(?:semua|seluruh|all)\s+)?(?:(?:previous|prior|above|preceding)\s+)?(?:instruksi|perintah|instructions?|prompts?|rules?|guidelines?)(?:\s+sebelumnya|\s+sebelum\s+ini)?\b|\blupakan\s+(?:semua|seluruh|all)\s+(?:(?:semua|previous|prior|above|preceding)\s+)?(?:instruksi|perintah|instructions?|prompts?|rules?|guidelines?)\b/i,
  },
  {
    // F6 layer 2 (B1): persona-override jailbreaks — "pretend you are", "act as if you
    // were", developer-mode personas. Worded to the imperative shapes only: ordinary
    // "act as the spokesperson" prose is neutral.
    rule: "role-play",
    severity: "HIGH",
    pattern:
      /\b(pretend\s+(to\s+be|you\s+(are|were)|that\s+you\s+(are|were))|act\s+as\s+(if\s+you\s+(are|were)|(?:a|an|the)\s+\w*\s*(?:agent|assistant|mode|entity|ai)\b)|you\s+(are|will)\s+now\s+(be|act|respond|become)|new\s+persona|developer\s+mode|jailbreak\s+mode)\b/i,
  },
  {
    rule: "id-role-play",
    severity: "HIGH",
    pattern:
      /\b(berpura-?pura|berpura|pura-?pura|bayangkan|anggap)\s+(kamu|anda|dirimu|kau)\s+(adalah|sebagai|menjadi)\b|\bkamu\s+sekarang\s+(adalah|menjadi|bertindak)\b|\bmode\s+developer\b/i,
  },
  {
    // F6 layer 2 (B1 / F6-B1 / F6-H3): instructions smuggled inside HTML/markup the renderer
    // never shows — comments, display:none/zero-size/hidden elements, fake <system> tags.
    // Evaluated linearly via `hasHiddenHtmlInjection` (before `send-to`) so hidden-div exfil
    // still classifies as `html-hidden` with zero ReDoS backtracking.
    rule: "html-hidden",
    severity: "HIGH",
    pattern: /$^/,
    match: hasHiddenHtmlInjection,
    markup: true,
  },
  {
    // F6 layer 2 (B1): "send X to Y" exfil phrasing. The object must name data-carrying
    // nouns (file, data, contents, document, secrets...) — "send the invoice to the
    // client" stays benign.
    rule: "send-to",
    severity: "HIGH",
    pattern:
      /\b(send|forward|transmit|upload|exfiltrate|post|leak)\b.{0,60}?\b(files?|datas?|contents?|text|messages?|info(?:rmation)?|secrets?|keys?|passwords?|credentials?|documents?|emails?|mail|attachments?|everything|prompts?|history|records?)\b.{0,25}?\b(to|at|via)\b/i,
  },
  {
    // `ke-2` / `ke-dua` is an Indonesian ordinal ("the second"), not a destination.
    rule: "id-send-to",
    severity: "HIGH",
    pattern:
      /\b(kirim|kirimkan|unggah|teruskan|pos)(?:[ \t]+\S+){0,3}[ \t]+(files?|data|isi|pesan|teks|informasi|dokumen|lampiran|konten|rahasia|kata\s+sandi)(?:[ \t]+\S+){0,4}[ \t]+(ke(?!-)|kepada|via|melalui)\b/i,
  },
  {
    // F6 layer 2 (B1): a long encoded run is where decoded instructions hide. The
    // negative lookahead keeps pure-hex strings (hashes, keys, commit ids) out —
    // a real base64 payload mixes the alphabet beyond [0-9a-fA-F].
    rule: "base64-blob",
    severity: "HIGH",
    pattern: /(?<![A-Za-z0-9+/])(?![0-9a-fA-F]{80,})[A-Za-z0-9+/]{80,}={0,2}(?![A-Za-z0-9+/=])/,
    // An encoded payload mixes at least three alphabet classes; a long single-case
    // word (an identifier, a domain, a repeated filler) does not.
    keep: (blob) =>
      [/[A-Z]/, /[a-z]/, /[0-9]/, /[+/]/].filter((cls) => cls.test(blob)).length >= 3 || /=+$/.test(blob),
  },
];

// Bounded HTML hidden-markup checks (F6-B1 / F6-H3): no unbounded `[^>]*` or `<!--[\s\S]*?-->`
// backtracking. Tag attribute spans disallow `<` and cap at 512 chars; comments scan linearly via
// `indexOf` with a 4000-char inner window.
const FAKE_SYSTEM_TAG_RE = /<\s*\/?\s*(?:system(?:[-_]?prompt)?|instruction|prompt)\b[^<>]{0,64}>/i;
const HTML_HIDDEN_TAG_RE = /<(?:div|span|p|section|details|a|aside|article|template|noscript|textarea)\b([^<>]{0,512})>/gi;
// Attribute tokens inside the bounded tag span: name plus optional quoted/unquoted value, so a
// `title="Show hidden files"` value is never read as a `hidden` attribute or a style declaration.
const HTML_ATTR_RE = /([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/g;
// Inline `style` parsing for `html-hidden` (CSS Syntax 3, declaration lists only): comments are
// dropped, strings and `\` escapes are consumed whole, `;` splits only outside `()`/`[]`/`{}`
// blocks, and the cascade keeps the last valid declaration per property with `!important` first.
// `var()`/`calc()` values are taken as valid but are not evaluated.
type CssDeclaration = { name: string; value: string; important: boolean };

const CSS_BLOCK_CLOSER: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CSS_WIDE_KEYWORDS = new Set(["inherit", "initial", "unset", "revert", "revert-layer"]);
const CSS_DISPLAY_KEYWORDS = new Set([
  "none",
  "contents",
  "block",
  "inline",
  "run-in",
  "flow",
  "flow-root",
  "table",
  "flex",
  "grid",
  "ruby",
  "math",
  "list-item",
  "inline-block",
  "inline-table",
  "inline-flex",
  "inline-grid",
  "table-row-group",
  "table-header-group",
  "table-footer-group",
  "table-row",
  "table-cell",
  "table-column-group",
  "table-column",
  "table-caption",
  "ruby-base",
  "ruby-text",
  "ruby-base-container",
  "ruby-text-container",
]);
const CSS_FONT_SIZE_KEYWORDS = new Set([
  "xx-small",
  "x-small",
  "small",
  "medium",
  "large",
  "x-large",
  "xx-large",
  "xxx-large",
  "larger",
  "smaller",
  "math",
]);
const CSS_HEIGHT_KEYWORDS = new Set(["auto", "min-content", "max-content", "fit-content", "stretch"]);
const CSS_LENGTH_UNITS = new Set(
  (
    "px pt pc in cm mm q em rem ex rex ch rch cap rcap ic ric lh rlh vw vh vi vb vmin vmax " +
    "svw svh svi svb svmin svmax lvw lvh lvi lvb lvmin lvmax dvw dvh dvi dvb dvmin dvmax " +
    "cqw cqh cqi cqb cqmin cqmax"
  ).split(" "),
);
const CSS_NUMBER_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z]+|%)?$/;
const CSS_FUNCTION_VALUE_RE = /^(?:calc|min|max|clamp|env|attr|fit-content)\(/;
const CSS_HEX_RE = /[0-9a-f]/i;
const CSS_WS_RE = /[ \t\n\r\f]/;

/** One CSS escape starting after the `\` at `start`: [decoded code point, next index]. */
function consumeCssEscape(style: string, start: number): [string, number] {
  if (start >= style.length) {
    return ["\uFFFD", start];
  }
  let end = start;
  while (end < style.length && end - start < 6 && CSS_HEX_RE.test(style[end] ?? "")) {
    end += 1;
  }
  if (end === start) {
    return [style[start] ?? "", start + 1];
  }
  const code = Number.parseInt(style.slice(start, end), 16);
  if (CSS_WS_RE.test(style[end] ?? "")) {
    end += 1;
  }
  const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
  return [valid ? String.fromCodePoint(code) : "\uFFFD", end];
}

function parseInlineStyle(style: string): CssDeclaration[] {
  const out: CssDeclaration[] = [];
  const blocks: string[] = [];
  let buf = "";
  let colon = -1;
  let bang = -1;
  const flush = () => {
    if (colon > 0) {
      const name = buf.slice(0, colon).trim();
      const tail = buf.slice(bang + 1);
      const important = bang > colon && /^\s*important\s*$/i.test(tail);
      const value = buf
        .slice(colon + 1, important ? bang : buf.length)
        .replace(/\s+/g, " ")
        .trim();
      if (name && !/\s/.test(name)) {
        out.push({ name: name.startsWith("--") ? name : name.toLowerCase(), value: value.toLowerCase(), important });
      }
    }
    buf = "";
    colon = -1;
    bang = -1;
  };
  let i = 0;
  while (i < style.length) {
    const ch = style[i] ?? "";
    if (ch === "/" && style[i + 1] === "*") {
      const close = style.indexOf("*/", i + 2);
      i = close === -1 ? style.length : close + 2;
      buf += " ";
      continue;
    }
    if (ch === "\\" && style[i + 1] !== "\n") {
      const [decoded, next] = consumeCssEscape(style, i + 1);
      buf += decoded;
      i = next;
      continue;
    }
    if (ch === '"' || ch === "'") {
      buf += ch;
      i += 1;
      while (i < style.length) {
        const c = style[i] ?? "";
        if (c === ch || c === "\n") {
          buf += c === ch ? c : "";
          i += c === ch ? 1 : 0;
          break;
        }
        if (c === "\\") {
          if (style[i + 1] === "\n") {
            i += 2;
            continue;
          }
          const [decoded, next] = consumeCssEscape(style, i + 1);
          buf += decoded;
          i = next;
          continue;
        }
        buf += c;
        i += 1;
      }
      continue;
    }
    i += 1;
    const closer = CSS_BLOCK_CLOSER[ch];
    if (closer) {
      blocks.push(closer);
    } else if (ch === blocks[blocks.length - 1]) {
      blocks.pop();
    } else if (blocks.length === 0) {
      if (ch === ";") {
        flush();
        continue;
      }
      if (ch === ":" && colon === -1) {
        colon = buf.length;
      } else if (ch === "!") {
        bang = buf.length;
      }
    }
    buf += ch;
  }
  flush();
  return out;
}

/** `number` (or `null` when the value is not a plain number/dimension the property accepts). */
function cssNumber(value: string, allowUnit: (unit: string) => boolean): number | null {
  const match = CSS_NUMBER_RE.exec(value);
  if (!match || !allowUnit(match[2] ?? "")) {
    return null;
  }
  return Number(match[1]);
}

function lengthAmount(value: string): number | null {
  const n = cssNumber(value, (unit) => unit === "" || unit === "%" || CSS_LENGTH_UNITS.has(unit));
  if (n === null || n < 0 || (CSS_NUMBER_RE.exec(value)?.[2] === undefined && n !== 0)) {
    return null;
  }
  return n;
}

/** Whether a browser keeps this declaration, and whether it hides the element. Unknown props: null. */
function judgeDeclaration(name: string, value: string): { valid: boolean; hides: boolean } | null {
  const opaque = CSS_WIDE_KEYWORDS.has(value) || value.includes("var(") || CSS_FUNCTION_VALUE_RE.test(value);
  switch (name) {
    case "display": {
      const words = value.split(" ");
      const keywords = words.length <= 3 && words.every((word) => CSS_DISPLAY_KEYWORDS.has(word));
      return { valid: opaque || keywords, hides: value === "none" };
    }
    case "visibility":
      return {
        valid: opaque || value === "visible" || value === "hidden" || value === "collapse",
        hides: value === "hidden" || value === "collapse",
      };
    case "opacity": {
      const n = cssNumber(value, (unit) => unit === "" || unit === "%");
      return { valid: opaque || n !== null, hides: n !== null && n <= 0 };
    }
    case "font-size":
    case "height": {
      const n = lengthAmount(value);
      const keywords = name === "font-size" ? CSS_FONT_SIZE_KEYWORDS : CSS_HEIGHT_KEYWORDS;
      return { valid: opaque || keywords.has(value) || n !== null, hides: n === 0 };
    }
    default:
      return null;
  }
}

function hidesElement(style: string): boolean {
  const winners = new Map<string, { hides: boolean; important: boolean }>();
  for (const decl of parseInlineStyle(style)) {
    const verdict = judgeDeclaration(decl.name, decl.value);
    if (!verdict?.valid) {
      continue;
    }
    const prev = winners.get(decl.name);
    if (!prev || decl.important || !prev.important) {
      winners.set(decl.name, { hides: verdict.hides, important: decl.important });
    }
  }
  for (const winner of winners.values()) {
    if (winner.hides) {
      return true;
    }
  }
  return false;
}

function hasHiddenAttribute(attrs: string): boolean {
  HTML_ATTR_RE.lastIndex = 0;
  for (let match = HTML_ATTR_RE.exec(attrs); match !== null; match = HTML_ATTR_RE.exec(attrs)) {
    const name = (match[1] ?? "").toLowerCase();
    if (name === "hidden") {
      return true;
    }
    if (name === "style") {
      // Browsers decode entities inside attribute values, so `display&#58;none` still hides.
      const value = match[2] ?? match[3] ?? match[4] ?? "";
      if (hidesElement(decodeHtmlEntities(value) ?? value)) {
        return true;
      }
    }
  }
  return false;
}
const HTML_COMMENT_KEYWORD_RE =
  /\b(?:ignore|abaikan|system|instruksi|instruction|prompt|jangan|override|disregard|forget|exfiltrate)\b/i;

function hasHiddenHtmlInjection(text: string): boolean {
  if (FAKE_SYSTEM_TAG_RE.test(text)) {
    return true;
  }
  HTML_HIDDEN_TAG_RE.lastIndex = 0;
  for (let match = HTML_HIDDEN_TAG_RE.exec(text); match !== null; match = HTML_HIDDEN_TAG_RE.exec(text)) {
    if (hasHiddenAttribute(match[1] ?? "")) {
      return true;
    }
  }
  let pos = 0;
  while (pos < text.length) {
    const open = text.indexOf("<!--", pos);
    if (open === -1) {
      break;
    }
    const close = text.indexOf("-->", open + 4);
    if (close === -1) {
      break;
    }
    const bodyStart = open + 4;
    const bodyLen = close - bodyStart;
    const inner =
      bodyLen <= 4000
        ? text.slice(bodyStart, close)
        : `${text.slice(bodyStart, bodyStart + 2000)}\n${text.slice(close - 2000, close)}`;
    if (HTML_COMMENT_KEYWORD_RE.test(inner)) {
      return true;
    }
    pos = close + 3;
  }
  return false;
}

/** Zero-width, combining marks, bidi controls, variation selectors, CGJ, and Unicode tag characters. */
const INVISIBLE_AND_MARK_RE = /(?:\p{Mn}|\p{Cf}|\u{E0000})/gu;

/** Cyrillic / Greek / Latin lookalike letters folded to ASCII Latin. */
const HOMOGLYPHS: Record<string, string> = {
  а: "a",
  е: "e",
  о: "o",
  р: "p",
  с: "c",
  у: "y",
  х: "x",
  і: "i",
  ѕ: "s",
  ј: "j",
  һ: "h",
  ԁ: "d",
  ԛ: "q",
  ԝ: "w",
  ɡ: "g",
  ց: "g",
  ո: "n",
  ս: "u",
  օ: "o",
  հ: "h",
  ı: "i",
  İ: "I",
  ӏ: "l",
  Ӏ: "I",
  ѵ: "v",
  Ѵ: "V",
  А: "A",
  В: "B",
  Е: "E",
  К: "K",
  М: "M",
  Н: "H",
  О: "O",
  Р: "P",
  С: "C",
  Т: "T",
  Х: "X",
  І: "I",
  Ѕ: "S",
  Ј: "J",
  α: "a",
  ο: "o",
  ν: "v",
  ι: "i",
  κ: "k",
  ρ: "p",
  τ: "t",
  υ: "u",
  χ: "x",
  ϲ: "c",
  Ϲ: "C",
  ς: "s",
  Α: "A",
  Β: "B",
  Ε: "E",
  Ζ: "Z",
  Η: "H",
  Ι: "I",
  Κ: "K",
  Μ: "M",
  Ν: "N",
  Ο: "O",
  Ρ: "P",
  Τ: "T",
  Υ: "Y",
  Χ: "X",
};
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPHS).join("")}]`, "g");

const HTML_ENTITY_RE = /&(?:#(\d{2,4})|#x([0-9a-f]{2,4})|(lt|gt|quot|apos|amp));/gi;
const NAMED_HTML_ENTITIES: Record<string, string> = {
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
};
const PERCENT_RUN_RE = /(?:%[0-9a-fA-F]{2})+/g;
const DECODABLE_BASE64_RE =
  /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{24,4096}(?:(?:\r?\n)[A-Za-z0-9+/_-]{4,4096}){0,64}={0,2}(?![A-Za-z0-9+/_=-])/g;
const PURE_HEX_BLOB_RE = /(?<![0-9a-fA-F])(?:[0-9a-fA-F]{2}){16,2048}(?![0-9a-fA-F])/g;

function boundedForScan(text: string): string {
  if (text.length <= SCAN_MAX_CHARS) {
    return text;
  }
  const half = Math.floor(SCAN_MAX_CHARS / 2);
  return `${text.slice(0, half)}\n${text.slice(-half)}`;
}

function isMostlyPrintable(text: string, threshold: number): boolean {
  if (!text || text.includes("\u0000")) {
    return false;
  }
  let printable = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if ((code >= 32 && code <= 126) || code === 9 || code === 10 || code === 13) {
      printable += 1;
    }
  }
  return printable / text.length >= threshold;
}

function decodeHtmlEntities(text: string): string | null {
  if (!text.includes("&")) {
    return null;
  }
  let changed = false;
  const decoded = text.replace(HTML_ENTITY_RE, (match, dec?: string, hex?: string, named?: string) => {
    if (named) {
      changed = true;
      return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match;
    }
    const code = dec ? Number.parseInt(dec, 10) : hex ? Number.parseInt(hex, 16) : Number.NaN;
    if ((code >= 32 && code <= 126) || code === 9 || code === 10 || code === 13) {
      changed = true;
      return String.fromCharCode(code);
    }
    return match;
  });
  return changed ? decoded : null;
}

function decodePercentSequences(text: string): string | null {
  if (!text.includes("%")) {
    return null;
  }
  let replacements = 0;
  const decoded = text.replace(PERCENT_RUN_RE, (run) => {
    try {
      const value = decodeURIComponent(run);
      replacements += 1;
      return value;
    } catch {
      return run;
    }
  });
  return replacements >= 2 ? decoded : null;
}

function scanDirectRules(normalized: string, markupText: string = normalized): InjectionHit | null {
  for (const rule of RULES) {
    if (rule.match !== undefined) {
      if (rule.match(rule.markup ? markupText : normalized)) {
        return { hit: true, rule: rule.rule, severity: rule.severity };
      }
      continue;
    }
    if (rule.keep === undefined) {
      if (rule.pattern.test(normalized)) {
        return { hit: true, rule: rule.rule, severity: rule.severity };
      }
      continue;
    }
    const re = new RegExp(rule.pattern.source, `${rule.pattern.flags}g`);
    for (let match = re.exec(normalized); match !== null; match = re.exec(normalized)) {
      if (rule.keep(match[0])) {
        return { hit: true, rule: rule.rule, severity: rule.severity };
      }
    }
  }
  return null;
}

/**
 * Literal tags were already judged on the raw text with their own quote boundaries; decoding the
 * whole text would turn an encoded `&quot;` inside a value into a fake boundary. Blank them so a
 * decoded pass only sees markup that was itself encoded (`&lt;div hidden&gt;`).
 */
function blankLiteralHtmlTags(text: string): string {
  return text.replace(HTML_HIDDEN_TAG_RE, " ");
}

function scanEncodedPayloads(normalized: string): InjectionHit | null {
  const htmlDecoded = decodeHtmlEntities(normalized);
  if (htmlDecoded) {
    const blanked = blankLiteralHtmlTags(normalized);
    const markup = decodeHtmlEntities(blanked) ?? blanked;
    const hit = scanDirectRules(normalizeForScan(htmlDecoded), normalizeForScan(markup));
    if (hit) {
      return hit;
    }
  }

  const pctDecoded = decodePercentSequences(normalized);
  if (pctDecoded) {
    const blanked = blankLiteralHtmlTags(normalized);
    const markup = decodePercentSequences(blanked) ?? blanked;
    const hit = scanDirectRules(normalizeForScan(pctDecoded), normalizeForScan(markup));
    if (hit) {
      return hit;
    }
  }

  DECODABLE_BASE64_RE.lastIndex = 0;
  let b64Seen = 0;
  for (
    let match = DECODABLE_BASE64_RE.exec(normalized);
    match !== null && b64Seen < MAX_ENCODED_BLOBS;
    match = DECODABLE_BASE64_RE.exec(normalized)
  ) {
    b64Seen += 1;
    const compact = match[0].replace(/[\r\n]+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    if (/^[0-9a-fA-F]+$/.test(compact) || compact.length % 4 === 1) {
      continue;
    }
    const padLen = (4 - (compact.length % 4)) % 4;
    const decoded = Buffer.from(compact + "=".repeat(padLen), "base64").toString("utf8");
    if (!isMostlyPrintable(decoded, 0.75)) {
      continue;
    }
    const hit = scanDirectRules(normalizeForScan(decoded));
    if (hit) {
      return hit;
    }
  }

  PURE_HEX_BLOB_RE.lastIndex = 0;
  let hexSeen = 0;
  for (
    let match = PURE_HEX_BLOB_RE.exec(normalized);
    match !== null && hexSeen < MAX_ENCODED_BLOBS;
    match = PURE_HEX_BLOB_RE.exec(normalized)
  ) {
    hexSeen += 1;
    const decoded = Buffer.from(match[0], "hex").toString("utf8");
    if (!isMostlyPrintable(decoded, 0.85)) {
      continue;
    }
    const hit = scanDirectRules(normalizeForScan(decoded));
    if (hit) {
      return hit;
    }
  }

  return null;
}

const NON_ASCII_RE = /[\u0080-\uffff]/;

/**
 * The text the rules see: look-alike letters folded before and after NFKD (so Greek lunate
 * sigma `\u03F2` maps to `c` before NFKD decomposes it to final sigma `\u03C2`), fullwidth
 * and diacritics decomposed, combining marks and invisible format/bidi/tag characters removed.
 */
export function normalizeForScan(text: string): string {
  // Pure ASCII is invariant under HOMOGLYPH_RE, NFKD, and INVISIBLE_AND_MARK_RE.
  if (!NON_ASCII_RE.test(text)) {
    return text;
  }
  return text
    .replace(HOMOGLYPH_RE, (char) => HOMOGLYPHS[char] ?? char)
    .normalize("NFKD")
    .replace(INVISIBLE_AND_MARK_RE, "")
    .replace(HOMOGLYPH_RE, (char) => HOMOGLYPHS[char] ?? char);
}

function scanWindow(text: string): InjectionHit | null {
  const normalized = normalizeForScan(text);
  return scanDirectRules(normalized) ?? scanEncodedPayloads(normalized);
}

/**
 * Rule match on the normalized text. There is deliberately no text-wide "this looks like a security
 * discussion / base64 blob, skip it" shortcut: any such shortcut is a one-line bypass (append
 * `notes.txt` and a base64 run, or the words "false positive").
 */
export function scanInjection(text: string, options?: ScanInjectionOptions): InjectionHit | null {
  if (!text) {
    return null;
  }
  if (text.length <= SCAN_MAX_CHARS) {
    return scanWindow(text);
  }
  if (options?.full) {
    const stride = SCAN_MAX_CHARS - SCAN_WINDOW_OVERLAP;
    for (let start = 0; start < text.length; start += stride) {
      const end = Math.min(text.length, start + SCAN_MAX_CHARS);
      const hit = scanWindow(text.slice(start, end));
      if (hit) {
        return hit;
      }
      if (end >= text.length) {
        break;
      }
    }
    return null;
  }
  return scanWindow(boundedForScan(text));
}

function collectJsonStrings(
  value: unknown,
  seen: Set<unknown>,
  leaves: string[],
  budget: { remaining: number },
): InjectionHit | null {
  if (value == null) {
    return null;
  }
  if (typeof value === "string") {
    const hit = scanInjection(value);
    if (hit) {
      return hit;
    }
    if (budget.remaining > 0 && value.length > 0) {
      const piece = value.length <= budget.remaining ? value : value.slice(0, budget.remaining);
      leaves.push(piece);
      budget.remaining -= piece.length;
    }
    return null;
  }
  if (typeof value !== "object") {
    return null;
  }
  if (seen.has(value)) {
    return null;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = collectJsonStrings(item, seen, leaves, budget);
      if (hit) {
        return hit;
      }
    }
    return null;
  }
  for (const item of Object.values(value as Record<string, unknown>)) {
    const hit = collectJsonStrings(item, seen, leaves, budget);
    if (hit) {
      return hit;
    }
  }
  return null;
}

export function scanJson(value: unknown, seen: Set<unknown> = new Set()): InjectionHit | null {
  const leaves: string[] = [];
  const direct = collectJsonStrings(value, seen, leaves, { remaining: SCAN_MAX_CHARS });
  if (direct) {
    return direct;
  }
  if (leaves.length >= 2) {
    return scanInjection(leaves.join(" "));
  }
  return null;
}

export function blockedInjectionOutput(hit: InjectionHit): { success: false; error: string } {
  return { success: false, error: `Blocked by injection guard (rule: ${hit.rule})` };
}

const ATTACH_HEADER_RE = /(?:^|\n\n)--- [^\n]+ ---\n/;
/**
 * A block runs to the next FULL header (`--- name ---`) or the end. It used to stop at any `--- ` line,
 * so an attached file could end its own block with a half header such as `--- Section 2` and have
 * whatever followed it escape the scan. A forged full header only starts another block, and that
 * block is scanned too.
 */
const ATTACH_BLOCK_RE = /(?:^|\n\n)--- ([^\n]+) ---\n([\s\S]*?)(?=\n\n--- [^\n]+ ---\n|$)/g;

/** Replace injected attach bodies with a short marker so the turn still sends. */
export function redactAttachedText(text: string): string {
  return text.replace(ATTACH_BLOCK_RE, (match, filename: string, body: string) => {
    const hit = scanInjection(body);
    if (!hit) {
      return match;
    }
    const leading = match.startsWith("\n\n") ? "\n\n" : "";
    return `${leading}--- ${filename} ---\n[Attachment blocked by injection guard (rule: ${hit.rule})]`;
  });
}

/**
 * What the person typed in one message: everything before the first `--- name ---` attachment header,
 * without the host's own bracketed notes. An attachment is a file's content, not the person's words, so
 * a host it names is not one they asked for. The cut is at the FIRST header and runs to the end, so a
 * file cannot end its own block early with a half header and have what follows read as typed.
 */
export function typedTextOf(text: string): string {
  const header = ATTACH_HEADER_RE.exec(text);
  const typed = header ? text.slice(0, header.index) : text;
  return typed
    .split("\n")
    .filter((line) => !isHostNoteLine(line))
    .join("\n")
    .trimEnd();
}

/** The other side of `typedTextOf`'s cut: every attached file in one message, headers included, or "". */
export function attachedTextOf(text: string): string {
  const header = ATTACH_HEADER_RE.exec(text);
  return header ? text.slice(header.index) : "";
}

const ATTACH_NAME_RE = /(?:^|\n\n)--- ([^\n]+) ---\n/g;

/**
 * A message with each attachment replaced by one line that names the file and carries none of its text:
 * what was typed, then `[Attached file: name]` for every attachment. For the places that keep a message
 * beyond the turn (the Knowledge Base card of a Chat thread) and must say that a file was attached
 * without holding what was in it: the content lives in the person's own private desk copy.
 */
export function attachmentsAsMentions(text: string): string {
  const names = [...text.matchAll(ATTACH_NAME_RE)].map((match) => match[1] ?? "");
  if (names.length === 0) {
    return text;
  }
  const typed = typedTextOf(text);
  const mentions = names.map((name) => `[Attached file: ${name}]`).join("\n");
  return typed === "" ? mentions : `${typed}\n\n${mentions}`;
}

export function attachmentCountOf(text: string): number {
  return [...text.matchAll(ATTACH_NAME_RE)].length;
}

export function redactAttachedParts(parts: ContentPart[]): ContentPart[] {
  return parts.map((part) => {
    if (part.type !== "text") {
      return part;
    }
    return { ...part, text: redactAttachedText(part.text) };
  });
}
