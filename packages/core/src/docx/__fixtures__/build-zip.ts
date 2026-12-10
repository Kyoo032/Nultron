/**
 * Test-only zip builders. Small archives are built with JSZip and header rewriting; the large lying-header
 * bomb is hand-built while streaming repeated bytes through deflate, so constructing it never needs the
 * hundreds of megabytes it inflates to.
 */
import { once } from "node:events";
import { crc32, createDeflateRaw } from "node:zlib";
import JSZip from "jszip";

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
/** Byte offset of the uncompressed-size field inside each header kind. */
const LOCAL_SIZE_OFFSET = 22;
const CENTRAL_SIZE_OFFSET = 24;

export type ZipEntry = { name: string; body: string };

/** A minimal but valid archive; `docxLikeEntries()` gives it the shape `readDocx` expects. */
export async function buildZip(entries: readonly ZipEntry[]): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const entry of entries) {
    zip.file(entry.name, entry.body);
  }
  return zip.generateAsync({ type: "uint8array" });
}

/** Rewrites every header's uncompressed-size field so the archive *claims* `declaredBytes` per entry. */
export function forgeUncompressedSize(bytes: Uint8Array, declaredBytes: number): Uint8Array {
  const out = Uint8Array.from(bytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let i = 0; i + 4 <= out.length; i += 1) {
    const signature = view.getUint32(i, true);
    const offset =
      signature === LOCAL_HEADER ? LOCAL_SIZE_OFFSET : signature === CENTRAL_HEADER ? CENTRAL_SIZE_OFFSET : -1;
    if (offset >= 0 && i + offset + 4 <= out.length) {
      view.setUint32(i + offset, declaredBytes, true);
    }
  }
  return out;
}

/** A zip that looks like a .docx but declares `declaredBytes` of inflated XML per entry. */
export async function buildZipBomb(declaredBytes: number): Promise<Uint8Array> {
  const zip = await buildZip([
    { name: "[Content_Types].xml", body: "<Types/>" },
    { name: "word/document.xml", body: "<w:document/>" },
  ]);
  return forgeUncompressedSize(zip, declaredBytes);
}

function u16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value);
  return out;
}

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value >>> 0);
  return out;
}

async function deflateDocument(
  inflatedBytes: number,
): Promise<{ compressed: Buffer; crc: number; size: number }> {
  const encoder = new TextEncoder();
  const prefix = encoder.encode(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>',
  );
  const suffix = encoder.encode("</w:t></w:r></w:p></w:body></w:document>");
  if (inflatedBytes < prefix.byteLength + suffix.byteLength) {
    throw new Error("inflatedBytes is smaller than the fixture document frame");
  }

  const deflate = createDeflateRaw({ level: 9 });
  const compressedChunks: Buffer[] = [];
  const finished = new Promise<void>((resolve, reject) => {
    deflate.on("data", (chunk: Buffer) => compressedChunks.push(chunk));
    deflate.on("end", resolve);
    deflate.on("error", reject);
  });

  let crc = 0;
  let size = 0;
  const write = async (piece: Uint8Array): Promise<void> => {
    crc = crc32(piece, crc);
    size += piece.byteLength;
    if (!deflate.write(piece)) {
      await once(deflate, "drain");
    }
  };

  await write(prefix);
  let remaining = inflatedBytes - prefix.byteLength - suffix.byteLength;
  const fill = new Uint8Array(1024 * 1024).fill(120);
  while (remaining > 0) {
    const piece = fill.subarray(0, Math.min(fill.byteLength, remaining));
    await write(piece);
    remaining -= piece.byteLength;
  }
  await write(suffix);
  deflate.end();
  await finished;
  return { compressed: Buffer.concat(compressedChunks), crc, size };
}

/** Writes one deflated zip entry whose local and central headers declare `declaredBytes`, not the truth. */
function lyingZipEntry(
  name: string,
  compressed: Buffer,
  crc: number,
  actualBytes: number,
  declaredBytes: number,
): Uint8Array {
  const encodedName = Buffer.from(name, "utf8");
  const shared = [
    u16(20),
    u16(0x0800),
    u16(8),
    u16(0),
    u16(0),
    u32(crc),
    u32(compressed.byteLength),
    u32(declaredBytes),
  ];
  const local = Buffer.concat([
    u32(0x04034b50),
    ...shared,
    u16(encodedName.byteLength),
    u16(0),
    encodedName,
    compressed,
  ]);
  const central = Buffer.concat([
    u32(0x02014b50),
    u16(20),
    ...shared,
    u16(encodedName.byteLength),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(0),
    encodedName,
  ]);
  const end = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(1),
    u16(1),
    u32(central.byteLength),
    u32(local.byteLength),
    u16(0),
  ]);
  if (actualBytes <= declaredBytes) {
    throw new Error("fixture must inflate beyond its declared size");
  }
  return new Uint8Array(Buffer.concat([local, central, end]));
}

/**
 * A valid deflated document part whose zip headers claim `declaredBytes` while the stream really inflates
 * to `inflatedBytes`. The payload is valid WordprocessingML, so only the size gate stops it.
 */
export async function buildLyingHeaderDocx(
  inflatedBytes = 500 * 1024 * 1024,
  declaredBytes = 1024,
): Promise<Uint8Array> {
  const deflated = await deflateDocument(inflatedBytes);
  return lyingZipEntry("word/document.xml", deflated.compressed, deflated.crc, deflated.size, declaredBytes);
}
