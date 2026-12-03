/**
 * One sheet to the plain figures text the paste box takes.
 *
 * Three shapes, one rule: every numeric cell is normalised on the way out, in every path including
 * the fallback, so a "(1,450,000,000)" never reaches a prompt with its brackets and its commas on.
 * - Wide (two or more period columns): the period headers stay on the first line, one row per line.
 * - Ledger (date / category / direction / amount): aggregated to month × category, signs kept.
 * - Narrow: "Rent (Jan): 1200" lines, the sentences the parse endpoint already sees.
 *
 * What the reader could not keep comes back as warnings rather than disappearing, and a row that is a
 * total of the rows above it is tagged `[subtotal]` so the parse step can leave it out of the items.
 */
import {
  allowsGroupedAccountBalance,
  classifyFinanceHeader,
  financeHeaderIsAmount,
  financeHeaderNamesIdentifier,
  isBankAccountCueHeader,
  isBankAccountDigits,
  isFormattedMoneyValue,
} from "../pii-columns";
import {
  FINANCE_FIGURES_TEXT_MAX,
  type FinanceFiguresText,
  type FinanceImportWarning,
  type FinanceSheet,
} from "./limits";
import { findHeaderIndex, isNoteRow, sheetFacts, splitBlocks, type SheetBlock } from "./layout";
import { aggregateLedger, ledgerColumns } from "./long-format";
import { type NumberStyle, normalizeAmount, sheetNumberStyle } from "./numbers";
import { financePeriodHeaders, isPeriodHeader, isPeriodLabel } from "./periods";
import {
  DERIVED_TAG,
  derivedFlags,
  droppedColumnsWarning,
  droppedRowsWarning,
  noteLine,
  rowContexts,
  tagged,
} from "./block-rows";
import { isRowCounterColumn } from "./register";
import { registerSheetLines } from "./register-text";

export { DERIVED_TAG };
/** Share of a column's filled cells that must be figures before it is the value column. */
const NUMERIC_COLUMN_SHARE = 0.6;
/** Currencies every downstream Finance reader (`figures-text`, `ratios`, `cashflow`) recognizes. */
const HEADER_CURRENCY_CODES = new Set(["IDR", "USD", "EUR", "GBP", "SGD"]);
const HEADER_CURRENCY_WORD_RE = /\b([A-Za-z]{2,3})\b\.?/g;
// Unambiguous currency symbols (`€`, `£`) map directly to ISO codes; bare `$` stays `"$"` as a
// lower-priority dollar cue so `Sheet: SGD` / `Sheet: AUD` workbooks with `Amount ($)` never emit
// a misleading `$` while standalone USD sheets with Indonesian labels (`Kas masuk`) keep `USD`.
const HEADER_CURRENCY_SYMBOL_RE = /(?:^|[\s([{|/_-])(€|£|\$)(?=$|[\s)\]}|/_-])/g;
const NON_USD_DOLLAR_CODE_RE = /\b(?:SGD|AUD|CAD|HKD|NZD|MXN|TWD|BND)\b/i;
const NOTE_NON_USD_DENOMINATION_RE =
  /(?:\b(?:all\s+)?(?:amounts?|figures?|values?|numbers?|balances?|totals?|entries|angka|nilai|jumlah)\s+(?:are\s+)?(?:expressed\s+|denominated\s+|reported\s+|stated\s+|shown\s+)?(?:in|dalam)\s+|\b(?:expressed|denominated|reported|stated)\s+in\s+|\b(?:currency|mata\s+uang|unit|denomination|satuan)\s*(?::|is|adalah|=)\s*)(?:SGD|AUD|CAD|HKD|NZD|MXN|TWD|BND)(?:\s*\(\s*(?:\$|(?:in\s+)?(?:thousands?|millions?|billions?|ribu|juta|miliar|milyar))\s*\))?(?=\s*(?:$|[.,;)]|\b(?:thousands?|millions?|billions?|ribu|juta|miliar|milyar|unless|except)\b))/i;
