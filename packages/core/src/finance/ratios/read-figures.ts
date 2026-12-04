/**
 * The figures text back into statement rows, in code, before any model is asked anything.
 *
 * The spreadsheet importer has already done the hard part: it keeps the period columns on the
 * header line, prefixes each row with the section it was printed under, and tags the rows that are
 * totals. Reading that back is arithmetic, not judgement — so it is done here, deterministically,
 * and the model is left with the one job it is actually better at: naming a bucket for a label the
 * dictionary has never seen.
 *
 * What this refuses to do is as important as what it does. It never sums a row. It never crosses a
 * period. It keeps every sign exactly as the sheet wrote it, because whether `Harga Pokok Penjualan`
 * is negative is the sheet's statement and not ours. And it carries the `[subtotal]` tag through, so
 * the caller can drop totals rather than silently adding a company's assets to itself.
 */
import {
  DERIVED_TAG,
  financePeriodHeaders,
  isPeriodLabel,
  isScopedCurrencyNote,
  parseDenominationStatement,
  parseFunctionalCurrencyStatement,
} from "../import-table";
import { labeledAmountLines } from "../plain-sentences";
import { readImportedLabel, type RatioRowInput } from "./classify";

/** Cells on one line of the wide figures text are joined by this, exactly as the importer writes it. */
const CELL_SEPARATOR = " | ";
const SHEET_LINE = /^Sheet:\s*/;
const NOTE_LINE = /^(Note|Catatan|Ledger):/i;
const NARROW_LINE = /^(.*?)\s*:\s*([^:]+)$/;
/** `Beban Sewa (Jan): 12000000` — a narrow row that carries its own period in brackets. */
const NARROW_PERIOD = /^(.*?)\s*\(([^()]*)\)\s*$/;
const CURRENCY_PREFIX = /^(rp|idr|usd|eur|gbp|sgd|\$|€|£)\s*/i;
const WRAPPED = /^\((.*)\)$/;
const PLAIN = /^[-+]?\d+$/;
const ID_GROUPED = /^[-+]?\d{1,3}(?:\.\d{3})+(?:,\d+)?$/;
const EN_GROUPED = /^[-+]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
const DECIMAL = /^[-+]?\d+[.,]\d+$/;

/** One cell as a number, or null when it is not one. Brackets mean negative, the way a sheet means it. */
export function readRatioAmount(cell: string): number | null {
  const text = cell.trim();
  const wrapped = WRAPPED.exec(text);
  const inner = (wrapped ? (wrapped[1] ?? "") : text).replace(CURRENCY_PREFIX, "").replace(/\s/g, "").trim();
  const magnitude = readMagnitude(inner);
  return magnitude === null ? null : wrapped ? -magnitude : magnitude;
}

function readMagnitude(inner: string): number | null {
  if (PLAIN.test(inner)) {
    return Number(inner);
  }
  if (ID_GROUPED.test(inner)) {
    return Number(inner.split(".").join("").replace(",", "."));
  }
  if (EN_GROUPED.test(inner)) {
    return Number(inner.split(",").join(""));
  }
  if (DECIMAL.test(inner)) {
    return Number(inner.replace(",", "."));
  }
  return null;
}

export type ReadRatioRows = {
  readonly rows: readonly RatioRowInput[];
  readonly periods: readonly string[];
  /** The rows the importer tagged as totals. Kept apart so a caller can show them without adding them. */
  readonly subtotals: readonly RatioRowInput[];
  readonly currency: string;
};

type Header = { readonly labelAt: number; readonly columns: readonly { index: number; period: string }[] };

/** A line is a header only when every cell beside the label names a period. A data row never does. */
function readHeader(cells: readonly string[]): Header | null {
  const periods = financePeriodHeaders(cells);
  if (periods.length === 0) {
    return null;
  }
  const others = cells.filter((_cell, index) => !periods.some((period) => period.index === index));
  if (others.some((cell) => cell.trim() !== "" && isPeriodLabel(cell))) {
    return null;
  }
  const labelAt = cells.findIndex((_cell, index) => !periods.some((period) => period.index === index));
  return {
    labelAt: Math.max(labelAt, 0),
    columns: periods.map((period) => ({ index: period.index, period: period.period })),
  };
}

function wideRows(cells: readonly string[], header: Header, currency: string): RatioRowInput[] {
  const read = readImportedLabel(cells[header.labelAt] ?? "");
  if (read.label === "") {
    return [];
  }
  return header.columns.flatMap((column) => {
    const amount = readRatioAmount(cells[column.index] ?? "");
    return amount === null
      ? []
      : [{ label: read.label, section: read.section, derived: read.derived, period: column.period, amount, currency }];
  });
}

