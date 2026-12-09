import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HTML_TEXT_DEFAULT_MAX_CHARS, capText, collapseWhitespace, decodeEntities, htmlToText } from "./html-text";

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

function legacyDropBlocks(html: string): string {
  return DROP_BLOCKS.reduce(
    (out, tag) => out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "gi"), " "),
    html.replace(/<!--[\s\S]*?-->/g, " "),
  );
}

function legacyStrippedLength(fragment: string): number {
  return fragment.replace(/<[^>]+>/g, "").trim().length;
}

function legacyPickMainRegion(html: string): string {
  const candidates = ["main", "article"].flatMap((tag) =>
    [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, "gi"))].map((match) => match[1] ?? ""),
  );
  const best = candidates.reduce<string | null>(
    (winner, candidate) => (legacyStrippedLength(candidate) > legacyStrippedLength(winner ?? "") ? candidate : winner),
    null,
  );
  if (best && legacyStrippedLength(best) > 200) {
    return best;
  }
  const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i);
  return body?.[1] ?? html;
}

function legacyTitle(html: string): string {
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] ?? "";
  const heading = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i)?.[1] ?? "";
  const raw = title.trim() || heading.replace(/<[^>]+>/g, "").trim();
  return decodeEntities(raw).replace(/\s+/g, " ").trim();
}

function legacyTagsToText(fragment: string): string {
  const blockRe = new RegExp(`<\\/?(?:${BLOCK_TAGS.join("|")})\\b[^>]*>`, "gi");
  return fragment.replace(blockRe, "\n").replace(/<[^>]+>/g, " ");
}

function legacyHtmlToText(html: string) {
  const title = legacyTitle(html);
  const region = legacyPickMainRegion(legacyDropBlocks(html));
  const text = collapseWhitespace(decodeEntities(legacyTagsToText(region)));
  return { title, ...capText(text, HTML_TEXT_DEFAULT_MAX_CHARS) };
}

const token = fc.constantFrom(
  "text",
  " ",
  "\n",
  "&amp;",
  "<",
  ">",
  "<>",
  "<p>",
  "</p>",
  "<div class=x>",
  "</div>",
  "<br>",
  "<script>",
  "</script>",
  "</script >",
  "<script ",
  "<scriptx>",
  "<SCRIPT>bad</SCRIPT>",
  "<style>",
  "</style>",
  "<main>",
  "</main>",
  "<article>",
  "</article>",
  "<body>",
  "</body>",
  "<title>T</title>",
  "<h1>H</h1>",
  "<!--",
  "-->",
  "<!-- hidden -->",
);

describe("htmlToText parser properties", () => {
  it("matches the legacy extraction oracle on bounded hostile markup", () => {
    fc.assert(
      fc.property(fc.array(token, { minLength: 0, maxLength: 18 }), (tokens) => {
        const html = tokens.join("");
        expect(htmlToText(html)).toEqual(legacyHtmlToText(html));
      }),
      { numRuns: 500 },
    );
  });

  it("keeps output capped and deterministic", () => {
    fc.assert(
      fc.property(fc.array(token, { minLength: 0, maxLength: 24 }), (tokens) => {
        const html = tokens.join("");
        const first = htmlToText(html);
        expect(first).toEqual(htmlToText(html));
        expect(first.text.length).toBeLessThanOrEqual(HTML_TEXT_DEFAULT_MAX_CHARS + "\n[truncated]".length);
        expect(first.truncated).toBe(first.text.endsWith("[truncated]"));
      }),
      { numRuns: 300 },
    );
  });
});
