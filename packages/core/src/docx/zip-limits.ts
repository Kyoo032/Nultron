import JSZip from "jszip";
import { docxError } from "./xml-utils";

/** Inflated bytes a .docx may produce across the XML parts the reader needs before it is refused. */
export const DOCX_MAX_INFLATED_BYTES = 100 * 1024 * 1024;

/** Raised when the measured inflated XML bytes cross the cap, regardless of what the archive declared. */
export class DocxInflatedSizeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`docx: inflated XML exceeds ${maxBytes} bytes`);
    this.name = "DocxInflatedSizeError";
    this.maxBytes = maxBytes;
  }
}

type DeferredData = { uncompressedSize?: unknown };

function declaredSize(file: unknown): number {
  const data = (file as { _data?: DeferredData } | undefined)?._data;
  const size = data?.uncompressedSize;
  return typeof size === "number" && Number.isFinite(size) && size > 0 ? size : 0;
}

/**
 * Total uncompressed size the archive claims, in bytes. Throws the shared docx error when the bytes
 * are not a readable zip at all, so the caller keeps its single "damaged file" path.
 */
export async function declaredInflatedBytes(bytes: Uint8Array): Promise<number> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw docxError(`not a zip archive (${detail})`);
  }
  return Object.values(zip.files).reduce((total, file) => total + declaredSize(file), 0);
}