function narrowRow(line: string, currency: string): RatioRowInput[] {
  const match = NARROW_LINE.exec(line);
  const amount = readRatioAmount(match?.[2] ?? "");
  if (!match || amount === null) {
    return [];
  }
  const withPeriod = NARROW_PERIOD.exec((match[1] ?? "").trim());
  const read = readImportedLabel(withPeriod ? (withPeriod[1] ?? "") : (match[1] ?? ""));
  const period = withPeriod ? (withPeriod[2] ?? "").trim() : "";
  return read.label === ""
    ? []
    : [{ label: read.label, section: read.section, derived: read.derived, period, amount, currency }];
}

const RATIO_CURRENCY_CODES: ReadonlySet<string> = new Set(["IDR", "USD", "EUR", "GBP"]);

function readRatioCurrencyFrom(text: string): string {
  if (/\bRp\b|\bIDR\b/i.test(text)) {
    return "IDR";
  }
  if (/\bUSD\b|\$/.test(text)) {
    return "USD";
  }
  if (/\bEUR\b|€/.test(text)) {
    return "EUR";
  }
  return /\bGBP\b|£/.test(text) ? "GBP" : "";
}

/**
 * Extract only the numeric value fields (wide period cells and narrow amount values) from ratio
 * figures text so currency words inside account labels (`USD Cash Account`) do not masquerade as
 * explicit amount-cell currency markers.
 */
function ratioAmountFields(lines: readonly string[]): string[] {
  const fields: string[] = [];
  let header: Header | null = null;
  for (const line of lines) {
    if (NOTE_LINE.test(line)) {
      continue;
    }
    if (SHEET_LINE.test(line)) {
      header = null;
      continue;
    }
    if (line.includes(CELL_SEPARATOR)) {
      const cells = line.split(CELL_SEPARATOR).map((cell) => cell.trim());
      const next = readHeader(cells);
      if (next) {
        header = next;
        continue;
      }
      if (header) {
        for (const column of header.columns) {
          const cell = cells[column.index] ?? "";
          if (readRatioAmount(cell) !== null) {
            fields.push(cell);
          }
        }
      }
      continue;
    }
    const match = NARROW_LINE.exec(line);
    const val = match?.[2]?.trim() ?? "";
    if (val !== "" && readRatioAmount(val) !== null) {
      fields.push(val);
    }
  }
  return fields;
}

function isRatioDataLine(line: string, header: Header | null): boolean {
  if (line.includes(CELL_SEPARATOR)) {
    if (!header) {
      return false;
    }
    const cells = line.split(CELL_SEPARATOR).map((cell) => cell.trim());
    return header.columns.some((column) => readRatioAmount(cells[column.index] ?? "") !== null);
  }
  const match = NARROW_LINE.exec(line);
  const val = match?.[2]?.trim() ?? "";
  return val !== "" && readRatioAmount(val) !== null;
}

const TITLE_CURRENCY_CODE = "(?:IDR|Rp\\.?|Rupiah|USD|EUR|GBP)";
const TITLE_CURRENCY_SYMBOL = "(?:\\$|€|£)";
const TITLE_SCALE_NUMBER_PART = "['’]?000(?:[,.'’]?000)*(?:['’]?s)?";
const TITLE_SCALE_WORD_PART =
  "(?:thousands?|millions?|billions?|mm|mn|bn|k|m|b|ribu(?:an)?|juta(?:an)?|miliar(?:an)?|milyar(?:an)?|rb|jt)";
const TITLE_SCALE_ANY_PART = `(?:${TITLE_SCALE_NUMBER_PART}|${TITLE_SCALE_WORD_PART})`;
const TITLE_LEADING_SCALE_PART = `(?:(?:in|dalam)\\s+)?(?:${TITLE_SCALE_ANY_PART}\\s+(?:of\\s+)?)?`;
/**
 * Shared currency + optional scale phrase for `(…)`, ` - …`, and ` in …` title qualifiers:
 * supports compact numeric scales (`EUR '000`, `€'000`), prepositional scales (`EUR in 000s`,
 * `EUR in '000`, `EUR, in thousands`), and leading scales (`in thousands of EUR`, `in '000 EUR`).
 */
