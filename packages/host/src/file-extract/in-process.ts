/**
 * In-process file → Markdown pipeline loaded by the isolated parse child (`parse-worker.ts`) and
 * re-exported by `file-extract/index.ts`.
 *
 * Kept free of `@agentforge/core` barrel imports, child-spawning glue, and eager fallback parsers
 * (`pdfjs-dist`, `xlsx`, `jszip`) so every disposable parse child boots fast under `tsx/esm`
 * without `TSX_DISABLE_CACHE=1` recompiling unrelated modules on each document.
 */
import { ApiError } from "@agentforge/core/errors";
import { log } from "../log";
import { type AnydocFormat, type AnydocLoader, type AnydocModule, loadAnydoc, toMarkdownUnderDeadline } from "./anydoc";
import { detectFormat } from "./detect";
import { FileExtractError, extractDetail, fileExtractErrorFrom } from "./errors";
import type { FallbackExtractors } from "./fallback";
import {
  FILE_EXTRACT_MAX_BYTES,
  FILE_EXTRACT_MAX_MARKDOWN_CHARS,
  FILE_EXTRACT_MAX_TABLES,
  FILE_EXTRACT_TIMEOUT_MS,
} from "./limits";
import { type ExtractedTable, markdownToText, parseMarkdownTables } from "./markdown-tables";
import type { NativeGate } from "./native-gate";

/** Which reader produced the result: the native converter, or the extractors that predate it. */
export type FileExtractEngine = "anydoc" | "fallback";

export type FileExtractMeta = {
  /** Pages, when the reader knew how many. The converter does not report a page count. */
  readonly pages?: number;
  /** Sheets or table-bearing sections, for the formats where that is a meaningful count. */
  readonly sheets?: number;
  /** True when the Markdown was cut at {@link FILE_EXTRACT_MAX_MARKDOWN_CHARS}. */
  readonly truncated: boolean;
  /** Size of the input, as received. */
  readonly bytes: number;
  readonly engine: FileExtractEngine;
};

export type ExtractedFile = {
  readonly format: AnydocFormat;
  readonly markdown: string;
  readonly text: string;
  readonly tables: ExtractedTable[];
  readonly meta: FileExtractMeta;
};

export type ExtractFileInput = {
  readonly bytes: Uint8Array;
  readonly filename: string;
  /** Advisory only. The format is decided by the extension and the bytes, never by a header. */
  readonly mime?: string;
};

export type ExtractFileOptions = {
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
  /** Test seam: a loader that throws stands in for a platform with no native binding. */
  readonly loadAnydoc?: AnydocLoader;
  /** Test seam: the extractors used when the binding is missing. */
  readonly fallback?: FallbackExtractors;
  /** Test seam: the gate that holds a native conversion's slot (`native-gate.ts`). */
  readonly nativeGate?: NativeGate;
  /** Test seam: parse in this process instead of the isolated child. */
  readonly inProcess?: boolean;
};

const PAGE_MARKER = /<!-- page \d+ -->/g;
/** Formats whose tables are sheets, so `meta.sheets` is a count worth reporting. */
const SHEET_FORMATS = new Set<AnydocFormat>(["xlsx", "ods", "csv"]);

export function requireReadableSize(bytes: Uint8Array, maxBytes: number): void {
  if (bytes.byteLength === 0) {
    throw new FileExtractError("empty");
  }
  if (bytes.byteLength > maxBytes) {
    throw new FileExtractError("too_large");
  }
}

/** Cut on a line boundary so the last row of a table is never half a row. */
function capMarkdown(markdown: string): { readonly markdown: string; readonly truncated: boolean } {
  if (markdown.length <= FILE_EXTRACT_MAX_MARKDOWN_CHARS) {
    return { markdown, truncated: false };
  }
  const cut = markdown.slice(0, FILE_EXTRACT_MAX_MARKDOWN_CHARS);
  const lastBreak = cut.lastIndexOf("\n");
  return { markdown: lastBreak > 0 ? cut.slice(0, lastBreak) : cut, truncated: true };
}

