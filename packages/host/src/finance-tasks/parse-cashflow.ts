/**
 * Figures text → the periods a cash-flow reader confirms.
 *
 * Deterministic, and deliberately so. Every structural fact this needs — which columns are months,
 * which rows are totals of the rows above them, which section a row sits under, what the opening
 * balance was — is already written into the text the importer produced, so it is read with code and
 * never with a model. No amount is transcribed by anything but `cellValue`.
 *
 * What the reader is then asked to confirm is small and honest: one cash-in and one cash-out figure
 * per period, the financing that is not revenue, the opening balance, and the cost behaviour the
 * rules assigned each source category. Nothing is computed here — that happens in the task module,
 * after the confirmation.
 *
 * Three shapes arrive and all three land in the same rows:
 *  - wide, months as columns (`Keterangan | Jan 2024 | …`);
 *  - a ledger the importer already aggregated (`Payroll (2024-01): -196000`);
 *  - a ledger it did not, one transaction per line (`Rent (2024-01-15): -12500`), which is summed to
 *    month × category here rather than left as 120 lines nobody can confirm.
 */
import { ApiError, type TenantContext } from "@agentforge/core";
import {
  CASHFLOW_CONFIRM_BELOW,
  CASHFLOW_ROW_NAMES,
  EMPTY_FOLD,
  NON_USD_DOLLAR_CODES,
  cashflowRowsFromFolds,
  cellValue,
  classifyCashflowLabel,
  foldCategories,
  foldPeriodOrder,
  cashflowLedgerFromSentence,
  isFinancingCategory,
  isPeriodLabel,
  isScopedCurrencyNote,
  isSignedBook,
  parseDenominationStatement,
  parseFunctionalCurrencyStatement,
  sheetNumberStyle,
  type CashflowCategory,
  type CashflowFold,
  type CashflowItem,
  type CashflowOpening,
  type LineItem,
  type NumberStyle,
} from "@agentforge/core/finance";
import { guardFinanceInput, mergeFinancePii, type FinancePiiSummary } from "../finance-privacy";
import { FIGURES_TEXT_MAX } from "../finance-generate";
import type { FinanceTaskParser } from "./types";

/** The tag the importer puts on a row that totals the rows above it. Never summed with its parts. */
const DERIVED_TAG = /^\[subtotal\]\s*/i;
const SECTION_TAG = /^\[([^\]]+)\]\s*/;
const NARROW_LINE = /^(.*?)\s*\(([^()]*)\)\s*:\s*(.+)$/;
const PLAIN_LINE = /^([^:]+):\s*(.+)$/;
const ISO_DAY = /^(\d{4}-\d{1,2})-\d{1,2}$/;
const SKIP_LINE = /^(sheet|ledger|note)\s*:/i;
const CURRENCY_TOKEN_PART = "(?:IDR|Rp\\.?|USD|\\$|EUR|€|GBP|£|SGD)";
const CURRENCY_DECLARATION = new RegExp(
  `^(?:(?:(?:reporting|presentation|statement|accounting|primary|default)\\s+)?(?:currency|unit|denomination)|mata\\s+uang(?:\\s+(?:pelaporan|penyajian|utama))?)\\s*:\\s*(${CURRENCY_TOKEN_PART})(?:\\s*\\(\\s*(${CURRENCY_TOKEN_PART})\\s*\\))?\\s*$`,
  "i",
);
const FUNCTIONAL_CURRENCY_DECLARATION = new RegExp(
  `^(?:(?:functional|local|home|base)\\s+(?:currency|unit|denomination)|mata\\s+uang\\s+(?:fungsional|dasar))\\s*:\\s*(${CURRENCY_TOKEN_PART})(?:\\s*\\(\\s*(${CURRENCY_TOKEN_PART})\\s*\\))?\\s*$`,
  "i",
);
const CASHFLOW_CURRENCY_CODES: ReadonlySet<string> = new Set(["IDR", "USD", "EUR", "GBP", "SGD"]);
const OPENING_LABEL = /saldo\s*awal|kas\s*awal|opening\s*(cash|balance)|beginning\s*(cash|balance)/i;
/** Indonesian markers in the source decide which language the confirmed rows are named in. */
const INDONESIAN = /kas masuk|kas keluar|saldo|pemasukan|pengeluaran|penjualan|pendapatan|biaya|beban|bulan|jumlah/i;
/** The importer's own total rows, in either language, so they can be checked instead of summed. */
const TOTAL_IN_LABEL = /^(total (kas )?masuk|operating cash in|cash in|total pemasukan)$/i;
const TOTAL_OUT_LABEL = /^(total (kas )?keluar|operating cash out|cash out|total pengeluaran)$/i;

