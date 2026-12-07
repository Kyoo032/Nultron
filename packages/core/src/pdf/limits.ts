/** Caps enforced by local PDF extraction. Kept dependency-free so workers can read caps without loading pdfjs-dist. */
export const PDF_MAX_BYTES = 25 * 1024 * 1024;
export const PDF_TIMEOUT_MS = 20_000;
export const PDF_MAX_PAGES = 500;
/** Under this many trimmed characters a document is treated as a scan with no text layer. */
export const PDF_MIN_TEXT_CHARS = 20;