const HAS_CURRENCY_PREFIX_RE = /^(?:[A-Za-z]{3}\s|Rp\s|[$€£¥])/i;
/** `1.234` / `-1.234` — three-decimal normalized value that `cellValue("IDR 1.234")` would treat as thousands. */
const AMBIGUOUS_THREE_DECIMAL_RE = /^-?[1-9]\d{0,2}\.\d{3}$/;

function headerCurrencyOf(header: string): string {
  const normalized = header.replace(/_/g, " ");
  const found: string[] = [];
  for (const match of normalized.matchAll(HEADER_CURRENCY_WORD_RE)) {
    const word = (match[1] ?? "").toUpperCase();
    if (word === "RP") {
      found.push("IDR");
    } else if (HEADER_CURRENCY_CODES.has(word)) {
      found.push(word);
    }
  }
  for (const match of normalized.matchAll(HEADER_CURRENCY_SYMBOL_RE)) {
    const sym = match[1];
    if (sym === "€") {
      found.push("EUR");
    } else if (sym === "£") {
      found.push("GBP");
    } else if (sym === "$") {
      found.push("$");
    }
  }
  const explicit = [...new Set(found.filter((token) => token !== "$"))];
  if (explicit.length === 1) {
    return explicit[0] as string;
  }
  if (explicit.length > 1) {
    return "";
  }
  return found.includes("$") ? "$" : "";
}

type ReadAmount = (cell: string) => string | null;

function headerCell(cell: string, index: number): string {
  if (cell !== "") {
    return cell;
  }
  return index === 0 ? "Label" : `Column ${index + 1}`;
}

/** Wide tables keep their shape: the period headers stay on the first line, one row per line below. */
function wideLines(block: SheetBlock, style: NumberStyle, amount: ReadAmount): { lines: string[]; dropped: string[] } {
  const periods = financePeriodHeaders(block.header);
  const columns = periods.map((period) => period.index);
  const labelAt = block.header.findIndex((_cell, index) => !columns.includes(index));
  const contexts = rowContexts(block.body, Math.max(labelAt, 0));
  const flags = derivedFlags(block.body, contexts, columns, style);
  const emitted = block.body.flatMap((row, index) => {
    const context = contexts[index] ?? { section: "", kind: "row" as const, label: "" };
    if (context.kind === "note") {
      return [{ line: noteLine(context), dropped: "" }];
    }
    if (context.kind === "heading") {
      return [{ line: "", dropped: context.section === "" ? context.label : "" }];
    }
    if (!columns.some((at) => amount(row[at] ?? "") !== null)) {
      return [{ line: "", dropped: context.label }];
    }
    const cells = row.map((cell, at) => (at === Math.max(labelAt, 0) ? cell : (amount(cell) ?? cell)));
    const label = tagged(flags[index] ?? false, context.section, cells[Math.max(labelAt, 0)] ?? "");
    return [
      {
        line: [...cells.slice(0, Math.max(labelAt, 0)), label, ...cells.slice(Math.max(labelAt, 0) + 1)].join(" | "),
        dropped: "",
      },
    ];
  });
  return {
    lines: [block.header.map(headerCell).join(" | "), ...emitted.map((entry) => entry.line).filter((l) => l !== "")],
    dropped: emitted.map((entry) => entry.dropped).filter((entry) => entry !== ""),
  };
}

/** `Label | Jan=54200000 | Feb=51800000` — the same rows with every empty cell left out. */
function compactLines(block: SheetBlock, style: NumberStyle, amount: ReadAmount): string[] {
  const periods = financePeriodHeaders(block.header);
  const wide = wideLines(block, style, amount);
  const [, ...rows] = wide.lines;
  return rows.map((line) => {
    const cells = line.split(" | ");
    const label = cells[0] ?? "";
    const pairs = periods.flatMap((period) => {
      const cell = cells[period.index] ?? "";
      return cell.trim() === "" ? [] : [`${period.label}=${cell}`];
    });
    return [label, ...pairs].join(" | ");
  });
}

