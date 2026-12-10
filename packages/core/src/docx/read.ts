/**
 * readDocx: unzip a .docx, parse its XML parts, and produce an immutable DocxDocument with accepted and
 * original text views, revisions, comments, tables, defined terms, and stats.
 */
import type { Element } from "@xmldom/xmldom";
import JSZip from "jszip";
import { detectDefinedTerms, detectHeading, detectNumber } from "./paragraph-analysis";
import { type RawParagraph, anchorOf, readBody } from "./read-body";
import type { DocxComment, DocxDocument, DocxParagraph, DocxTable, ParagraphAnchor } from "./types";
import { attr, childElements, descendants, docxError, firstChild, localName, parseXml, textOf } from "./xml-utils";
import { DOCX_MAX_INFLATED_BYTES, DocxInflatedSizeError } from "./zip-limits";

const DOCUMENT_PART = "word/document.xml";
const COMMENTS_PART = "word/comments.xml";
const NUMBERING_PART = "word/numbering.xml";
const CORE_PART = "docProps/core.xml";
const COMMENT_PARAGRAPH_SEPARATOR = "\n";
const WHITESPACE_RE = /\s+/;

export type ReadDocxOptions = {
  /** Total inflated bytes allowed across the XML parts read from this package. */
  maxInflatedBytes?: number;
};

type InflationBudget = { used: number; maxBytes: number };

export async function readDocx(bytes: Uint8Array, opts: ReadDocxOptions = {}): Promise<DocxDocument> {
  const zip = await openZip(bytes);
  const budget = { used: 0, maxBytes: opts.maxInflatedBytes ?? DOCX_MAX_INFLATED_BYTES };
  const documentXml = await requiredPart(zip, DOCUMENT_PART, budget);
  const body = findBody(parseXml(documentXml, DOCUMENT_PART).documentElement);
  const validNumIds = readNumberingIds(await optionalPart(zip, NUMBERING_PART, budget));
  const raw = readBody(body, validNumIds);
  const paragraphs = raw.paragraphs.map((paragraph, index) => analyseParagraph(paragraph, index));
  const comments = readComments(await optionalPart(zip, COMMENTS_PART, budget), raw.commentRanges);
  const meta = readMeta(await optionalPart(zip, CORE_PART, budget));
  const definedTerms = paragraphs.flatMap((paragraph) => detectDefinedTerms(paragraph.text, paragraph.anchor));
  return {
    paragraphs,
    tables: raw.tables,
    revisions: raw.revisions,
    comments,
    definedTerms,
    meta,
    stats: {
      paragraphs: paragraphs.length,
      words: countWords(paragraphs, raw.tables),
      tables: raw.tables.length,
      insertions: raw.revisions.filter((revision) => revision.kind === "ins").length,
      deletions: raw.revisions.filter((revision) => revision.kind === "del").length,
      comments: comments.length,
    },
  };
}

async function openZip(bytes: Uint8Array): Promise<JSZip> {
  try {
    return await JSZip.loadAsync(bytes);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw docxError(`not a zip archive (${detail})`);
  }
}

async function requiredPart(zip: JSZip, name: string, budget: InflationBudget): Promise<string> {
  const part = await optionalPart(zip, name, budget);
  if (part === null) {
    throw docxError(`missing ${name}`);
  }
  return part;
}

type ZipPartStream = {
  on(event: "data", listener: (data: Uint8Array) => void): ZipPartStream;
  on(event: "error", listener: (error: Error) => void): ZipPartStream;
  on(event: "end", listener: () => void): ZipPartStream;
  pause(): ZipPartStream;
  resume(): ZipPartStream;
};

function partStream(file: JSZip.JSZipObject): ZipPartStream {
  return (file as unknown as { internalStream(type: "uint8array"): ZipPartStream }).internalStream("uint8array");
}

/**
 * Inflates one part in chunks and measures the bytes that actually come out. The archive's declared
 * uncompressed size is attacker-controlled, so crossing the budget pauses inflation and rejects immediately.
 */