function sheetCount(format: AnydocFormat, tables: ReadonlyArray<ExtractedTable>): number | undefined {
  return SHEET_FORMATS.has(format) ? tables.length : undefined;
}

/** The binding, or null when this platform has none. A failure is logged once and never rethrown. */
function tryLoad(loader: AnydocLoader): AnydocModule | null {
  try {
    return loader();
  } catch (error) {
    log.warn("file_extract_native_converter_unavailable", { detail: extractDetail(error) });
    return null;
  }
}

async function viaAnydoc(
  anydoc: AnydocModule,
  format: AnydocFormat,
  bytes: Uint8Array,
  timeoutMs: number,
  gate?: NativeGate,
): Promise<ExtractedFile> {
  const raw = await toMarkdownUnderDeadline(anydoc, bytes, format, timeoutMs, gate).catch((error: unknown) => {
    // A refusal for being busy is the host's answer (429), not a statement about the file.
    throw error instanceof ApiError ? error : fileExtractErrorFrom(error);
  });
  const { markdown, truncated } = capMarkdown(raw);
  const tables = parseMarkdownTables(markdown).slice(0, FILE_EXTRACT_MAX_TABLES);
  return {
    format,
    markdown,
    text: markdownToText(markdown),
    tables,
    meta: { truncated, bytes: bytes.byteLength, engine: "anydoc", sheets: sheetCount(format, tables) },
  };
}

async function viaFallback(
  format: AnydocFormat,
  input: ExtractFileInput,
  extractors: FallbackExtractors | undefined,
  timeoutMs: number,
): Promise<ExtractedFile> {
  // Lazy-loaded so the heavy JS fallback parsers (pdfjs-dist, xlsx, jszip) are never compiled
  // or evaluated when the native @firecrawl/anydoc binding handles the conversion.
  const fallbackMod = await import("./fallback");
  if (!fallbackMod.hasFallback(format)) {
    throw new FileExtractError("unsupported");
  }
  const { text, tables } = await fallbackMod
    .runFallback(extractors ?? fallbackMod.DEFAULT_FALLBACK, format, input.bytes, input.filename, timeoutMs)
    .catch((error: unknown) => {
      throw fileExtractErrorFrom(error);
    });
  const pages = format === "pdf" ? (text.match(PAGE_MARKER)?.length ?? undefined) : undefined;
  return {
    format,
    // The fallback extractors produce text, not Markdown; the text is the honest answer for both.
    markdown: text,
    text,
    tables: [...tables],
    meta: {
      truncated: false,
      bytes: input.bytes.byteLength,
      engine: "fallback",
      sheets: sheetCount(format, tables),
      ...(pages === undefined ? {} : { pages }),
    },
  };
}

/**
 * The whole pipeline, in this process: detect, convert, cap, tabulate.
 *
 * This is what the parse child runs (`parse-worker.ts` calls exactly this), and it is also the path
 * `extractFile` takes when a caller injects one of its seams — a fake loader, fake extractors or a
 * test gate cannot cross an IPC boundary, so those calls stay in-process by definition.
 */
export async function extractFileInProcess(
  input: ExtractFileInput,
  options: ExtractFileOptions = {},
): Promise<ExtractedFile> {
  const maxBytes = options.maxBytes ?? FILE_EXTRACT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? FILE_EXTRACT_TIMEOUT_MS;
  requireReadableSize(input.bytes, maxBytes);
  const anydoc = tryLoad(options.loadAnydoc ?? loadAnydoc);
  const format = detectFormat(input.filename, input.bytes, anydoc);
  if (anydoc === null) {
    return viaFallback(format, input, options.fallback, timeoutMs);
  }
  return viaAnydoc(anydoc, format, input.bytes, timeoutMs, options.nativeGate);
}