const SHEET_LINE = /^sheet\s*:/i;
const LEDGER_LINE = /^ledger\s*:/i;
const EXPLICIT_CURRENCY_MARK: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
  [/\bIDR\b|Rp\s?[-+]?\d/i, "IDR"],
  [/\bUSD\b/i, "USD"],
  [/\bEUR\b|€\s?[-+]?\d/i, "EUR"],
  [/\bGBP\b|£\s?[-+]?\d/i, "GBP"],
  [/\bSGD\b/i, "SGD"],
]);
const DOLLAR_SIGN_MARK = /\$\s?[-+]?\d/;
const CURRENCY_MARK: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
  ...EXPLICIT_CURRENCY_MARK,
  [DOLLAR_SIGN_MARK, "USD"],
]);

const EXPLICIT_PLUS_AMOUNT =
  /^(?:(?:rp|idr|usd|eur|gbp|sgd|\$|€|£)\s*)?\+\s*(?:(?:rp|idr|usd|eur|gbp|sgd|\$|€|£)\s*)?\d/i;

type Cell = {
  readonly period: string;
  /** Net sum across all entries for this period (`unsignedSum + plusSum + negativeSum`). */
  readonly amount: number;
  /** Sum of unsigned positive entries (`200`). */
  readonly unsignedSum: number;
  /** Sum of explicitly `+`-signed positive entries (`+50`). */
  readonly plusSum: number;
  /** Sum of negative entries (`-20`, `-100`). */
  readonly negativeSum: number;
};
type SourceRow = {
  readonly label: string;
  readonly section: string;
  readonly derived: boolean;
  readonly signedSource: boolean;
  readonly cells: Cell[];
};

export type CashflowParseResult = {
  readonly items: CashflowItem[];
  readonly categories: readonly CashflowCategory[];
  readonly periods: readonly string[];
  readonly openingCash: number | null;
  readonly currency: string;
  readonly warnings: readonly string[];
  readonly needsConfirmation: true;
  readonly pii: FinancePiiSummary;
};

/** Split pasted or imported figures text into per-sheet blocks so `Ledger:` markers stay scoped. */
function splitSheetBlocks(lines: readonly string[]): string[][] {
  const blocks: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (SHEET_LINE.test(line) && current.length > 0) {
      blocks.push(current);
      current = [line];
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) {
    blocks.push(current);
  }
  return blocks;
}

/** Extract only the amount-column / value fields the cash-flow reader consumes, excluding titles and notes. */
function amountFieldTexts(text: string): string[] {
  const allLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const fields: string[] = [];
  for (const block of splitSheetBlocks(allLines)) {
    const lines = block.filter((line) => !SKIP_LINE.test(line));
    const headerAt = wideHeaderAt(lines);
    if (headerAt >= 0) {
      const header = (lines[headerAt] ?? "").split("|").map((cell) => cell.trim());
      const indices = header.flatMap((cell, index) => (index > 0 && isPeriodLabel(cell) ? [index] : []));
      for (const line of lines.slice(headerAt + 1)) {
        if (!line.includes("|")) {
          continue;
        }
        const cells = line.split("|").map((cell) => cell.trim());
        for (const index of indices) {
          fields.push(cells[index] ?? "");
        }
      }
    }
    const above = headerAt >= 0 ? lines.slice(0, headerAt) : lines;
    for (const line of above) {
      if (line.includes("|")) {
        continue;
      }
      const withPeriod = NARROW_LINE.exec(line);
      const plain = withPeriod ? null : PLAIN_LINE.exec(line);
      const raw = withPeriod?.[3] ?? plain?.[2];
      if (raw) {
        fields.push(raw.trim());
      }
    }
  }
  return fields.filter((cell) => cell !== "");
}