async function inflatePart(file: JSZip.JSZipObject, name: string, budget: InflationBudget): Promise<string> {
  const stream = partStream(file);
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      stream.pause();
      reject(error);
    };
    stream
      .on("data", (data) => {
        if (settled) {
          return;
        }
        budget.used += data.byteLength;
        if (budget.used > budget.maxBytes) {
          fail(new DocxInflatedSizeError(budget.maxBytes));
          return;
        }
        chunks.push(decoder.decode(data, { stream: true }));
      })
      .on("error", (error) => fail(error instanceof Error ? error : docxError(`${name} could not be inflated`)))
      .on("end", () => {
        if (settled) {
          return;
        }
        settled = true;
        chunks.push(decoder.decode());
        resolve(chunks.join(""));
      })
      .resume();
  });
}

async function optionalPart(zip: JSZip, name: string, budget: InflationBudget): Promise<string | null> {
  const file = zip.file(name);
  return file ? inflatePart(file, name, budget) : null;
}

function findBody(root: Element | null): Element {
  const body = root && localName(root) === "document" ? firstChild(root, "body") : null;
  if (!body) {
    throw docxError(`${DOCUMENT_PART} has no w:document/w:body`);
  }
  return body;
}

/** Ids of w:num definitions; an empty set means numbering.xml is absent and any numId is accepted. */
function readNumberingIds(xml: string | null): ReadonlySet<string> {
  if (xml === null) {
    return new Set();
  }
  const root = parseXml(xml, NUMBERING_PART).documentElement;
  const ids = root ? descendants(root, "num").map((num) => attr(num, "numId")) : [];
  return new Set(ids.filter((id) => id !== ""));
}

function analyseParagraph(raw: RawParagraph, index: number): DocxParagraph {
  const number = detectNumber(raw.text);
  return {
    anchor: anchorOf(index),
    index,
    style: raw.style,
    number: number?.token ?? "",
    ...(raw.listLevel === undefined ? {} : { listLevel: raw.listLevel }),
    text: raw.text,
    originalText: raw.originalText,
    runs: raw.runs,
    isHeading: detectHeading(raw.text, raw.style, number),
  };
}

function readComments(
  xml: string | null,
  ranges: ReadonlyMap<string, readonly ParagraphAnchor[]>,
): readonly DocxComment[] {
  const root = xml === null ? null : parseXml(xml, COMMENTS_PART).documentElement;
  const declared = root ? descendants(root, "comment").map((comment) => commentFrom(comment, ranges)) : [];
  const declaredIds = new Set(declared.map((comment) => comment.id));
  const referencedOnly = [...ranges.entries()]
    .filter(([id]) => !declaredIds.has(id))
    .map(([id, paragraphs]) => ({ id, author: "", date: "", text: "", paragraphs }));
  return [...declared, ...referencedOnly];
}

function commentFrom(comment: Element, ranges: ReadonlyMap<string, readonly ParagraphAnchor[]>): DocxComment {
  const id = attr(comment, "id");
  const text = descendants(comment, "p")
    .map((paragraph) =>
      descendants(paragraph, "t")
        .map((run) => textOf(run))
        .join(""),
    )
    .join(COMMENT_PARAGRAPH_SEPARATOR);
  return { id, author: attr(comment, "author"), date: attr(comment, "date"), text, paragraphs: ranges.get(id) ?? [] };
}

function readMeta(xml: string | null): DocxDocument["meta"] {
  const root = xml === null ? null : parseXml(xml, CORE_PART).documentElement;
  const field = (name: string): string => {
    const element = root ? childElements(root).find((child) => localName(child) === name) : undefined;
    return element ? textOf(element).trim() : "";
  };
  return { title: field("title"), author: field("creator"), created: field("created"), modified: field("modified") };
}

function countWords(paragraphs: readonly DocxParagraph[], tables: readonly DocxTable[]): number {
  const texts = [...paragraphs.map((paragraph) => paragraph.text), ...tables.flatMap((table) => table.rows.flat())];
  return texts.reduce((total, text) => total + text.split(WHITESPACE_RE).filter((word) => word !== "").length, 0);
}