function numericColumn(body: ReadonlyArray<ReadonlyArray<string>>, index: number, amount: ReadAmount): boolean {
  const filled = body.map((row) => row[index] ?? "").filter((cell) => cell !== "");
  const numbers = filled.filter((cell) => amount(cell) !== null).length;
  return filled.length > 0 && numbers / filled.length >= NUMERIC_COLUMN_SHARE;
}

function narrowColumns(
  header: ReadonlyArray<string>,
  body: ReadonlyArray<ReadonlyArray<string>>,
  amount: ReadAmount,
): { label: number; value: number; period: number } {
  const periods = header.flatMap((cell, index) => (isPeriodLabel(cell) || isPeriodHeader(cell) ? [index] : []));
  const candidates = header.map((_cell, index) => index).filter((index) => !periods.includes(index));
  const counters = candidates.filter((index) => isRowCounterColumn(header[index] ?? "", body, index));
  const usable = candidates.filter((index) => !counters.includes(index));
  const value = usable.filter((index) => numericColumn(body, index, amount)).at(-1) ?? -1;
  // The label is the first column of names, not the row numbers a payroll sheet starts with.
  const label =
    usable.find((index) => index !== value && !numericColumn(body, index, amount)) ??
    usable.find((index) => index !== value) ??
    candidates.find((index) => index !== value) ??
    -1;
  return { label, value, period: periods.length === 1 ? (periods[0] ?? -1) : -1 };
}

/** Narrow tables read as the sentences the parse endpoint already sees: "Rent (Jan): 1200". */
function narrowLines(
  block: SheetBlock,
  style: NumberStyle,
  amount: ReadAmount,
  options: { readonly allowBareDollarHeader?: boolean } = {},
): { lines: string[]; dropped: string[]; columns: string[] } {
  const { label, value, period } = narrowColumns(block.header, block.body, amount);
  if (value < 0) {
    // Nothing numeric to name: hand the rows over as written, still with every figure normalised.
    return {
      lines: [
        block.header.map(headerCell).join(" | "),
        ...block.body.map((row) => row.map((cell) => amount(cell) ?? cell).join(" | ")),
      ],
      dropped: [],
      columns: [],
    };
  }
  const labelAt = Math.max(label, 0);
  const contexts = rowContexts(block.body, labelAt);
  const flags = derivedFlags(block.body, contexts, [value], style);
  const fallbackLabel = block.header[value] || "Amount";
  const valueHeader = (block.header[value] ?? "").trim();
  const hasValidatedAmountHeader =
    valueHeader !== "" && financeHeaderIsAmount(valueHeader) && !financeHeaderNamesIdentifier(valueHeader);
  const rawHeaderCurrency =
    valueHeader !== "" && !financeHeaderNamesIdentifier(valueHeader) ? headerCurrencyOf(valueHeader) : "";
  const headerCurrency =
    rawHeaderCurrency === "$" && options.allowBareDollarHeader === false ? "" : rawHeaderCurrency;
  const emitted = block.body.flatMap((row, index) => {
    const context = contexts[index] ?? { section: "", kind: "row" as const, label: "" };
    if (context.kind === "note") {
      return [{ line: noteLine(context), dropped: "" }];
    }
    const rawCell = row[value] ?? "";
    const figure = amount(rawCell);
    if (figure === null || context.kind === "heading") {
      return [{ line: "", dropped: context.kind === "heading" ? "" : context.label }];
    }
    const name = (label >= 0 ? row[label] : "") || fallbackLabel;
    const when = period >= 0 ? (row[period] ?? "") : "";
    const safeFigure =
      headerCurrency === "IDR" && AMBIGUOUS_THREE_DECIMAL_RE.test(figure)
        ? style.point === "thousands"
          ? `${figure.replace(".", ",")}0`
          : `${figure}0`
        : figure;
    const withHeaderCurrency =
      headerCurrency !== "" && !HAS_CURRENCY_PREFIX_RE.test(safeFigure) && !safeFigure.endsWith("%")
        ? `${headerCurrency} ${safeFigure}`
        : safeFigure;
    // When a narrow row under a validated amount column (`Item | Amount`, `Amount [IDR]`,
    // `Amount | IDR`) or formatted monetary cell (`1.250.000.000`) carries a bank-cue or ambiguous
    // cash-in-bank label (`BCA_Payroll`, `Rekening Bank`) whose normalised value is 9–20 bare
    // digits (with no currency prefix), format the integer with comma thousands grouping
    // (`1,234,560,000`). Downstream Finance readers parse comma-grouped integers natively while
    // unstructured pasted bare digits (`BCA_Payroll: 1234560000`, `Rekening Bank: 1234567890`)
    // continue masking to `[account]`.
    const preserveAsGroupedAmount =
      (hasValidatedAmountHeader || isFormattedMoneyValue(rawCell)) &&
      /^[1-9]\d{8,19}$/.test(withHeaderCurrency) &&
      isBankAccountDigits(withHeaderCurrency) &&
      (isBankAccountCueHeader(name, { allowPayrollWord: true }) ||
        (classifyFinanceHeader(name) === "account" && allowsGroupedAccountBalance(name)));
    const formattedFigure = preserveAsGroupedAmount
      ? withHeaderCurrency.replace(/\B(?=(\d{3})+(?!\d))/g, ",")
      : withHeaderCurrency;
    const line = `${tagged(flags[index] ?? false, context.section, name)}${when ? ` (${when})` : ""}: ${formattedFigure}`;
    return [
      {
        line,
        dropped: "",
      },
    ];
  });
  const kept = new Set([label, value, period].filter((index) => index >= 0));
  return {
    lines: emitted.map((entry) => entry.line).filter((line) => line !== ""),
    dropped: emitted.map((entry) => entry.dropped).filter((entry) => entry !== ""),
    columns: block.header.flatMap((cell, index) => (kept.has(index) ? [] : [headerCell(cell, index)])),
  };
}