/** Decide point and comma separator roles from parsed amount fields alone, never notes or prose. */
function numberStyle(text: string): NumberStyle {
  const fields = amountFieldTexts(text);
  return sheetNumberStyle(fields.length > 0 ? [fields] : []);
}

function readAmount(raw: string, style: NumberStyle): number | null {
  const value = cellValue(raw.trim(), style);
  return value === null || !Number.isFinite(value) ? null : value;
}

/** A period that names a day is the month it falls in: that is what makes a raw ledger confirmable. */
function monthOfPeriod(period: string): string {
  return ISO_DAY.exec(period.trim())?.[1] ?? period.trim();
}

function stripTags(raw: string): { label: string; section: string; derived: boolean } {
  const derived = DERIVED_TAG.test(raw);
  const withoutTag = raw.replace(DERIVED_TAG, "");
  const section = SECTION_TAG.exec(withoutTag)?.[1] ?? "";
  return { label: withoutTag.replace(SECTION_TAG, "").trim(), section, derived };
}

/** The header of a wide table: two or more of its cells name a period. */
function wideHeaderAt(lines: readonly string[]): number {
  return lines.findIndex((line) => {
    const cells = line.split("|").map((cell) => cell.trim());
    return cells.length > 2 && cells.slice(1).filter((cell) => isPeriodLabel(cell)).length >= 2;
  });
}

function makeCell(period: string, amount: number, explicitPlus: boolean): Cell {
  return {
    period,
    amount,
    unsignedSum: amount > 0 && !explicitPlus ? amount : 0,
    plusSum: amount > 0 && explicitPlus ? amount : 0,
    negativeSum: amount < 0 ? amount : 0,
  };
}

function wideRows(lines: readonly string[], headerAt: number, style: NumberStyle, signedSource: boolean): SourceRow[] {
  const header = (lines[headerAt] ?? "").split("|").map((cell) => cell.trim());
  const columns = header.flatMap((cell, index) => (index > 0 && isPeriodLabel(cell) ? [{ index, period: cell }] : []));
  return lines.slice(headerAt + 1).flatMap((line) => {
    if (!line.includes("|")) {
      return [];
    }
    const cells = line.split("|").map((cell) => cell.trim());
    const tags = stripTags(cells[0] ?? "");
    const values = columns.flatMap((column) => {
      const rawCell = cells[column.index] ?? "";
      const amount = readAmount(rawCell, style);
      return amount === null ? [] : [makeCell(column.period, amount, EXPLICIT_PLUS_AMOUNT.test(rawCell))];
    });
    return values.length === 0 || tags.label === "" ? [] : [{ ...tags, signedSource, cells: values }];
  });
}

/** `Label (period): amount`, and `Label: amount` for a line that carries no period of its own. */
function narrowRows(lines: readonly string[], style: NumberStyle, signedSource: boolean): SourceRow[] {
  return lines.flatMap((line) => {
    if (SKIP_LINE.test(line) || line.includes("|")) {
      return [];
    }
    const withPeriod = NARROW_LINE.exec(line);
    const plain = withPeriod ? null : PLAIN_LINE.exec(line);
    const raw = withPeriod?.[1] ?? plain?.[1] ?? "";
    const period = monthOfPeriod(withPeriod?.[2] ?? "");
    const rawAmount = (withPeriod?.[3] ?? plain?.[2] ?? "").trim();
    const amount = readAmount(rawAmount, style);
    const tags = stripTags(raw);
    return amount === null || tags.label === ""
      ? []
      : [
          {
            ...tags,
            signedSource,
            cells: [makeCell(period, amount, EXPLICIT_PLUS_AMOUNT.test(rawAmount))],
          },
        ];
  });
}

function addCell(cells: readonly Cell[], cell: Cell): Cell[] {
  const at = cells.findIndex((entry) => entry.period === cell.period);
  const existing = cells[at];
  if (!existing) {
    return [...cells, cell];
  }
  const merged: Cell = {
    period: cell.period,
    amount: existing.amount + cell.amount,
    unsignedSum: existing.unsignedSum + cell.unsignedSum,
    plusSum: existing.plusSum + cell.plusSum,
    negativeSum: existing.negativeSum + cell.negativeSum,
  };
  return cells.map((entry, index) => (index === at ? merged : entry));
}

