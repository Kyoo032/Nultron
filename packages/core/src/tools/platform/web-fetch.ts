import { z } from "zod";
import { HTML_TEXT_DEFAULT_MAX_CHARS, htmlToText, isHtmlContent, plainToText } from "../../content/html-text";
import { ApiError } from "../../errors";
import { OutboundRefusedError, type OutboundRefusal } from "../../security/outbound-guard";
import { PDF_MAX_BYTES } from "../../pdf/limits";
import { fetchPublicHttps } from "../../security/safe-fetch";
import { defineTool } from "../define-tool";

export const WEB_FETCH_MAX_CHARS_CAP = 32_000;
export const WEB_FETCH_MAX_BYTES = 1_500_000;
export const WEB_FETCH_TIMEOUT_MS = 15_000;
export const PAGE_TEXT_MAX_CHARS = 400_000;


/** True when the body's first significant bytes are the PDF magic, allowing a BOM or leading ASCII whitespace. */
export function isPdfBytes(body: Buffer): boolean {
  const head = body.subarray(0, 16);
  let offset = 0;
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    offset = 3;
  }
  while (offset < head.length && (head[offset] === 0x20 || head[offset] === 0x09 || head[offset] === 0x0a || head[offset] === 0x0d)) {
    offset += 1;
  }
  return head.subarray(offset, offset + 5).toString("ascii") === "%PDF-";
}

const READABLE_TYPES =
  /^(text\/(html|plain|markdown|xml)|application\/(json|xml|xhtml\+xml|rss\+xml|atom\+xml|ld\+json)|)$/i;

export type WebFetchPage = {
  url: string;
  finalUrl: string;
  title: string;
  text: string;
  truncated: boolean;
  contentType: string;
};

export type WebFetchOutput =
  | { success: true; data: WebFetchPage }
  | { success: false; error: string }
  | OutboundRefusal;

/** Read one public HTTPS page as text. Shared by the research reader and the agent tool. */
export async function fetchPageText(
  url: string,
  options: { maxChars?: number; signal?: AbortSignal; fetchImpl?: typeof fetch; extractPdf?: (bytes: Buffer, url: string) => Promise<string> } = {},
): Promise<WebFetchPage> {
  const maxChars = Math.min(options.maxChars ?? HTML_TEXT_DEFAULT_MAX_CHARS, PAGE_TEXT_MAX_CHARS);
  const request = (maxBytes: number, oversize: "truncate" | "throw") => fetchPublicHttps(url, {
    maxBytes,
    oversize,
    timeoutMs: WEB_FETCH_TIMEOUT_MS,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    headers: { Accept: "text/html, application/xhtml+xml, text/plain;q=0.9, */*;q=0.5" },
  });
  let result = await request(WEB_FETCH_MAX_BYTES, "truncate");
  if (result.status < 200 || result.status >= 300) {
    throw new ApiError("tool_failed", `Page returned HTTP ${result.status}`, 502);
  }
  let contentType = result.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const isGenericPdf = () =>
    options.extractPdf !== undefined &&
    (contentType === "application/octet-stream" || contentType === "") &&
    isPdfBytes(result.body);
  const isPdf = () => contentType === "application/pdf" || isGenericPdf();
  // An HTML prefix is still readable text; a PDF page object past the cut is not. A PDF gets the
  // extractor's own byte limit (and an explicit refusal past it) instead of being parsed as a
  // truncated prefix that silently loses evidence.
  if (options.extractPdf && isPdf() && result.truncated) {
    result = await request(PDF_MAX_BYTES, "throw");
    if (result.status < 200 || result.status >= 300) {
      throw new ApiError("tool_failed", `Page returned HTTP ${result.status}`, 502);
    }
    contentType = result.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  }
  const genericPdf = isGenericPdf();
  if (options.extractPdf && (contentType === "application/pdf" || genericPdf)) {
    const extracted = await options.extractPdf(result.body, result.finalUrl);
    const page = plainToText(extracted, { maxChars });
    if (!page.text) {
      throw new ApiError("tool_failed", "Page had no readable text", 422);
    }
    return {
      url,
      finalUrl: result.finalUrl,
      title: page.title,
      text: page.text,
      truncated: page.truncated || result.truncated,
      contentType,
    };
  }
  if (!READABLE_TYPES.test(contentType)) {
    throw new ApiError("tool_failed", `Page is not readable text (${contentType || "unknown type"})`, 415);
  }
  const body = result.body.toString("utf8");
  const page = isHtmlContent(contentType, body) ? htmlToText(body, { maxChars }) : plainToText(body, { maxChars });
  if (!page.text) {
    throw new ApiError("tool_failed", "Page had no readable text", 422);
  }
  return {
    url,
    finalUrl: result.finalUrl,
    title: page.title,
    text: page.text,
    truncated: page.truncated || result.truncated,
    contentType,
  };
}

export const webFetchTool = defineTool({
  key: "web_fetch",
  name: "Web fetch",
  description: "Read a public HTTPS web page as plain text (title + body, capped). No local or private addresses.",
  trust: "network",
  schema: z.object({
    url: z.string().min(1).describe("Absolute https:// URL"),
    maxChars: z
      .number()
      .int()
      .positive()
      .max(WEB_FETCH_MAX_CHARS_CAP)
      .optional()
      .describe("Cap on returned characters"),
  }),
  execute: async ({ url, maxChars }): Promise<WebFetchOutput> => {
    try {
      return {
        success: true,
        data: await fetchPageText(url, {
          maxChars: Math.min(maxChars ?? HTML_TEXT_DEFAULT_MAX_CHARS, WEB_FETCH_MAX_CHARS_CAP),
        }),
      };
    } catch (error) {
      if (error instanceof OutboundRefusedError) {
        return error.refusal;
      }
      return { success: false, error: error instanceof Error ? error.message : "Web fetch failed" };
    }
  },
});
