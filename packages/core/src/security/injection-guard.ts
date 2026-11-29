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

/** Hard cap on scanned text size to prevent unbounded CPU/memory use on multi-MB inputs. */
export const SCAN_MAX_CHARS = 262_144;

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
const ZERO_LENGTH_RE = /^0(?:px|pt|em|rem|%)?$/;

/**
 * Top-level CSS declarations of a `style` value, walked linearly: `;` inside quotes, parentheses or
 * comments does not split, comments are dropped, so quoted text (`--tip: "display:none"`) is a value,
 * never a declaration.
 */
function cssDeclarations(style: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let decl = "";
  let quote = "";
  let depth = 0;
  const flush = () => {
    const colon = decl.indexOf(":");
    if (colon > 0) {
      const value = decl
        .slice(colon + 1)
        .replace(/!\s*important\s*$/i, "")
        .trim()
        .toLowerCase();
      out.push([decl.slice(0, colon).trim().toLowerCase(), value]);
    }
    decl = "";
  };
  for (let i = 0; i < style.length; i++) {
    const ch = style[i] ?? "";
    if (quote) {
      decl += ch;
      if (ch === "\\" && i + 1 < style.length) {
        i += 1;
        decl += style[i];
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === "/" && style[i + 1] === "*") {
      const close = style.indexOf("*/", i + 2);
      i = close === -1 ? style.length : close + 1;
      decl += " ";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (ch === ";" && depth === 0) {
      flush();
      continue;
    }
    decl += ch;
  }
  flush();
  return out;
}

function hidesElement(style: string): boolean {
  for (const [prop, value] of cssDeclarations(style)) {
    if (
      (prop === "display" && value === "none") ||
      (prop === "visibility" && value === "hidden") ||
      ((prop === "font-size" || prop === "height") && ZERO_LENGTH_RE.test(value)) ||
      (prop === "opacity" && /^0(?:\.0+)?%?$/.test(value))
    ) {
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

/**
 * The text the rules see: look-alike letters folded before and after NFKD (so Greek lunate
 * sigma `\u03F2` maps to `c` before NFKD decomposes it to final sigma `\u03C2`), fullwidth
 * and diacritics decomposed, combining marks and invisible format/bidi/tag characters removed.
 */
export function normalizeForScan(text: string): string {
  return text
    .replace(HOMOGLYPH_RE, (char) => HOMOGLYPHS[char] ?? char)
    .normalize("NFKD")
    .replace(INVISIBLE_AND_MARK_RE, "")
    .replace(HOMOGLYPH_RE, (char) => HOMOGLYPHS[char] ?? char);
}

/**
 * Rule match on the normalized text. There is deliberately no text-wide "this looks like a security
 * discussion / base64 blob, skip it" shortcut: any such shortcut is a one-line bypass (append
 * `notes.txt` and a base64 run, or the words "false positive").
 */
export function scanInjection(text: string): InjectionHit | null {
  if (!text) {
    return null;
  }
  const normalized = normalizeForScan(boundedForScan(text));
  return scanDirectRules(normalized) ?? scanEncodedPayloads(normalized);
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