/** A transaction list read as one figure per month and category, with the operating totals under it. */
function ledgerLines(
  block: SheetBlock,
  style: NumberStyle,
): { lines: string[]; warnings: ReadonlyArray<FinanceImportWarning> } | null {
  const columns = ledgerColumns(block.header, block.body, style);
  if (!columns) {
    return null;
  }
  const ledger = aggregateLedger(block.body, columns, style);
  if (ledger.groups.length === 0) {
    return null;
  }
  const financing = [...new Set(ledger.groups.filter((group) => group.financing).map((group) => group.category))];
  return {
    lines: [
      `Ledger: ${block.body.length} rows summed to one figure per month and category (signs as written)`,
      ...financing.map((name) => `Note: ${name} is financing, so it is outside operating cash in and cash out`),
      ...ledger.groups.map((group) => `${group.category} (${group.month}): ${group.amount}`),
      ...ledger.totals.flatMap((total) => [
        `${DERIVED_TAG} Operating cash in (${total.month}): ${total.cashIn}`,
        `${DERIVED_TAG} Operating cash out (${total.month}): ${total.cashOut}`,
      ]),
    ],
    warnings: ledger.warnings,
  };
}

function blockLines(
  block: SheetBlock,
  style: NumberStyle,
  amount: ReadAmount,
  options: { readonly allowBareDollarHeader?: boolean } = {},
): { lines: string[]; warnings: FinanceImportWarning[] } {
  const ledger = ledgerLines(block, style);
  if (ledger) {
    return { lines: ledger.lines, warnings: [...ledger.warnings] };
  }
  const periods = financePeriodHeaders(block.header);
  // One period column is enough to keep the table's shape: the header then carries the period for
  // every value under it, which is what stops a two-year sheet being summed across its years.
  if (periods.length >= 1) {
    const wide = wideLines(block, style, amount);
    return { lines: wide.lines, warnings: droppedRowsWarning(wide.dropped) };
  }
  const narrow = narrowLines(block, style, amount, options);
  return {
    lines: narrow.lines,
    warnings: [...droppedRowsWarning(narrow.dropped), ...droppedColumnsWarning(narrow.columns)],
  };
}

