/**
 * Readability-lite: turn an HTML page into plain text for the research reader
 * and Knowledge Base ingestion. No DOM, no dependencies; deterministic caps.
 */

export const HTML_TEXT_DEFAULT_MAX_CHARS = 8_000;
export const TRUNCATION_MARKER = "[truncated]";

const DROP_BLOCKS = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
  "nav",
  "footer",
  "header",
  "aside",
  "form",
];
const BLOCK_TAGS = [
  "p",
  "div",
  "section",
  "article",
  "main",
  "li",
  "ul",
  "ol",
  "table",
  "tr",
  "blockquote",
  "pre",
  "br",
  "hr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "dd",
  "dt",
  "figcaption",
];

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  copy: "©",
};

export type HtmlTextResult = {
  title: string;
  text: string;
  truncated: boolean;
};

const MAX_CODE_POINT = 0x10ffff;

function codePointOrNull(code: number): string | null {
  const surrogate = code >= 0xd800 && code <= 0xdfff;
  return Number.isFinite(code) && code >= 0 && code <= MAX_CODE_POINT && !surrogate ? String.fromCodePoint(code) : null;
}

export function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      return codePointOrNull(Number.parseInt(entity.slice(2), 16)) ?? match;
    }
    if (entity.startsWith("#")) {
      return codePointOrNull(Number.parseInt(entity.slice(1), 10)) ?? match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

type TagRange = {
  start: number;
  end: number;
};

const tagSearchCache = new Map<string, RegExp>();

function tagSearch(tag: string, closing: boolean): RegExp {
  const key = `${closing ? "/" : ""}${tag}`;
  let re = tagSearchCache.get(key);
  if (!re) {
    re = new RegExp(closing ? `</${tag}` : `<${tag}`, "gi");
    tagSearchCache.set(key, re);
  }
  return re;
}

function findTagStart(html: string, tag: string, fromIndex: number, closing = false): number {
  const re = tagSearch(tag, closing);
  re.lastIndex = fromIndex;
  return re.exec(html)?.index ?? -1;
}

function isWordChar(char: string | undefined): boolean {
  if (!char) {
    return false;
  }
  const code = char.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isRegexWhitespace(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char);
}

function findOpeningTag(html: string, tag: string, fromIndex: number): TagRange | null {
  let searchFrom = fromIndex;
  for (;;) {
    const start = findTagStart(html, tag, searchFrom);
    if (start === -1) {
      return null;
    }
    const nameEnd = start + 1 + tag.length;
    if (isWordChar(html[nameEnd])) {
      searchFrom = start + 1;
      continue;
    }
    const closeBracket = html.indexOf(">", nameEnd);
    if (closeBracket === -1) {
      return null;
    }
    return { start, end: closeBracket + 1 };
  }
}

function findClosingTag(html: string, tag: string, fromIndex: number): TagRange | null {
  let searchFrom = fromIndex;
  for (;;) {
    const start = findTagStart(html, tag, searchFrom, true);
    if (start === -1) {
      return null;
    }
    let cursor = start + 2 + tag.length;
    while (isRegexWhitespace(html[cursor])) {
      cursor += 1;
    }
    if (html[cursor] === ">") {
      return { start, end: cursor + 1 };
    }
    searchFrom = start + 1;
  }
}

function findPairedTag(html: string, tag: string, fromIndex: number) {
  const opening = findOpeningTag(html, tag, fromIndex);
  if (!opening) {
    return null;
  }
  const closing = findClosingTag(html, tag, opening.end);
  if (!closing) {
    return null;
  }
  return { opening, closing };
}

function firstPairedContent(html: string, tag: string): string | null {
  const pair = findPairedTag(html, tag, 0);
  return pair ? html.slice(pair.opening.end, pair.closing.start) : null;
}

function pairedContents(html: string, tag: string): string[] {
  const contents: string[] = [];
  let scanFrom = 0;
  for (;;) {
    const pair = findPairedTag(html, tag, scanFrom);
    if (!pair) {
      return contents;
    }
    contents.push(html.slice(pair.opening.end, pair.closing.start));
    scanFrom = pair.closing.end;
  }
}

function replacePairedTags(html: string, tag: string): string {
  const parts: string[] = [];
  let copiedThrough = 0;
  let scanFrom = 0;
  let changed = false;
  for (;;) {
    const pair = findPairedTag(html, tag, scanFrom);
    if (!pair) {
      break;
    }
    changed = true;
    parts.push(html.slice(copiedThrough, pair.opening.start), " ");
    copiedThrough = pair.closing.end;
    scanFrom = pair.closing.end;
  }
  if (!changed) {
    return html;
  }
  parts.push(html.slice(copiedThrough));
  return parts.join("");
}

function removeComments(html: string): string {
  const parts: string[] = [];
  let copiedThrough = 0;
  let scanFrom = 0;
  let changed = false;
  for (;;) {
    const start = html.indexOf("<!--", scanFrom);
    if (start === -1) {
      break;
    }
    const end = html.indexOf("-->", start + 4);
    if (end === -1) {
      break;
    }
    changed = true;
    parts.push(html.slice(copiedThrough, start), " ");
    copiedThrough = end + 3;
    scanFrom = copiedThrough;
  }
  if (!changed) {
    return html;
  }
  parts.push(html.slice(copiedThrough));
  return parts.join("");
}

function dropBlocks(html: string): string {
  return DROP_BLOCKS.reduce((out, tag) => replacePairedTags(out, tag), removeComments(html));
}

const MAIN_REGION_MIN_CHARS = 200;

/** Linear equivalent of the legacy `<[^>]+>` stripper, including its treatment of `<>`. */
function stripTagLikeMarkup(fragment: string, replacement = ""): string {
  const parts: string[] = [];
  let copiedThrough = 0;
  let scanFrom = 0;
  let changed = false;
  for (;;) {
    const start = fragment.indexOf("<", scanFrom);
    if (start === -1) {
      break;
    }
    const end = fragment.indexOf(">", start + 1);
    if (end === -1) {
      break;
    }
    if (end > start + 1) {
      changed = true;
      parts.push(fragment.slice(copiedThrough, start), replacement);
      copiedThrough = end + 1;
      scanFrom = copiedThrough;
    } else {
      scanFrom = start + 1;
    }
  }
  if (!changed) {
    return fragment;
  }
  parts.push(fragment.slice(copiedThrough));
  return parts.join("");
}

function strippedLength(fragment: string): number {
  return stripTagLikeMarkup(fragment).trim().length;
}

/** Prefer the largest main content container when the page marks one (teaser cards also use <article>). */
function pickMainRegion(html: string): string {
  const candidates = ["main", "article"].flatMap((tag) => pairedContents(html, tag));
  const best = candidates.reduce<string | null>(
    (winner, candidate) => (strippedLength(candidate) > strippedLength(winner ?? "") ? candidate : winner),
    null,
  );
  if (best && strippedLength(best) > MAIN_REGION_MIN_CHARS) {
    return best;
  }
  return firstPairedContent(html, "body") ?? html;
}

export function extractHtmlTitle(html: string): string {
  const title = firstPairedContent(html, "title") ?? "";
  const heading = firstPairedContent(html, "h1") ?? "";
  const raw = title.trim() || stripTagLikeMarkup(heading).trim();
  return decodeEntities(raw).replace(/\s+/g, " ").trim();
}

const BLOCK_TAG_START_RE = new RegExp(String.raw`</?(?:${BLOCK_TAGS.join("|")})\b`, "iy");

function replaceBlockTags(fragment: string): string {
  const parts: string[] = [];
  let copiedThrough = 0;
  let scanFrom = 0;
  let changed = false;
  for (;;) {
    const start = fragment.indexOf("<", scanFrom);
    if (start === -1) {
      break;
    }
    BLOCK_TAG_START_RE.lastIndex = start;
    if (!BLOCK_TAG_START_RE.test(fragment)) {
      scanFrom = start + 1;
      continue;
    }
    const end = fragment.indexOf(">", BLOCK_TAG_START_RE.lastIndex);
    if (end === -1) {
      break;
    }
    changed = true;
    parts.push(fragment.slice(copiedThrough, start), "\n");
    copiedThrough = end + 1;
    scanFrom = copiedThrough;
  }
  if (!changed) {
    return fragment;
  }
  parts.push(fragment.slice(copiedThrough));
  return parts.join("");
}

function tagsToText(fragment: string): string {
  return stripTagLikeMarkup(replaceBlockTags(fragment), " ");
}

export function collapseWhitespace(text: string): string {
  return text
    .replace(/\r/g, "")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function capText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const cut = text.slice(0, maxChars);
  const lastBreak = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(". "));
  const clean = lastBreak > maxChars * 0.6 ? cut.slice(0, lastBreak + 1) : cut;
  return { text: `${clean.trimEnd()}\n${TRUNCATION_MARKER}`, truncated: true };
}