const TITLE_CURRENCY_PHRASE = `(?:(${TITLE_CURRENCY_CODE})(?:\\s*[,/\\-–—]?\\s*${TITLE_SCALE_NUMBER_PART}|(?:\\s*[,/\\-–—]\\s*|\\s+)(?:(?:in|dalam)\\s+)?${TITLE_SCALE_ANY_PART})?|(${TITLE_CURRENCY_SYMBOL})(?:\\s*[,/\\-–—]?\\s*(?:(?:in|dalam)\\s+)?${TITLE_SCALE_ANY_PART})?)`;
const TITLE_PARENS_CURRENCY_RE = new RegExp(`\\(\\s*${TITLE_LEADING_SCALE_PART}${TITLE_CURRENCY_PHRASE}\\s*\\)`, "gi");
const TITLE_DASH_CURRENCY_RE = new RegExp(
  `\\s[-–—]\\s*${TITLE_LEADING_SCALE_PART}${TITLE_CURRENCY_PHRASE}\\s*:?\\s*$`,
  "i",
);
const TITLE_IN_SUFFIX_BODY = `(?:${TITLE_SCALE_ANY_PART}\\s+(?:of\\s+)?)?${TITLE_CURRENCY_PHRASE}`;
const TITLE_IN_CURRENCY_RE = new RegExp(`\\s+(?:in|dalam)\\s+${TITLE_IN_SUFFIX_BODY}\\s*:?\\s*$`, "i");
const STATEMENT_HEADING_NOUN_RE =
  /\b(?:balance\s+sheet|income\s+statement|profit\s*(?:and|&)\s*loss|p\s*&\s*l|cash\s*flow|trial\s+balance|statement\s+of|financial\s+(?:statements?|position|summary|ratios|highlights|report|results|overview|performance)|financials|management\s+accounts|monthly\s+accounts|(?:annual|quarterly)\s+report|key\s+ratios|neraca(?:\s+saldo)?|laba\s+rugi|laporan\s+(?:keuangan|laba\s+rugi|posisi\s+keuangan|arus\s+kas)|arus\s+kas|(?:ringkasan|ikhtisar|rasio)\s+keuangan)\b/i;
const TITLE_NOTE_PREFIX_RE =
  /^(?:note|notes|footnote|catatan|keterangan|disclaimer|remark|see|refer(?:\s+to)?|attached|below|please)\b/i;
const TITLE_PROSE_CLAUSE_RE =
  /\b(?:was|were|is|are|been|being|has|have|had|will|would|should|could|must|translated|converted|excluded|included|please|adalah|merupakan|dikonversi|diterjemahkan)\b/i;
/** Reject bare prose clauses like `Separate balance sheet prepared in (thousands of) USD`. */
const TITLE_PREPARED_IN_CURRENCY_RE = new RegExp(
  `\\b(?:prepared|reported|stated|expressed|denominated|shown)\\s+(?:in|dalam)\\s+${TITLE_IN_SUFFIX_BODY}`,
  "i",
);
const TITLE_MAX_CHARS = 100;

function normalizeRatioTitleToken(raw: string | undefined): string {
  if (!raw) {
    return "";
  }
  return /^rupiah$/i.test(raw.trim()) ? "IDR" : readRatioCurrencyFrom(raw);
}

/**
 * Extract a currency code only from an explicit currency qualifier on a concise standalone
 * statement heading (`Consolidated Balance Sheet Prepared Under IFRS (EUR)`, `Balance Sheet (EUR '000)`,
 * `Neraca (Rp jutaan)`, `Income Statement - GBP`, `Balance Sheet in EUR`), never from free-form
 * introductory prose (`USD subsidiary balances were translated for consolidation.`,
 * `See the separate balance sheet prepared in USD`) or non-statement captions.
 */
function ratioTitleCurrency(line: string): string {
  const trimmed = line.trim();
  if (
    trimmed === "" ||
    trimmed.length > TITLE_MAX_CHARS ||
    /[.!?]$/.test(trimmed) ||
    trimmed.includes(";") ||
    TITLE_NOTE_PREFIX_RE.test(trimmed) ||
    TITLE_PROSE_CLAUSE_RE.test(trimmed) ||
    isScopedCurrencyNote(trimmed) ||
    !STATEMENT_HEADING_NOUN_RE.test(trimmed)
  ) {
    return "";
  }
  const codes = new Set<string>();
  for (const match of trimmed.matchAll(TITLE_PARENS_CURRENCY_RE)) {
    const code = normalizeRatioTitleToken(match[1] ?? match[2]);
    if (code) {
      codes.add(code);
    }
  }
  const suffix =
    TITLE_DASH_CURRENCY_RE.exec(trimmed) ??
    (TITLE_PREPARED_IN_CURRENCY_RE.test(trimmed) ? null : TITLE_IN_CURRENCY_RE.exec(trimmed));
  if (suffix) {
    const code = normalizeRatioTitleToken(suffix[1] ?? suffix[2]);
    if (code) {
      codes.add(code);
    }
  }
  return codes.size === 1 ? ([...codes][0] ?? "") : "";
}

