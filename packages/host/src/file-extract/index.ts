/**
 * One shared, LOCAL file → Markdown / text pipeline.
 *
 * Every uploaded document — spreadsheet, report, deck, ebook — becomes the same four things: the
 * Markdown the converter produced, that Markdown as plain text, the tables inside it as rows, and a
 * little metadata. Knowledge indexes the text; Finance treats each table as a selectable sheet and
 * the prose as figures that were only ever written in sentences.
 *
 * PRIVACY. Nothing here reaches the network, ever. The converter runs in-process on this machine,
 * `file-extract/anydoc.ts` never passes it an options object (so hosted OCR cannot be reached) and
 * never reads a `FIRECRAWL_*` variable, and a scanned PDF is refused locally with `needs_ocr`
 * instead of being sent anywhere. `privacy.test.ts` proves the sockets stay shut for every format,
 * including that refusal; `no-hosted-ocr.test.ts` greps the repository so it stays that way.
 */
import { log } from "../log";
import { ParseChildUnavailableError, parseFileInChild } from "./child-parse";
import { extractDetail } from "./errors";
import {
  type ExtractFileInput,
  type ExtractFileOptions,
  type ExtractedFile,
  extractFileInProcess,
  requireReadableSize,
} from "./in-process";
import { FILE_EXTRACT_MAX_BYTES, FILE_EXTRACT_TIMEOUT_MS } from "./limits";
import { nativeGate } from "./native-gate";

export type { ExtractedTable } from "./markdown-tables";
export type { AnydocFormat, AnydocLoader, AnydocModule } from "./anydoc";
export type { FallbackExtractors, FallbackResult } from "./fallback";
export { FileExtractError, FILE_EXTRACT_COPY } from "./errors";
export type { FileExtractErrorCode } from "./errors";
export { markdownToText, parseMarkdownTables } from "./markdown-tables";
export { detectFormat, extensionOf } from "./detect";
export * from "./limits";
export {
  extractFileInProcess,
  type ExtractFileInput,
  type ExtractFileOptions,
  type ExtractedFile,
  type FileExtractEngine,
  type FileExtractMeta,
} from "./in-process";

/**
 * Read one local file into Markdown, text and tables.
 *
 * Throws {@link FileExtractError} and nothing else: `empty` / `too_large` before a byte is parsed,
 * `unsupported` or `format_mismatch` when the name and the bytes do not agree, `needs_ocr` for a
 * scan, `timeout` past the deadline, and `malformed` / `encrypted` / `resource_limit` /
 * `missing_part` for the ways a document can be unreadable.
 *
 * ISOLATION (F7a): the parse runs in a killable child process (`child-parse.ts`) under the same
 * `--permission` posture as the code sandbox, and the deadline SIGKILLs it — a converter that
 * ignores its deadline can no longer hold the host's libuv pool, and a crash in a native parser
 * costs a disposable process. When no child can even boot (a platform without the TypeScript
 * loader), the call degrades to {@link extractFileInProcess} and the choice is logged once.
 */
export async function extractFile(input: ExtractFileInput, options: ExtractFileOptions = {}): Promise<ExtractedFile> {
  const maxBytes = options.maxBytes ?? FILE_EXTRACT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? FILE_EXTRACT_TIMEOUT_MS;
  requireReadableSize(input.bytes, maxBytes);
  // Test seams imply an in-process run: nothing injected can cross into the child.
  if (options.loadAnydoc || options.fallback || options.inProcess) {
    return extractFileInProcess(input, options);
  }
  const gate = options.nativeGate ?? nativeGate;
  try {
    // The gate deadline is a backstop only: the child's own timer (`timeoutMs`) kills the process
    // first, so a timed-out parse frees its slot only after the dead child has settled. Without the
    // margin the slot would be handed back while a parser is still running.
    return await gate.run(
      () => parseFileInChild({ bytes: input.bytes, filename: input.filename, timeoutMs }),
      timeoutMs + 30_000,
    );
  } catch (error) {
    if (error instanceof ParseChildUnavailableError) {
      log.warn("file_extract_child_unavailable", { detail: extractDetail(error) });
      return extractFileInProcess(input, options);
    }
    throw error;
  }
}