function capLines(lines: ReadonlyArray<string>): { text: string; cut: number } {
  const kept = lines.reduce<{ lines: string[]; length: number }>(
    (acc, line) => {
      const length = acc.length + line.length + (acc.lines.length === 0 ? 0 : 1);
      return length > FINANCE_FIGURES_TEXT_MAX ? acc : { lines: [...acc.lines, line], length };
    },
    { lines: [], length: 0 },
  );
  return { text: kept.lines.join("\n"), cut: lines.length - kept.lines.length };
}

function totalLength(lines: ReadonlyArray<string>): number {
  return lines.reduce((sum, line) => sum + line.length + 1, -1);
}

/**
 * One sheet to the figures text, plus everything the reader could not keep. Wide sheets that would not
 * fit are rewritten as `period=value` pairs first — lossless, and far shorter for a sparse table —
 * and only then cut on a line boundary.
 */
export function financeFiguresFromSheet(sheet: FinanceSheet): FinanceFiguresText {
  const rows = sheet.rows;
  if (rows.length < 2) {
    return { text: "", warnings: [] };
  }
  const style = sheetNumberStyle(rows);
  const amount: ReadAmount = (cell) => normalizeAmount(cell, style);
  const headerAt = findHeaderIndex(rows);
  const header = rows[headerAt] ?? [];
  const facts = [...(sheet.facts ?? []), ...sheetFacts(rows.slice(0, headerAt), amount)];
  const blocks = splitBlocks(header, rows.slice(headerAt + 1));
  const sheetContext = [sheet.name, ...facts.map((fact) => `${fact.label}: ${fact.value}`)].join("\n");
  const hasNonUsdDollarNote = rows.slice(headerAt + 1).some((row) => {
    if (!isNoteRow(row)) {
      return false;
    }
    const text = row.find((cell) => cell.trim() !== "") ?? "";
    return NOTE_NON_USD_DENOMINATION_RE.test(text);
  });
  const allowBareDollarHeader = !NON_USD_DOLLAR_CODE_RE.test(sheetContext) && !hasNonUsdDollarNote;
  const oneBlock = (block: SheetBlock) => blockLines(block, style, amount, { allowBareDollarHeader });
  // A register sheet is read whole: a second block about the same people belongs to the first one's
  // rows. Every other sheet is read a block at a time, exactly as it was.
  const read = registerSheetLines(blocks, rows, style, amount, oneBlock) ?? blocks.map(oneBlock);
  const body = read.flatMap((entry) => entry.lines);
  const head = [`Sheet: ${sheet.name}`, ...facts.map((fact) => `${fact.label}: ${fact.value}`)];
  const warnings = read.flatMap((entry) => entry.warnings);
  // A block that is not wide has no period=value form, so it keeps the lines it already had: the
  // compact rewrite must never be the reason a ledger or a note stops being in the text.
  const compact =
    totalLength([...head, ...body]) > FINANCE_FIGURES_TEXT_MAX
      ? blocks.flatMap((block, at) =>
          financePeriodHeaders(block.header).length >= 1 ? compactLines(block, style, amount) : (read[at]?.lines ?? []),
        )
      : [];
  const lines =
    compact.length > 0 && totalLength([...head, ...compact]) < totalLength([...head, ...body]) ? compact : body;
  const capped = capLines([...head, ...lines]);
  return {
    text: capped.text,
    warnings: [
      ...warnings,
      ...(lines === compact
        ? [
            {
              code: "compacted" as const,
              message: "The sheet was written as period=value pairs so it would fit the figures cap",
              detail: [`${lines.length} rows`],
            },
          ]
        : []),
      ...(capped.cut > 0
        ? [
            {
              code: "truncated" as const,
              message: `${capped.cut} lines were cut at the ${FINANCE_FIGURES_TEXT_MAX} character figures cap`,
              detail: [`${capped.cut} lines`],
            },
          ]
        : []),
    ],
  };
}

/** The figures text on its own, for the callers that do not read the warnings. */
export function tableToFiguresText(sheet: FinanceSheet): string {
  return financeFiguresFromSheet(sheet).text;
}