/**
 * Commutative per-period split for unsigned sheets: negative adjustments (`-20`) offset unsigned
 * entries first (`200 - 20 = 180`), with any remainder offsetting explicitly `+`-signed entries
 * (`+100 - 100 = 0`), regardless of input row order.
 */
function splitUnsignedCell(cell: Cell): { readonly unsignedNet: number; readonly plusNet: number } {
  const offset = Math.max(0, -cell.negativeSum);
  const usedOnUnsigned = Math.min(cell.unsignedSum, offset);
  return {
    unsignedNet: cell.unsignedSum - usedOnUnsigned,
    plusNet: cell.plusSum - (offset - usedOnUnsigned),
  };
}

/** Rows with the same label and section, summed per period — the answer for an un-aggregated ledger. */
function mergeRows(rows: readonly SourceRow[]): SourceRow[] {
  const merged: SourceRow[] = [];
  for (const row of rows) {
    const at = merged.findIndex(
      (entry) =>
        entry.label === row.label &&
        entry.section === row.section &&
        entry.derived === row.derived &&
        entry.signedSource === row.signedSource,
    );
    const current = merged[at];
    if (!current) {
      merged.push({ ...row, cells: [...row.cells] });
      continue;
    }
    merged[at] = {
      ...current,
      cells: row.cells.reduce<Cell[]>((all, cell) => addCell(all, cell), current.cells),
    };
  }
  return merged;
}

/**
 * The importer's own total rows, checked against the re-derived ones.
 *
 * A derived row never becomes a figure: it is a second opinion. When it disagrees with the sum of the
 * rows above it the reader is told, and the re-derived figure is the one that is kept.
 */
function subtotalWarnings(rows: readonly SourceRow[], folds: ReadonlyMap<string, CashflowFold>): string[] {
  const check = (row: SourceRow, read: (fold: CashflowFold) => number) =>
    row.cells.flatMap((cell) => {
      const derived = read(folds.get(cell.period) ?? EMPTY_FOLD);
      return Math.abs(Math.abs(cell.amount) - derived) <= Math.max(1, Math.abs(derived) * 1e-6)
        ? []
        : [`"${row.label}" ${cell.period}: the sheet says ${cell.amount}, the rows above it add to ${derived}`];
    });
  return rows
    .filter((row) => row.derived)
    .flatMap((row) =>
      TOTAL_IN_LABEL.test(row.label)
        ? check(row, (fold) => fold.cashIn)
        : TOTAL_OUT_LABEL.test(row.label)
          ? check(row, (fold) => fold.cashOut)
          : [],
    );
}

function normalizeCurrencyToken(raw: string): string {
  const token = raw.trim().toUpperCase().replace(/\.$/, "");
  if (token === "RP") {
    return "IDR";
  }
  if (token === "$") {
    return "USD";
  }
  if (token === "€") {
    return "EUR";
  }
  if (token === "£") {
    return "GBP";
  }
  return token;
}

function declaredCurrencyOf(line: string): string | null {
  if (line.includes("|") || SKIP_LINE.test(line)) {
    return null;
  }
  const match = CURRENCY_DECLARATION.exec(line);
  if (match?.[1]) {
    const primary = normalizeCurrencyToken(match[1]);
    const secondary = match[2] ? normalizeCurrencyToken(match[2]) : null;
    return secondary !== null && secondary !== primary && match[2] !== "$" ? null : primary;
  }
  const declared = parseDenominationStatement(line);
  return declared !== null && CASHFLOW_CURRENCY_CODES.has(declared) ? declared : null;
}