export function htmlToText(html: string, options: { maxChars?: number } = {}): HtmlTextResult {
  const maxChars = options.maxChars ?? HTML_TEXT_DEFAULT_MAX_CHARS;
  const title = extractHtmlTitle(html);
  const region = pickMainRegion(dropBlocks(html));
  const text = collapseWhitespace(decodeEntities(tagsToText(region)));
  const capped = capText(text, maxChars);
  return { title, text: capped.text, truncated: capped.truncated };
}

/** Plain text / Markdown / JSON bodies: no tag stripping, same cap. */
export function plainToText(body: string, options: { maxChars?: number } = {}): HtmlTextResult {
  const capped = capText(collapseWhitespace(body), options.maxChars ?? HTML_TEXT_DEFAULT_MAX_CHARS);
  return { title: "", text: capped.text, truncated: capped.truncated };
}

/** HTML by header, or by markup when the server mislabels it as plain text (or sends no type). */
export function isHtmlContent(contentType: string, body: string): boolean {
  if (/text\/html|application\/xhtml/i.test(contentType)) {
    return true;
  }
  if (contentType && !/^text\/plain\b/i.test(contentType)) {
    return false;
  }
  return /<!doctype html|<html\b|<body\b|<div\b|<p\b/i.test(body.slice(0, 2_000));
}