function ratioStructuralGroups(lines: readonly string[]): {
  readonly headers: readonly string[];
  readonly sheets: readonly string[];
  readonly titles: readonly string[];
} {
  const headers: string[] = [];
  const sheets: string[] = [];
  const titles: string[] = [];
  let header: Header | null = null;
  let seenData = false;
  for (const line of lines) {
    if (NOTE_LINE.test(line)) {
      continue;
    }
    if (SHEET_LINE.test(line)) {
      header = null;
      sheets.push(line);
      continue;
    }
    if (line.includes(CELL_SEPARATOR)) {
      const next = readHeader(line.split(CELL_SEPARATOR).map((cell) => cell.trim()));
      if (next) {
        header = next;
        headers.push(line);
        continue;
      }
    }
    if (isRatioDataLine(line, header)) {
      seenData = true;
      continue;
    }
    if (!seenData && !line.includes(CELL_SEPARATOR) && !NARROW_LINE.test(line)) {
      titles.push(line);
    }
  }
  return { headers, sheets, titles };
}

/**
 * The currency the text is written in, prioritizing currency markers on parsed amount values, then
 * explicit whole-statement denomination declarations, then wide table column headers and `Sheet:`
 * lines, then standalone pre-table statement titles with an explicit currency qualifier (`Balance
 * Sheet (EUR)`), then unscoped notes, and only finally incidental non-note text (such as prose
 * inputs with no structured rows).
 */
export function readRatioCurrency(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const amountFields = ratioAmountFields(lines);
  const fromAmounts = readRatioCurrencyFrom(amountFields.join("\n"));
  if (fromAmounts) {
    return fromAmounts;
  }
  for (const line of lines) {
    const declared = parseDenominationStatement(line);
    if (declared && RATIO_CURRENCY_CODES.has(declared)) {
      return declared;
    }
  }
  const { headers, sheets, titles } = ratioStructuralGroups(lines);
  const fromHeaders = readRatioCurrencyFrom(headers.join("\n"));
  if (fromHeaders) {
    return fromHeaders;
  }
  const fromSheets = readRatioCurrencyFrom(sheets.join("\n"));
  if (fromSheets) {
    return fromSheets;
  }
  for (const title of titles) {
    const fromTitle = ratioTitleCurrency(title);
    if (fromTitle) {
      return fromTitle;
    }
  }
  for (const line of lines) {
    const functional = parseFunctionalCurrencyStatement(line);
    if (functional && RATIO_CURRENCY_CODES.has(functional)) {
      return functional;
    }
  }
  const noteLines = lines.filter((line) => NOTE_LINE.test(line));
  const unscopedNotes = noteLines.filter((line) => !isScopedCurrencyNote(line));
  const fromNotes = readRatioCurrencyFrom(unscopedNotes.join("\n"));
  if (fromNotes) {
    return fromNotes;
  }
  if (amountFields.length === 0) {
    const nonNoteLines = lines.filter((line) => !NOTE_LINE.test(line) && !isScopedCurrencyNote(line));
    return readRatioCurrencyFrom(nonNoteLines.join("\n"));
  }
  return "";
}

/**
 * Every statement row the figures text carries, with its period, its section and its sign intact.
 *
 * Multiple sheets in one paste are handled by the header line resetting per sheet — a balance sheet
 * and a P&L pasted one after the other keep their own period columns.
 */
function readRatioBody(figuresText: string): ReadRatioRows {
  const currency = readRatioCurrency(figuresText);
  const found: RatioRowInput[] = [];
  let header: Header | null = null;
  for (const raw of figuresText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || NOTE_LINE.test(line)) {
      continue;
    }
    if (SHEET_LINE.test(line)) {
      header = null;
      continue;
    }
    if (line.includes(CELL_SEPARATOR)) {
      const cells = line.split(CELL_SEPARATOR).map((cell) => cell.trim());
      const next = readHeader(cells);
      if (next) {
        header = next;
        continue;
      }
      found.push(...(header ? wideRows(cells, header, currency) : []));
      continue;
    }
    found.push(...narrowRow(line, currency));
  }
  const rows = found.filter((row) => row.derived !== true);
  return {
    rows,
    subtotals: found.filter((row) => row.derived === true),
    periods: [...new Set(rows.map((row) => row.period ?? ""))],
    currency,
  };
}

/**
 * The sheet reader, then a comma-separated sentence ("Current assets $150,000, debt $200,000")
 * rewritten as one `Label: amount` line each. A statement that already had rows is left as it was.
 */
export function readRatioRows(figuresText: string): ReadRatioRows {
  const read = readRatioBody(figuresText);
  if (read.rows.length > 0) {
    return read;
  }
  const lines = labeledAmountLines(figuresText);
  return lines ? readRatioBody(lines) : read;
}

/** Re-exported so a caller can spell the importer's own tag without reaching past this module. */
export { DERIVED_TAG };