function functionalCurrencyOf(line: string): string | null {
  if (line.includes("|")) {
    return null;
  }
  const body = line.replace(/^(?:note|catatan)\s*:\s*/i, "").trim();
  const match = FUNCTIONAL_CURRENCY_DECLARATION.exec(body);
  if (match?.[1]) {
    const primary = normalizeCurrencyToken(match[1]);
    const secondary = match[2] ? normalizeCurrencyToken(match[2]) : null;
    return secondary !== null && secondary !== primary && match[2] !== "$" ? null : primary;
  }
  const declared = parseFunctionalCurrencyStatement(line);
  return declared !== null && CASHFLOW_CURRENCY_CODES.has(declared) ? declared : null;
}

function noteDenominationCurrencyOf(line: string): string | null {
  if (!SKIP_LINE.test(line) || SHEET_LINE.test(line)) {
    return null;
  }
  const declared = parseDenominationStatement(line);
  return declared !== null && CASHFLOW_CURRENCY_CODES.has(declared) ? declared : null;
}

function currencyOf(text: string, language: "id" | "en"): string {
  // Priority order:
  // 1. Explicit unambiguous currency marks on valid parsed amount cells (`IDR`/`Rp`, `USD`,
  //    `EUR`/`€`, `GBP`/`£`, `SGD`).
  // 2. Standalone currency declarations (`Currency: EUR (€)`).
  // 3. Explicit unambiguous currency codes on structural `Sheet:` titles or wide table headers
  //    (so `Sheet: SGD` with `Amount ($)` resolves to `SGD` rather than `USD`).
  // 4. Explicit denomination statements in `Note:` lines (`Note: All amounts are in SGD`) so
  //    explicit currency footnotes beat unqualified `$` while incidental mentions (`Note: Pending
  //    EUR conversion`) do not.
  // 5. Unqualified `$` on valid parsed amount cells or structural titles/headers (`Amount ($)`
  //    on a USD sheet with Indonesian row labels resolves to `USD` rather than `IDR`, and still
  //    beats incidental `Note:` lines such as `Note: Pending EUR conversion`).
  // 6. Remaining currency cues in `Note:` / `Ledger:` metadata lines.
  // 7. Full-prose fallback when no structured rows existed ("Jan in €20,000, out €26,000").
  // 8. Document language default (`id` -> `IDR`, `en` -> `USD`).
  const style = numberStyle(text);
  const parsedAmountCells = amountFieldTexts(text).filter((cell) => readAmount(cell, style) !== null);
  const amountText = parsedAmountCells.join("\n");
  const fromExplicitAmounts = EXPLICIT_CURRENCY_MARK.find(([pattern]) => pattern.test(amountText))?.[1];
  if (fromExplicitAmounts) {
    return fromExplicitAmounts;
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const fromDeclared = lines.map(declaredCurrencyOf).find((code) => code !== null);
  if (fromDeclared) {
    return fromDeclared;
  }
  const headerAt = wideHeaderAt(lines);
  const structuralLines = lines.filter((line, index) => SHEET_LINE.test(line) || index === headerAt);
  const structuralText = structuralLines.join("\n");
  const fromStructural = EXPLICIT_CURRENCY_MARK.find(([pattern]) => pattern.test(structuralText))?.[1];
  if (fromStructural) {
    return fromStructural;
  }
  const fromNoteDenomination = lines.map(noteDenominationCurrencyOf).find((code) => code !== null);
  if (fromNoteDenomination) {
    return fromNoteDenomination;
  }
  const fromFunctional = lines.map(functionalCurrencyOf).find((code) => code !== null) ?? null;
  if (DOLLAR_SIGN_MARK.test(amountText) || DOLLAR_SIGN_MARK.test(structuralText)) {
    return fromFunctional && NON_USD_DOLLAR_CODES.has(fromFunctional) ? fromFunctional : "USD";
  }
  if (fromFunctional) {
    return fromFunctional;
  }
  const noteLines = lines.filter((line) => SKIP_LINE.test(line) && !SHEET_LINE.test(line) && !isScopedCurrencyNote(line));
  const fromNotes = CURRENCY_MARK.find(([pattern]) => pattern.test(noteLines.join("\n")))?.[1];
  if (fromNotes) {
    return fromNotes;
  }
  if (parsedAmountCells.length === 0) {
    const fromProse = CURRENCY_MARK.find(([pattern]) => pattern.test(text))?.[1];
    if (fromProse) {
      return fromProse;
    }
  }
  return language === "id" ? "IDR" : "USD";
}

function openingCashOf(rows: readonly SourceRow[]): CashflowOpening | null {
  const row = rows.find((entry) => OPENING_LABEL.test(entry.label));
  const amount = row?.cells[0]?.amount;
  return row && amount !== undefined ? { label: row.label, amount } : null;
}

/** A row's extra cash-flow fields survive redaction; only its label and period are ever rewritten. */
function redactItems(items: readonly CashflowItem[]): { items: CashflowItem[]; pii: FinancePiiSummary } {
  const guarded = guardFinanceInput({ lineItems: items as unknown as readonly LineItem[] });
  return { items: guarded.lineItems as unknown as CashflowItem[], pii: guarded.pii };
}

/** Category labels are free text, so they are redacted on the same terms as the rows themselves. */
function redactCategories(categories: readonly CashflowCategory[]): {
  categories: CashflowCategory[];
  pii: FinancePiiSummary;
} {
  const asRows: LineItem[] = categories.map((entry) => ({
    label: entry.label,
    period: "",
    amount: 0,
    currency: "",
    category: "other",
  }));
  const guarded = guardFinanceInput({ lineItems: asRows });
  return {
    categories: categories.map((entry, at) => ({ ...entry, label: guarded.lineItems[at]?.label ?? entry.label })),
    pii: guarded.pii,
  };
}

function sourceRows(text: string): SourceRow[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const style = numberStyle(text);
  const collected: SourceRow[] = [];
  for (const block of splitSheetBlocks(lines)) {
    const isLedgerBlock = block.some((line) => LEDGER_LINE.test(line));
    const headerAt = wideHeaderAt(block);
    const above = headerAt >= 0 ? block.slice(0, headerAt) : block;
    const mergedBlockRows = mergeRows([
      ...(headerAt >= 0 ? wideRows(block, headerAt, style, isLedgerBlock) : []),
      ...narrowRows(above, style, isLedgerBlock),
    ]);
    const hasNegativeOperating = mergedBlockRows.some(
      (row) =>
        !row.derived &&
        !OPENING_LABEL.test(row.label) &&
        !isFinancingCategory(row.label) &&
        row.cells.some((cell) => cell.amount < 0),
    );
    const signedSource = isLedgerBlock || hasNegativeOperating;
    collected.push(...mergedBlockRows.map((row) => ({ ...row, signedSource })));
  }
  return mergeRows(collected);
}

function readFigures(body: unknown): string {
  const figures = (body as { figures?: unknown } | null)?.figures;
  if (typeof figures !== "string" || !figures.trim()) {
    throw new ApiError("invalid_request", "figures text is required", 400);
  }
  return figures.trim().slice(0, FIGURES_TEXT_MAX);
}

const UNCONFIRMED_WARNING =
  "Some cost classifications are a rule's best guess; confirm them before the figures are computed";

/**
 * The cash-flow parse hook. It answers with rows to confirm and never with a computed figure, so the
 * owner sees exactly what will be used before a single number is worked out.
 */
export const parseCashflowInput: FinanceTaskParser = async (_tenant: TenantContext, body: unknown) => {
  const source = guardFinanceInput({ figuresText: readFigures(body) });
  const typed = source.figuresText;
  // A sentence such as "Jan in $20,000, out $26,000" is the catalog sample. It becomes the same
  // narrow ledger a sheet already produces, and `cellValue` still reads every amount.
  const ledger = cashflowLedgerFromSentence(typed);
  const rows = sourceRows(typed);
  const sentenceRows =
    ledger && rows.filter((row) => !row.derived && !OPENING_LABEL.test(row.label)).length === 0
      ? sourceRows(ledger)
      : null;
  const readRows = sentenceRows ?? rows;
  const opening = openingCashOf(readRows);
  const categoryRows = readRows.filter((row) => !row.derived && !OPENING_LABEL.test(row.label));
  if (categoryRows.length === 0) {
    throw new ApiError("invalid_finance", "No cash-flow rows could be read from those figures", 422);
  }
  const language: "id" | "en" = INDONESIAN.test(typed) ? "id" : "en";
  // Each category keeps its own figure per period, so the studio can move it between variable, fixed
  // and one-off later and have every derived number fold again from the same place.
  // Honor transaction signs per source sheet block (`Ledger:` marker or negative operating amounts
  // within that block). Unsigned blocks rely on section and label rules; if the combined workbook
  // also contains signed negative rows, unsigned outflow amounts are stored negatively so both
  // initial folding and later studio refolding (`isSignedBook`) keep them on the cash-out side.
  const anyNegativeOperating = categoryRows.some(
    (row) => !isFinancingCategory(row.label) && row.cells.some((cell) => cell.amount < 0),
  );
  const categories: CashflowCategory[] = categoryRows.flatMap((row) => {
    if (row.signedSource) {
      const amountHint =
        row.cells.find((cell) => cell.amount < 0)?.amount ??
        row.cells.find((cell) => cell.amount !== 0)?.amount ??
        row.cells[0]?.amount;
      const classified = classifyCashflowLabel(row.label, { section: row.section, amount: amountHint });
      return [{ ...classified, amounts: row.cells.map((cell) => ({ period: cell.period, amount: cell.amount })) }];
    }
    const split = row.cells.map((cell) => ({ period: cell.period, ...splitUnsignedCell(cell) }));
    const plusAmounts = split.filter((entry) => entry.plusNet > 0);
    const hasNonZeroUnsigned = split.some((entry) => entry.unsignedNet !== 0);
    if (plusAmounts.length > 0 && hasNonZeroUnsigned) {
      const baseClassified = classifyCashflowLabel(row.label, { section: row.section });
      const plusClassified = classifyCashflowLabel(row.label, {
        section: row.section,
        amount: plusAmounts[0]?.plusNet,
      });
      if (baseClassified.kind !== plusClassified.kind) {
        const negateBase = anyNegativeOperating && baseClassified.kind === "outflow";
        const negatePlus = anyNegativeOperating && plusClassified.kind === "outflow";
        return [
          {
            ...baseClassified,
            amounts: split.map((entry) => ({
              period: entry.period,
              amount: negateBase ? -Math.abs(entry.unsignedNet) : entry.unsignedNet,
            })),
          },
          {
            ...plusClassified,
            amounts: plusAmounts.map((entry) => ({
              period: entry.period,
              amount: negatePlus ? -Math.abs(entry.plusNet) : entry.plusNet,
            })),
          },
        ];
      }
    }
    const amountHint = plusAmounts.length > 0 && !hasNonZeroUnsigned ? plusAmounts[0]?.plusNet : undefined;
    const classified = classifyCashflowLabel(row.label, { section: row.section, amount: amountHint });
    const negateForSignedFold = anyNegativeOperating && classified.kind === "outflow";
    return [
      {
        ...classified,
        amounts: row.cells.map((cell) => ({
          period: cell.period,
          amount: negateForSignedFold ? -Math.abs(cell.amount) : cell.amount,
        })),
      },
    ];
  });
  const folds = foldCategories(categories, isSignedBook(categories));
  const order = foldPeriodOrder(categories);
  const currency = currencyOf(typed, language);
  const redactedItems = redactItems(
    cashflowRowsFromFolds({ order, folds, names: CASHFLOW_ROW_NAMES[language], currency, opening }),
  );
  const redactedCategories = redactCategories(categories);
  const unconfirmed = redactedCategories.categories.filter((entry) => entry.confidence < CASHFLOW_CONFIRM_BELOW);
  return {
    // The classification rides on the first row so the studio can show it for confirmation without a
    // second request, and so the rows the reader approved are the rows the maths reads.
    items: redactedItems.items.map((item, at) =>
      at === 0 ? { ...item, classification: redactedCategories.categories } : item,
    ),
    categories: redactedCategories.categories,
    periods: order,
    openingCash: opening?.amount ?? null,
    currency,
    warnings: [...subtotalWarnings(rows, folds), ...(unconfirmed.length === 0 ? [] : [UNCONFIRMED_WARNING])],
    needsConfirmation: true,
    pii: mergeFinancePii(mergeFinancePii(source.pii, redactedItems.pii), redactedCategories.pii),
  } satisfies CashflowParseResult;
};
