/**
 * Column-aware PII scan for Finance inputs.
 *
 * Finance is the one studio whose prompt is almost entirely long digit runs, so the shared scanner
 * (`../security/pii.ts`) refuses anything it cannot justify without context. This file is where the
 * context exists: a sheet has headers, so a column titled `NIK` or `Nama` can be redacted wholesale
 * even though the same digits loose in a sentence would be left alone.
 *
 * A sheet is rarely one table, so the columns are read per *block*: a reimbursement list under a
 * payroll run has its own header and its own shape, and classifying it by the payroll header masked
 * its `Jumlah` amounts as `[npwp]` because column four of the block above was the tax number. The
 * importer already knows where the blocks are (`./import-table/layout.ts`), so this file asks it.
 *
 * Three invariants hold for every function here:
 *  - **Amounts are never touched.** A column the header calls money is not an identifying column,
 *    and a cell the importer's own number reader accepts is never rewritten by anything below —
 *    whatever a free-text regex thinks it sees in the digits.
 *  - **Nothing is mutated.** Rows, items and text come back as new values.
 *  - **A preview is redacted.** A hit reports where something was found, never what it said.
 */
import { PII_MASK, maskPii, scanPii, type PiiFinding, type PiiKind } from "../security/pii";
import { isNikDigits } from "../security/pii-id";
import {
  allowsGroupedAccountBalance,
  classifyFinanceHeader,
  financeHeaderIsAmount,
  financeHeaderNamesIdentifier,
  isAccountBalanceHeader,
  isBankAccountCueHeader,
  isBankAccountDigits,
  isCurrencyFormattedValue,
  isFormattedMoneyValue,
  pseudonymAllocator,
  type FinanceColumnKind,
} from "./pii-columns";
import { isDerivedLabel } from "./import-table/derived";
import { cellKind, findHeaderIndex, splitBlocks } from "./import-table/layout";
import { cellValue } from "./import-table/numbers";
import { isPeriodHeader, isPeriodLabel } from "./import-table/periods";
import { roleOf } from "./line-item-normalise";
import type { LineItem } from "./types";

/** Longest redacted excerpt reported back. A preview is evidence of a hit, not a copy of it. */
export const FINANCE_PII_PREVIEW_MAX = 120;

export type FinancePiiHit = {
  kind: PiiKind;
  /** Sheet position: 0-based row (the header is row 0) and column, plus the header's own text. */
  cell?: { row: number; column: number; header: string };
  /** Position in figures text (0-based line) or in a line-item list (0-based item index). */
  line?: number;
  /** The redacted text, never the original. Previews are shown to the owner and written to no log. */
  preview: string;
};

export type FinancePiiScan<T> = { hits: FinancePiiHit[]; redacted: T };

export type FinancePiiInput =
  | { rows: ReadonlyArray<ReadonlyArray<string>> }
  | { figuresText: string }
  | { lineItems: ReadonlyArray<LineItem> };

/** Digits a value must have before a labelled line will accept it as that kind of identifier. */
const DIGIT_RANGE: Record<FinanceColumnKind | "card" | "id", { min: number; max: number }> = {
  nik: { min: 16, max: 16 },
  npwp: { min: 15, max: 16 },
  account: { min: 8, max: 20 },
  phone: { min: 9, max: 15 },
  card: { min: 13, max: 19 },
  id: { min: 8, max: 20 },
  name: { min: 0, max: Number.POSITIVE_INFINITY },
  email: { min: 0, max: Number.POSITIVE_INFINITY },
};

function previewOf(value: string): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > FINANCE_PII_PREVIEW_MAX ? `${flat.slice(0, FINANCE_PII_PREVIEW_MAX)}…` : flat;
}

/**
 * A cell the importer would read as a figure.
 *
 * Deliberately not a shape of this file's own: the reader that decides what a number is when the
 * sheet is parsed (`./import-table/numbers.ts`) is the reader that decides what a number is when the
 * sheet is redacted, so the two can never drift apart. A hand-rolled pattern here is what let
 * `(Rp1.250.000)` read as free text. Whether a lone `1.250` means a thousand or a decimal does not
 * change *whether* it is a number, so the sheet's own style is not needed to answer this.
 */
function parsesAsAmount(value: string): boolean {
  return cellValue(value) !== null;
}

function wholeCellNik(value: string): boolean {
  const match = /^\s*(?:(?:rp|idr)\s*)?\(?\s*(\d{16})\s*\)?\s*$/i.exec(value);
  return match !== null && isNikDigits(match[1] ?? "");
}

function amountShapedPii(value: string): boolean {
  return scanPii(value).length > 0 || wholeCellNik(value);
}

/** The kinds the shared scanner found in one piece of free text, in first-seen order. */
function freeTextKinds(value: string): PiiKind[] {
  return [...new Set(scanPii(value).map((finding) => finding.kind))];
}

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

/**
 * A name or an email column never rewrites a figure: the header was wrong, the number is not. A row's
 * own total is not a person either — "TOTAL GAJI" pseudonymised to "Karyawan 9" reads as a ninth
 * employee, and the one word that said the row was a sum is gone.
 */
function redactColumnCell(value: string, kind: FinanceColumnKind, pseudonym: (name: string) => string): string {
  if (value.trim() === "" || ((kind === "name" || kind === "email") && parsesAsAmount(value) && !amountShapedPii(value))) {
    return value;
  }
  if (kind === "name" && isDerivedLabel(value)) {
    return value;
  }
  return kind === "name" ? pseudonym(value) : PII_MASK[kind];
}

/** What one block's header says about its own columns. No other block's rows ever read these. */
type ColumnRules = {
  readonly header: ReadonlyArray<string>;
  readonly kinds: ReadonlyArray<FinanceColumnKind | null>;
};

function columnRules(header: ReadonlyArray<string>): ColumnRules {
  return { header, kinds: header.map((cell) => classifyFinanceHeader(cell)) };
}

type RowRuleInfo = {
  readonly rules: ColumnRules | null;
  readonly isHeader: boolean;
};

const SHORT_NUMERIC_HEADER_RE = /^\d{1,4}$/;

/**
 * True when `row` is genuinely a column-header row above `body` rather than a headerless
 * key-value data row (`["BCA", "1234567890"]`, `["Employee Name", "Budi Santoso"]`). Genuine
 * header rows never hold account/ID-length digit runs; multi-column tables with at least one
 * recognized period/amount/identifier column heading may still carry short numeric column labels
 * (such as `Item | 2024 | 2025 | 1` or `Item | Actual | 1`).
 */
function looksLikeHeaderRow(
  row: ReadonlyArray<string>,
  body: ReadonlyArray<ReadonlyArray<string>>,
): boolean {
  if (body.length === 0) {
    return false;
  }
  const filled = row.filter((cell) => cell.trim() !== "");
  if (filled.length < 2) {
    return false;
  }
  if (
    row.some(
      (cell) => !isPeriodLabel(cell) && !isPeriodHeader(cell) && isBankAccountDigits(cell),
    )
  ) {
    return false;
  }
  const hasNamedColumnHeader = row.some(
    (cell) =>
      financeHeaderIsAmount(cell) ||
      classifyFinanceHeader(cell) !== null ||
      isPeriodHeader(cell) ||
      isPeriodLabel(cell),
  );
  if (filled.length >= 3) {
    const numericCells = filled.filter((cell) => cellKind(cell) === "number");
    if (numericCells.length === 0) {
      return true;
    }
    return (
      hasNamedColumnHeader &&
      filled.length - numericCells.length >= 2 &&
      numericCells.every((cell) => SHORT_NUMERIC_HEADER_RE.test(cell.trim()))
    );
  }
  const [labelCell = "", valueCell = ""] = filled;
  if (cellKind(valueCell) === "number") {
    return false;
  }
  if (
    financeHeaderIsAmount(valueCell) ||
    classifyFinanceHeader(valueCell) !== null ||
    isPeriodHeader(valueCell) ||
    isPeriodLabel(valueCell)
  ) {
    return true;
  }
  return maskCuedValue(labelCell, valueCell).kinds.length === 0;
}

/**
 * One entry per row: the rules of the block that row sits in, or `null` for a row that has no
 * columns of its own — anything above the first header, and every header row itself. A genuine
 * header names the columns, so it is never read as one of them, never pairs adjacent headers as
 * label+value PII cues, and never carries a pseudonym.
 */
function rowRuleInfo(rows: ReadonlyArray<ReadonlyArray<string>>): RowRuleInfo[] {
  const headerAt = findHeaderIndex(rows);
  const blocks = splitBlocks(rows[headerAt] ?? [], rows.slice(headerAt + 1));
  const firstHeaderIsReal = looksLikeHeaderRow(
    rows[headerAt] ?? [],
    blocks[0]?.body ?? [],
  );
  const below: RowRuleInfo[] = blocks.flatMap((block, at) => {
    const headerIsReal = at === 0 ? firstHeaderIsReal : looksLikeHeaderRow(block.header, block.body);
    const rules = headerIsReal ? columnRules(block.header) : null;
    // Every block after the first opens with a header row of its own, which the split consumed.
    return [
      ...(at === 0 ? [] : [{ rules: null, isHeader: headerIsReal }]),
      ...block.body.map(() => ({ rules, isHeader: false })),
    ];
  });
  return [
    ...rows.slice(0, headerAt).map(() => ({ rules: null, isHeader: false })),
    ...(headerAt < rows.length ? [{ rules: null, isHeader: firstHeaderIsReal }] : []),
    ...below,
  ];
}

const TRAILING_PAREN_RE = /\s*\(([^()]+)\)\s*$/;
const PAREN_MONEY_VETO_RE =
  /\b(?:saldo|balance|kas|cash|dividends?|revenue|pendapatan|profit|laba|loss|rugi|total|subtotal|jumlah|amount|nilai|value|fee|biaya|beban|expense|cost|interest|bunga)\b/i;

const PAYROLL_BANK_QUALIFIER_RE = /\b(?:payroll|transfer|tujuan|destination)\b/i;
const GENERIC_ACCOUNT_SLOT_HEADER_RE =
  /^(?:no\.?|nomor|number|num|#|id|kode|code|ref(?:erence)?|destination|tujuan|target|beneficiary|recipient|route|routing|payout\s+destination|bank\s+destination|bank\s+details?|details?|info)$/i;

function isProtectedAccountMoney(label: string, value: string): boolean {
  return isCurrencyFormattedValue(value) || (allowsGroupedAccountBalance(label) && isFormattedMoneyValue(value));
}

function rowHasPersonColumn(rule: ColumnRules | null): boolean {
  return (
    rule?.kinds.some((k) => k === "name" || k === "nik" || k === "npwp" || k === "email" || k === "phone") === true
  );
}

function adjacentBankColumn(rule: ColumnRules | null, column: number, prevCell: string): boolean {
  if (!rule || column <= 0 || prevCell.trim() === "") {
    return false;
  }
  const prevHeader = (rule.header[column - 1] ?? "").trim().replace(/_/g, " ");
  return /\bbank\b/i.test(prevHeader) && !financeHeaderIsAmount(prevHeader);
}

function isGenericAccountSlotHeader(header: string): boolean {
  return GENERIC_ACCOUNT_SLOT_HEADER_RE.test(header.trim().replace(/_/g, " "));
}

/**
 * True when a table column has positive evidence of being an account-number slot (headerless row,
 * blank or non-period numeric header, or explicit account/routing slot heading such as `Number`,
 * `No.`, `Destination`, `Tujuan`, `Beneficiary`, `Route`, `Details`). Arbitrary named columns
 * beside a bank name (such as `Take Home`, `Withdrawal`, `Deposit`) stay protected as figures.
 */
function allowsRowBankCue(rule: ColumnRules | null, headerText: string): boolean {
  if (rule === null) {
    return true;
  }
  const trimmed = headerText.trim();
  if (financeHeaderIsAmount(trimmed)) {
    return false;
  }
  if (trimmed === "" || isGenericAccountSlotHeader(trimmed)) {
    return true;
  }
  return parsesAsAmount(trimmed) && !isPeriodHeader(trimmed) && !isPeriodLabel(trimmed);
}

/**
 * Shared row-slot identifier classification used by both {@link scanRow} and
 * {@link financeIdentifierCells} under generic headings (`Number`, `Details`). Requires a positive
 * row-level identifier header (never `Rekening Koran`) and rejects currency- or separator-formatted
 * monetary cells (`Rp 125.512.345`).
 */
function rowSlotIdentifierKind(
  rule: ColumnRules | null,
  header: string,
  rowLabel: string,
  cell: string,
): FinanceColumnKind | null {
  if (!allowsRowBankCue(rule, header)) {
    return null;
  }
  const rowKind = classifyFinanceHeader(rowLabel);
  if (rowKind === null || rowKind === "name" || rowKind === "email") {
    return null;
  }
  if (rowKind === "account" && !isBankAccountDigits(cell)) {
    return null;
  }
  if (rowKind !== "account" && isCurrencyFormattedValue(cell)) {
    return null;
  }
  return fitsDigitRange(cell, rowKind) ? rowKind : null;
}

function cueVariants(cue: string): string[] {
  const trimmed = cue.trim();
  if (trimmed === "" || isAccountBalanceHeader(trimmed) || financeHeaderIsAmount(trimmed)) {
    return [];
  }
  const normalized = trimmed.replace(/_/g, " ");
  const match = TRAILING_PAREN_RE.exec(normalized);
  const parenContent = match?.[1] ?? "";
  if (
    match &&
    (classifyFinanceHeader(parenContent) === "account" ||
      (!PAREN_MONEY_VETO_RE.test(parenContent) && !financeHeaderIsAmount(parenContent)))
  ) {
    const base = normalized.slice(0, match.index).trim();
    if (base !== "" && !isAccountBalanceHeader(base) && !financeHeaderIsAmount(base)) {
      return [normalized, base];
    }
  }
  return [normalized];
}

/**
 * Shared-scanner findings inside `value` once it is paired with its preceding `cue` (for example a
 * bank name such as `BCA: 1234567890`, `BCA (Payroll): 1234567890`, or `BCA=1234567890`, or an
 * explicit account/transfer label). Findings confined to `cue` itself (such as an email inside a
 * row label) are ignored, and genuine account-balance headers (`Saldo Rekening`) do not turn
 * balance figures into account numbers.
 */
function cuedValueFindings(cue: string, value: string): PiiFinding[] {
  const trimmedVal = value.trim();
  if (trimmedVal === "") {
    return [];
  }
  for (const variant of cueVariants(cue)) {
    const prefix = `${variant}: `;
    const findings = scanPii(`${prefix}${trimmedVal}`).filter(
      (finding) => finding.index + finding.match.length > prefix.length,
    );
    if (findings.length > 0) {
      return findings;
    }
  }
  return [];
}

function maskCuedValue(
  cue: string,
  value: string,
  options: { readonly ignoreSignedSpacePhone?: boolean } = {},
): { masked: string; kinds: PiiKind[] } {
  const leadingLen = value.length - value.trimStart().length;
  const trimmedVal = value.slice(leadingLen);
  if (trimmedVal.trim() === "") {
    return { masked: value, kinds: [] };
  }
  for (const variant of cueVariants(cue)) {
    const prefix = `${variant}: `;
    const findings = scanPii(`${prefix}${trimmedVal}`).filter(
      (finding) =>
        finding.index + finding.match.length > prefix.length &&
        !(options.ignoreSignedSpacePhone && finding.kind === "phone" && isSignedSpaceGroupedAmount(trimmedVal)),
    );
    if (findings.length === 0) {
      continue;
    }
    let out = "";
    let cursor = 0;
    const kinds: PiiKind[] = [];
    for (const finding of findings) {
      const start = Math.max(0, finding.index - prefix.length) + leadingLen;
      const end = Math.min(value.length, finding.index + finding.match.length - prefix.length + leadingLen);
      if (start < cursor || end <= start) {
        continue;
      }
      out += value.slice(cursor, start) + PII_MASK[finding.kind];
      cursor = end;
      if (!kinds.includes(finding.kind)) {
        kinds.push(finding.kind);
      }
    }
    out += value.slice(cursor);
    return { masked: out, kinds };
  }
  return { masked: value, kinds: [] };
}

function identifierHeaderMaskKind(header: string): PiiKind | null {
  const classified = classifyFinanceHeader(header);
  if (classified !== null) {
    return classified;
  }
  if (!financeHeaderNamesIdentifier(header)) {
    return null;
  }
  return /\bcard\b|\bkartu\b/i.test(header.replace(/_/g, " ")) ? "card" : "id";
}

/**
 * Which cells sit under a header that positively named an identifying column, or carry a value
 * recognized as PII once paired with its column header or row label (such as a bank name like
 * `BCA` next to an account number).
 *
 * The privacy guard's safety net reads this (`packages/host/src/finance-privacy.ts`): a `true` is
 * permission to rewrite the cell and nothing more, and every `false` cell that held a figure before
 * redaction has to still hold it after — whatever a later change to a pattern in here decides.
 */
export function financeIdentifierCells(rows: ReadonlyArray<ReadonlyArray<string>>): boolean[][] {
  const infos = rowRuleInfo(rows);
  return rows.map((row, index) =>
    row.map((cell, column) => {
      const info = infos[index];
      const rule = info?.rules ?? null;
      const isHeader = info?.isHeader === true;
      if (rule && ((rule.kinds[column] ?? null) !== null || financeHeaderNamesIdentifier(rule.header[column] ?? ""))) {
        return true;
      }
      const header = rule?.header[column] ?? "";
      const rowLabel = rowLabelText(row, column);
      const prevCell = column > 0 ? (row[column - 1] ?? "") : "";
      const isAmountContext =
        rule !== null &&
        (rule.kinds[column] ?? null) === null &&
        financeHeaderIsAmount(header) &&
        !financeHeaderNamesIdentifier(header) &&
        isFinanceLineLabel(rowLabel);
      const ignoreSignedSpacePhone = isAmountContext && isSignedSpaceGroupedAmount(cell);
      const allowPayrollWord = rowHasPersonColumn(rule);
      if (
        rule &&
        (maskCuedValue(header, cell, { ignoreSignedSpacePhone }).kinds.length > 0 ||
          (isBankAccountCueHeader(header, { allowPayrollWord }) &&
            isBankAccountDigits(cell) &&
            !isFinanceLineLabel(rowLabel)))
      ) {
        return true;
      }
      if (!isHeader && rowSlotIdentifierKind(rule, header, rowLabel, cell) !== null) {
        return true;
      }
      if (
        !isHeader &&
        allowsRowBankCue(rule, header) &&
        (maskCuedValue(rowLabel, cell, { ignoreSignedSpacePhone }).kinds.length > 0 ||
          (prevCell !== rowLabel && maskCuedValue(prevCell, cell, { ignoreSignedSpacePhone }).kinds.length > 0) ||
          (!isFinanceLineLabel(rowLabel) &&
            isBankAccountDigits(cell) &&
            (isBankAccountCueHeader(rowLabel) ||
              (prevCell !== rowLabel && isBankAccountCueHeader(prevCell)) ||
              (adjacentBankColumn(rule, column, prevCell) && isGenericAccountSlotHeader(header)))))
      ) {
        return true;
      }
      return false;
    }),
  );
}

function rowLabelText(row: ReadonlyArray<string>, column: number): string {
  for (let i = 0; i < column; i += 1) {
    const cell = (row[i] ?? "").trim();
    if (cell !== "" && !/^\d+$/.test(cell)) {
      return cell;
    }
  }
  return "";
}

/**
 * Word-bounded English & Indonesian financial statement line-item categories that appear in P&L,
 * balance-sheet, and cash-flow imports without carrying a literal money noun ("Utilities",
 * "Insurance", "Marketing", "Listrik", "Penyusutan", etc.). Uses strict word boundaries so party
 * names like "Vendor A", "Barry Co", or "Carrier Corp" never match.
 */
const FINANCE_LINE_CATEGORY_RE =
  /\b(?:utilities|utility|utilitas|listrik|electricity|water|internet|insurance|asuransi|marketing|pemasaran|promosi|iklan|advertising|software|saas|subscription|subscriptions|mrr|arr|turnover|receipts?|materials?|overhead|direct\s+costs?|operating|transport|transportasi|logistics|distribusi|distribution|travel|perjalanan|supplies|perlengkapan|maintenance|pemeliharaan|administration|administrasi|office|legal|audit|consulting|hosting|infrastructure|cloud|servers?|shipping|freight|packaging|warehouse|warehousing|fulfillment|treasury|loans?|pinjaman|borrowings?|mortgage|obligasi|retained\s+earnings|accrued|akrual|aktiva|inventaris|penyusutan|penerimaan|beban\s+usaha|beban\s+operasional|bahan\s+baku|tenaga\s+kerja|biaya\s+produksi|harga\s+pokok)\b/i;

function isFinanceLineLabel(label: string): boolean {
  const trimmed = label.trim();
  if (trimmed === "" || financeHeaderNamesIdentifier(trimmed)) {
    return false;
  }
  return financeHeaderIsAmount(trimmed) || roleOf(trimmed) !== null || FINANCE_LINE_CATEGORY_RE.test(trimmed);
}

/**
 * Which cells sit in a positively recognized financial amount context: a non-identifier amount
 * column (e.g. `Actual`, `Budget`, `Revenue`, `2024`, `salary_idr`) whose row label ALSO
 * positively names a financial line item or expense category (e.g. `Sales`, `COGS`, `Utilities`,
 * `Beban Telepon`) rather than an arbitrary party/contact label (`Vendor A`, `Balance inquiry phone`).
 *
 * Shared between {@link scanRow} and `restoreFinanceAmounts` (`packages/host/src/finance-privacy.ts`)
 * so ambiguous plus-and-space grouped amounts (`+23 960 123 456`) survive under financial rows while
 * stray international phones (`+62 812 345 678` on a vendor/contact row, even under a financial
 * section heading) stay masked before `narrowLines` strips formatting into bare digits.
 */
export function financeAmountCells(rows: ReadonlyArray<ReadonlyArray<string>>): boolean[][] {
  const infos = rowRuleInfo(rows);
  return rows.map((row, index) =>
    row.map((_cell, column) => {
      const rule = infos[index]?.rules ?? null;
      const header = rule?.header[column] ?? "";
      const rowLabel = rowLabelText(row, column);
      return (
        rule !== null &&
        financeHeaderIsAmount(header) &&
        !financeHeaderNamesIdentifier(header) &&
        isFinanceLineLabel(rowLabel)
      );
    }),
  );
}

const HORIZ_WS = "[ \\t\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000\\ufeff]";
const SIGNED_SPACE_AMOUNT_RE = new RegExp(
  `^\\s*\\(?${HORIZ_WS}*(?:(?:[A-Za-z]{3}\\.?|rp|\\$|€|£|¥)${HORIZ_WS}*)?\\+\\d{1,3}(?:${HORIZ_WS}\\d{3})+(?:[.,]\\d{1,2})?(?:${HORIZ_WS}*(?:%|idr|usd|eur|gbp|sgd|jpy|aud))?${HORIZ_WS}*\\)?\\s*$`,
  "i",
);

/**
 * True for a plus-signed, 3-digit-space-grouped figure (e.g. `+23 960 123 456`,
 * `+1\u00a0234\u00a0567\u00a0890`, `Rp +23 960 000 000`) that matches both Finance's number
 * parser and the generic phone detector. Rejects cards, NIKs, local `08xx` numbers, and 4-digit
 * phone groups such as `+1 212 555 0199`.
 */
export function isSignedSpaceGroupedAmount(value: string): boolean {
  const trimmed = value.trim();
  const balancedParens =
    (trimmed.startsWith("(") && trimmed.endsWith(")")) || (!trimmed.startsWith("(") && !trimmed.endsWith(")"));
  return balancedParens && SIGNED_SPACE_AMOUNT_RE.test(trimmed);
}

type RowContext = {
  readonly rules: ColumnRules | null;
  readonly isHeader: boolean;
  readonly pseudonym: (name: string) => string;
};

function scanRow(row: ReadonlyArray<string>, rowIndex: number, context: RowContext, hits: FinancePiiHit[]): string[] {
  const { rules, isHeader, pseudonym } = context;
  return row.map((cell, column) => {
    const where = { row: rowIndex, column, header: rules?.header[column] ?? "" };
    const kind = rules?.kinds[column] ?? null;
    if (kind) {
      if (kind === "name" && parsesAsAmount(cell) && amountShapedPii(cell)) {
        // Numeric identifiers (NIK, card, phone) in an employee-name column get stable, distinct,
        // parser-safe pseudonyms so payroll registers retain every pay column and pasted tables
        // avoid `[...]` section-tag collisions, while reporting the true detected identifier kind.
        const detected = wholeCellNik(cell) && scanPii(cell).length === 0 ? (["nik"] as const) : freeTextKinds(cell);
        const redacted = pseudonym(cell);
        for (const found of detected.length > 0 ? detected : (["name"] as const)) {
          hits.push({ kind: found, cell: where, preview: previewOf(redacted) });
        }
        return redacted;
      }
      if (kind === "email" && parsesAsAmount(cell) && amountShapedPii(cell)) {
        // Numeric identifiers inside an email column fall through to the identifier maskers below.
      } else {
        const redacted = redactColumnCell(cell, kind, pseudonym);
        if (redacted !== cell) {
          hits.push({ kind, cell: where, preview: previewOf(redacted) });
        }
        return redacted;
      }
    }
    // The column was not named as an identifier, so a cell that reads as a number is a figure and
    // nothing below may rewrite it — except amount-shaped identifiers (NIKs, cards, phones). When
    // the column header positively names an amount (e.g. `Actual`, `Budget`, `Revenue`, `2024`) and
    // the row label itself identifies a financial line item or expense category (and neither names
    // an identifier), plus-and-space grouped amounts (`+23 960 123 456`) resolve as figures while
    // cards, NIKs, non-financial vendor phones, and 4-digit phone shapes stay masked.
    const headerText = rules?.header[column] ?? "";
    const rowLabel = rowLabelText(row, column);
    const isAmountContext =
      kind === null &&
      rules !== null &&
      financeHeaderIsAmount(headerText) &&
      !financeHeaderNamesIdentifier(headerText) &&
      isFinanceLineLabel(rowLabel);
    const allowSignedAmount = isAmountContext && isSignedSpaceGroupedAmount(cell);

    // Mask values recognized as PII when paired with their column header (e.g. `BCA`, `Mandiri`,
    // `Account`), including bank-cued account numbers ending in `0000` on non-financial rows, or
    // with a row label / adjacent cell when the column has no semantic heading (`Number`, headerless).
    const headerCued =
      kind === null && rules !== null
        ? maskCuedValue(headerText, cell, { ignoreSignedSpacePhone: allowSignedAmount })
        : { masked: cell, kinds: [] };
    if (headerCued.kinds.length > 0) {
      for (const found of headerCued.kinds) {
        hits.push({ kind: found, cell: where, preview: previewOf(headerCued.masked) });
      }
      return headerCued.masked;
    }
    if (
      kind === null &&
      rules !== null &&
      isBankAccountCueHeader(headerText, { allowPayrollWord: rowHasPersonColumn(rules) }) &&
      isBankAccountDigits(cell) &&
      !isFinanceLineLabel(rowLabel)
    ) {
      hits.push({ kind: "account", cell: where, preview: PII_MASK.account });
      return PII_MASK.account;
    }
    const prevCell = column > 0 ? (row[column - 1] ?? "") : "";
    const rowCueAllowed = !isHeader && kind === null && allowsRowBankCue(rules, headerText);
    const rowSlotKind = !isHeader && kind === null ? rowSlotIdentifierKind(rules, headerText, rowLabel, cell) : null;
    if (rowSlotKind !== null) {
      hits.push({ kind: rowSlotKind, cell: where, preview: PII_MASK[rowSlotKind] });
      return PII_MASK[rowSlotKind];
    }
    const rowCued = rowCueAllowed
      ? maskCuedValue(rowLabel, cell, { ignoreSignedSpacePhone: allowSignedAmount })
      : { masked: cell, kinds: [] };
    if (rowCued.kinds.length > 0) {
      for (const found of rowCued.kinds) {
        hits.push({ kind: found, cell: where, preview: previewOf(rowCued.masked) });
      }
      return rowCued.masked;
    }
    const prevCued =
      rowCueAllowed && prevCell !== rowLabel
        ? maskCuedValue(prevCell, cell, { ignoreSignedSpacePhone: allowSignedAmount })
        : { masked: cell, kinds: [] };
    if (prevCued.kinds.length > 0) {
      for (const found of prevCued.kinds) {
        hits.push({ kind: found, cell: where, preview: previewOf(prevCued.masked) });
      }
      return prevCued.masked;
    }
    if (
      rowCueAllowed &&
      !isFinanceLineLabel(rowLabel) &&
      isBankAccountDigits(cell) &&
      (isBankAccountCueHeader(rowLabel) ||
        (prevCell !== rowLabel && isBankAccountCueHeader(prevCell)) ||
        (adjacentBankColumn(rules, column, prevCell) && isGenericAccountSlotHeader(headerText)))
    ) {
      hits.push({ kind: "account", cell: where, preview: PII_MASK.account });
      return PII_MASK.account;
    }

    if (parsesAsAmount(cell) && (!amountShapedPii(cell) || allowSignedAmount)) {
      return cell;
    }
    if (wholeCellNik(cell) && scanPii(cell).length === 0) {
      hits.push({ kind: "nik", cell: where, preview: PII_MASK.nik });
      return PII_MASK.nik;
    }
    const masked = maskPii(cell);
    if (masked === cell) {
      return cell;
    }
    for (const found of freeTextKinds(cell)) {
      hits.push({ kind: found, cell: where, preview: previewOf(masked) });
    }
    return masked;
  });
}

/** One allocator for the whole sheet, so a person who reappears in a later block keeps their number. */
function scanRows(rows: ReadonlyArray<ReadonlyArray<string>>): FinancePiiScan<string[][]> {
  const infos = rowRuleInfo(rows);
  const pseudonym = pseudonymAllocator();
  const hits: FinancePiiHit[] = [];
  const redacted = rows.map((row, index) => {
    const info = infos[index];
    return scanRow(row, index, { rules: info?.rules ?? null, isHeader: info?.isHeader === true, pseudonym }, hits);
  });
  return { hits, redacted };
}

// ---------------------------------------------------------------------------------------------
// Figures text
// ---------------------------------------------------------------------------------------------

/** Below this a stray `|` in prose is not a table, and the per-line rules are the safer reading. */
const PIPE_TABLE_MIN_LINES = 2;

function scanRegisterEntry(rawEntry: string, rowLabel: string): { text: string; kinds: PiiKind[] } {
  if (rawEntry.trim() === "") {
    return { text: rawEntry, kinds: [] };
  }
  const eq = rawEntry.indexOf("=");
  if (eq <= 0) {
    const masked = maskPii(rawEntry);
    return masked === rawEntry ? { text: rawEntry, kinds: [] } : { text: masked, kinds: freeTextKinds(rawEntry) };
  }
  const rawLeft = rawEntry.slice(0, eq);
  const rawRight = rawEntry.slice(eq + 1);
  const leftTrim = rawLeft.trim();
  const key = leftTrim.startsWith("+") ? leftTrim.slice(1).trim() : leftTrim;
  const val = rawRight.trim();
  if (key === "") {
    const masked = maskPii(rawEntry);
    return masked === rawEntry ? { text: rawEntry, kinds: [] } : { text: masked, kinds: freeTextKinds(rawEntry) };
  }

  const kinds: PiiKind[] = [];
  const pushKind = (kind: PiiKind) => {
    if (!kinds.includes(kind)) {
      kinds.push(kind);
    }
  };

  // Mask any free-text PII embedded in the column key itself.
  const maskedLeft = maskPii(rawLeft);
  if (maskedLeft !== rawLeft) {
    for (const found of freeTextKinds(rawLeft)) {
      pushKind(found);
    }
  }

  const leadingWs = rawRight.slice(0, rawRight.length - rawRight.trimStart().length);
  const trailingWs = rawRight.slice(rawRight.trimEnd().length);

  // Mask entries whose column header explicitly names an identifier (`Phone`, `No. Rekening`,
  // `NIK`, `Credit Card`, `Tax ID`, `Nama`, `Email`). For card/tax-id headers that are not in
  // `FinanceColumnKind`, require identifier digit length or detected PII so short expense figures
  // under a payment-method column (e.g. `Credit Card=500000`) are not clobbered.
  const headerKind = identifierHeaderMaskKind(key);
  if (headerKind !== null && val !== "") {
    if (headerKind === "card" || headerKind === "id") {
      if (fitsDigitRange(val, headerKind) || amountShapedPii(val)) {
        pushKind(headerKind);
        return { text: `${maskedLeft}=${leadingWs}${PII_MASK[headerKind]}${trailingWs}`, kinds };
      }
    } else if ((headerKind === "name" || headerKind === "email") && parsesAsAmount(val) && amountShapedPii(val)) {
      const detected = wholeCellNik(val) && scanPii(val).length === 0 ? (["nik"] as const) : freeTextKinds(val);
      const maskKind = detected[0] ?? headerKind;
      for (const found of detected.length > 0 ? detected : [headerKind]) {
        pushKind(found);
      }
      return { text: `${maskedLeft}=${leadingWs}${PII_MASK[maskKind]}${trailingWs}`, kinds };
    } else {
      pushKind(headerKind);
      return { text: `${maskedLeft}=${leadingWs}${PII_MASK[headerKind]}${trailingWs}`, kinds };
    }
  }

  const allowSignedAmount =
    isFinanceLineLabel(rowLabel) &&
    financeHeaderIsAmount(key) &&
    !financeHeaderNamesIdentifier(key) &&
    isSignedSpaceGroupedAmount(val);

  if (wholeCellNik(val) && scanPii(val).length === 0) {
    pushKind("nik");
    return { text: `${maskedLeft}=${leadingWs}${PII_MASK.nik}${trailingWs}`, kinds };
  }

  // Pair the register column header with its value so bank-cued account numbers (`BCA=1234567890`,
  // `BCA=1234560000`, `Payroll BCA=1234560000`) and account labels (`Account=1234567890`) are masked
  // before Finance parses them as money or hands the line to prose parsing, while bank movement
  // headers (`BCA Payment`, `BRI Payout`) keep their payment figures intact.
  const allowPayrollBankCue =
    classifyFinanceHeader(rowLabel) === "name" || /\b(?:payroll|gaji)\b/i.test(rowLabel.replace(/_/g, " "));
  if (isBankAccountCueHeader(key, { allowPayrollWord: allowPayrollBankCue }) && isBankAccountDigits(val)) {
    pushKind("account");
    return { text: `${maskedLeft}=${leadingWs}${PII_MASK.account}${trailingWs}`, kinds };
  }
  const cued = maskCuedValue(key, rawRight, { ignoreSignedSpacePhone: allowSignedAmount });
  if (cued.kinds.length > 0) {
    for (const found of cued.kinds) {
      pushKind(found);
    }
    return { text: `${maskedLeft}=${cued.masked}`, kinds };
  }

  if (parsesAsAmount(val) && (!amountShapedPii(val) || allowSignedAmount)) {
    return { text: `${maskedLeft}=${rawRight}`, kinds };
  }

  const maskedRight = maskPii(rawRight);
  if (maskedRight !== rawRight) {
    for (const found of freeTextKinds(rawRight)) {
      pushKind(found);
    }
  }
  return { text: `${maskedLeft}=${maskedRight}`, kinds };
}

/**
 * Redacts a register-formatted line (`Label: LeadAmount {Col1=Val1; Col2=Val2}`) per slot so
 * genuine payroll/register figures survive a second redaction pass while PII in the label, the
 * lead figure (including bank-cued account numbers like `BCA: 1234567890`), or any brace column
 * (`{BCA=1234567890}`, `{Phone=...}`, `{No. Rekening=...}`) is masked with its cue intact.
 */
function scanRegisterLine(line: string, index: number, hits: FinancePiiHit[]): string | null {
  const open = line.indexOf("{");
  const close = line.lastIndexOf("}");
  if (open <= 0 || close <= open || line.slice(close + 1).trim() !== "") {
    return null;
  }
  const at = line.lastIndexOf(":", open - 1);
  if (at <= 0) {
    return null;
  }
  const label = line.slice(0, at);
  const leadSlice = line.slice(at + 1, open);
  const lead = leadSlice.trim();
  const inner = line.slice(open + 1, close);
  if (inner.trim() === "" || inner.includes("{") || inner.includes("}")) {
    return null;
  }
  const leadIsAmount = parsesAsAmount(lead);
  const labelKind = identifierHeaderMaskKind(label);
  if (!leadIsAmount && (labelKind === "name" || labelKind === "email")) {
    return null;
  }
  const rawEntries = inner.split(";");
  const hasPair = rawEntries.some((entry) => {
    const trimmed = entry.trim();
    const eq = trimmed.indexOf("=");
    return eq > 0 && trimmed.slice(0, eq).replace(/^\+/, "").trim() !== "" && trimmed.slice(eq + 1).trim() !== "";
  });
  if (!hasPair) {
    return null;
  }

  const lineKinds: PiiKind[] = [];
  const pushKind = (kind: PiiKind) => {
    if (!lineKinds.includes(kind)) {
      lineKinds.push(kind);
    }
  };

  const maskedLabel = maskPii(label);
  if (maskedLabel !== label) {
    for (const found of freeTextKinds(label)) {
      pushKind(found);
    }
  }

  const scannedEntries = rawEntries.map((entry) => scanRegisterEntry(entry, label));
  const maskedEntries = scannedEntries.map((scanned) => {
    for (const found of scanned.kinds) {
      pushKind(found);
    }
    return scanned.text;
  });

  // When a multi-column bank register (e.g. `Bank | Withdrawal | Deposit | Reversal`, or any custom
  // numeric columns with >= 2 clean amount columns) is serialized into register form
  // (`BCA: 1122300000 {Withdrawal=1250000000; Deposit=1375000000; Reversal=1122300000}`), the lead
  // figure repeats one of the clean, non-identifier numeric brace columns verbatim.
  const cleanNumericEntries = rawEntries.flatMap((rawEntry, entryIndex) => {
    const scanned = scannedEntries[entryIndex];
    if (!scanned || scanned.kinds.length > 0) {
      return [];
    }
    const eq = rawEntry.indexOf("=");
    if (eq <= 0) {
      return [];
    }
    const key = rawEntry.slice(0, eq).trim().replace(/^\+/, "").trim();
    const val = rawEntry.slice(eq + 1).trim();
    if (
      key === "" ||
      identifierHeaderMaskKind(key) !== null ||
      isBankAccountCueHeader(key) ||
      !parsesAsAmount(val) ||
      amountShapedPii(val)
    ) {
      return [];
    }
    return [{ key, val }];
  });
  const leadMatchesAmountColumn =
    leadIsAmount &&
    cleanNumericEntries.some(
      (entry) => entry.val === lead && (financeHeaderIsAmount(entry.key) || cleanNumericEntries.length >= 2),
    );

  let maskedLeadSlice = leadSlice;
  const leadingWs = leadSlice.slice(0, leadSlice.length - leadSlice.trimStart().length);
  const trailingWs = leadSlice.slice(leadSlice.trimEnd().length);
  const allowSignedLead = isFinanceLineLabel(label) && isSignedSpaceGroupedAmount(lead);

  if (
    labelKind !== null &&
    labelKind !== "name" &&
    labelKind !== "email" &&
    !(labelKind === "account" && isProtectedAccountMoney(label, lead)) &&
    fitsDigitRange(lead, labelKind)
  ) {
    maskedLeadSlice = `${leadingWs}${PII_MASK[labelKind]}${trailingWs}`;
    pushKind(labelKind);
  } else if (wholeCellNik(lead) && scanPii(lead).length === 0) {
    maskedLeadSlice = `${leadingWs}${PII_MASK.nik}${trailingWs}`;
    pushKind("nik");
  } else if (
    !leadMatchesAmountColumn &&
    isBankAccountCueHeader(label, { allowPayrollWord: true }) &&
    isBankAccountDigits(lead)
  ) {
    maskedLeadSlice = `${leadingWs}${PII_MASK.account}${trailingWs}`;
    pushKind("account");
  } else if (!leadMatchesAmountColumn) {
    const cuedLead = maskCuedValue(label, leadSlice, { ignoreSignedSpacePhone: allowSignedLead });
    if (cuedLead.kinds.length > 0) {
      maskedLeadSlice = cuedLead.masked;
      for (const found of cuedLead.kinds) {
        pushKind(found);
      }
    } else if (!leadIsAmount || (amountShapedPii(lead) && !allowSignedLead)) {
      const maskedLead = maskPii(leadSlice);
      if (maskedLead !== leadSlice) {
        maskedLeadSlice = maskedLead;
        for (const found of freeTextKinds(leadSlice)) {
          pushKind(found);
        }
      }
    }
  }

  const redacted = `${maskedLabel}:${maskedLeadSlice}{${maskedEntries.join(";")}}${line.slice(close + 1)}`;
  for (const found of lineKinds) {
    hits.push({ kind: found, line: index, preview: previewOf(redacted) });
  }
  return redacted;
}

/**
 * `Nama karyawan: Budi` — the words before the colon are the only header a pasted line ever has.
 * The value has to fit the kind as well: "Karyawan 1 (Jan): 12000000" is a payroll amount, and a
 * label that happens to say "karyawan" must not cost it its digits.
 */
function redactLabelledLine(line: string): { text: string; kind: FinanceColumnKind } | null {
  const at = line.indexOf(":");
  if (at <= 0) {
    return null;
  }
  const label = line.slice(0, at);
  const kind = classifyFinanceHeader(label);
  const value = line.slice(at + 1).trim();
  if (!kind || value === "") {
    return null;
  }
  if (kind === "account" && isProtectedAccountMoney(label, value)) {
    return null;
  }
  if (kind === "name" || kind === "email") {
    return parsesAsAmount(value) ? null : { text: `${line.slice(0, at + 1)} ${PII_MASK[kind]}`, kind };
  }
  if (fitsDigitRange(value, kind)) {
    return { text: `${line.slice(0, at + 1)} ${PII_MASK[kind]}`, kind };
  }
  // Combined labels such as `Employee Name / Account No.: Budi Santoso` or
  // `Account Holder Name & ID: Budi Santoso` classify as `"account"` for numeric protection, but
  // when a pasted prose line carries a non-numeric name value it must still be masked as `[name]`.
  if (kind === "account" && /\b(?:nama|name)\b/i.test(label) && !parsesAsAmount(value)) {
    return { text: `${line.slice(0, at + 1)} ${PII_MASK.name}`, kind: "name" };
  }
  return null;
}

function fitsDigitRange(value: string, kind: FinanceColumnKind | "card" | "id"): boolean {
  const digits = value.replace(/\D/g, "").length;
  return digits >= DIGIT_RANGE[kind].min && digits <= DIGIT_RANGE[kind].max;
}

/**
 * How much of a line the scanner may rewrite: the whole of it, only the label of `label: figure`, or
 * none of it when the line is a figure and nothing else. A person's name lives in the words, never
 * in the digits, so there is nothing to find on the value side and everything to lose.
 */
function scannablePart(line: string): string | null {
  const at = line.indexOf(":");
  if (at > 0 && parsesAsAmount(line.slice(at + 1))) {
    const label = line.slice(0, at);
    const value = line.slice(at + 1);
    const cuedFindings = cuedValueFindings(label, value);
    if (!amountShapedPii(value) && cuedFindings.length === 0) {
      return label;
    }
    // Preserve signed space-grouped amounts (e.g. `COGS: +23 960 123 456`) only when the label
    // positively identifies a financial amount AND does not also name an identifier (`Balance
    // inquiry phone`, `Total Card`, etc.); cards, local 08xx phones, bank-cued accounts, and
    // identifier-labelled values stay masked.
    if (
      isFinanceLineLabel(label) &&
      isSignedSpaceGroupedAmount(value) &&
      cuedFindings.every((finding) => finding.kind === "phone")
    ) {
      return label;
    }
    return line;
  }
  return parsesAsAmount(line) && !amountShapedPii(line) ? null : line;
}

function scanPlainLine(line: string, index: number, hits: FinancePiiHit[]): string {
  const register = scanRegisterLine(line, index, hits);
  if (register !== null) {
    return register;
  }
  const labelled = redactLabelledLine(line);
  if (labelled) {
    hits.push({ kind: labelled.kind, line: index, preview: previewOf(labelled.text) });
    return labelled.text;
  }
  if (wholeCellNik(line) && scanPii(line).length === 0) {
    hits.push({ kind: "nik", line: index, preview: PII_MASK.nik });
    return PII_MASK.nik;
  }
  const colon = line.indexOf(":");
  const value = colon > 0 ? line.slice(colon + 1).trim() : "";
  if (value && wholeCellNik(value) && scanPii(value).length === 0) {
    const text = `${line.slice(0, colon + 1)} ${PII_MASK.nik}`;
    hits.push({ kind: "nik", line: index, preview: previewOf(text) });
    return text;
  }
  if (colon > 0) {
    const label = line.slice(0, colon);
    const rawVal = line.slice(colon + 1);
    if (
      isBankAccountCueHeader(label, { allowPayrollWord: true }) &&
      PAYROLL_BANK_QUALIFIER_RE.test(label.replace(/_/g, " "))
    ) {
      const leadingWs = rawVal.slice(0, rawVal.length - rawVal.trimStart().length);
      const trimmedVal = rawVal.slice(leadingWs.length);
      if (isBankAccountDigits(trimmedVal)) {
        const trailingWs = rawVal.slice(rawVal.trimEnd().length);
        const maskedLabel = maskPii(label);
        const text = `${maskedLabel}:${leadingWs}${PII_MASK.account}${trailingWs}`;
        const kinds = [...new Set([...(maskedLabel !== label ? freeTextKinds(label) : []), "account" as const])];
        for (const found of kinds) {
          hits.push({ kind: found, line: index, preview: previewOf(text) });
        }
        return text;
      }
      const leadToken = /^\d(?:[ -]?\d){8,19}(?=\s|$)/.exec(trimmedVal);
      if (leadToken && isBankAccountDigits(leadToken[0])) {
        const rest = trimmedVal.slice(leadToken[0].length);
        const maskedLabel = maskPii(label);
        const maskedRest = maskPii(rest);
        const text = `${maskedLabel}:${leadingWs}${PII_MASK.account}${maskedRest}`;
        const kinds = [
          ...new Set([
            ...(maskedLabel !== label ? freeTextKinds(label) : []),
            "account" as const,
            ...(maskedRest !== rest ? freeTextKinds(rest) : []),
          ]),
        ];
        for (const found of kinds) {
          hits.push({ kind: found, line: index, preview: previewOf(text) });
        }
        return text;
      }
    }
    if (parsesAsAmount(rawVal)) {
      const allowSigned = isFinanceLineLabel(label) && isSignedSpaceGroupedAmount(rawVal);
      const cued = maskCuedValue(label, rawVal, { ignoreSignedSpacePhone: allowSigned });
      if (cued.kinds.length > 0) {
        const maskedLabel = maskPii(label);
        const kinds = [...new Set([...(maskedLabel !== label ? freeTextKinds(label) : []), ...cued.kinds])];
        const text = `${maskedLabel}:${cued.masked}`;
        for (const found of kinds) {
          hits.push({ kind: found, line: index, preview: previewOf(text) });
        }
        return text;
      }
    }
  }
  const scannable = scannablePart(line);
  if (scannable === null) {
    return line;
  }
  const masked = maskPii(scannable);
  if (masked === scannable) {
    return line;
  }
  for (const found of freeTextKinds(scannable)) {
    hits.push({ kind: found, line: index, preview: previewOf(masked) });
  }
  return `${masked}${line.slice(scannable.length)}`;
}

/**
 * Figures text written as a wide table ("Label | 2024 | 2025") keeps its columns, so it is scanned
 * with the same header rules as a sheet. Lines without a pipe (the `Sheet: <name>` preamble) stay
 * where they are and go through the per-line rules instead.
 */
function scanFiguresText(text: string): FinancePiiScan<string> {
  const lines = text.split("\n");
  const pipedAt = lines.flatMap((line, index) => (line.includes("|") ? [index] : []));
  const hits: FinancePiiHit[] = [];
  if (pipedAt.length < PIPE_TABLE_MIN_LINES) {
    return { hits, redacted: lines.map((line, index) => scanPlainLine(line, index, hits)).join("\n") };
  }
  const table = scanRows(pipedAt.map((index) => (lines[index] ?? "").split("|").map((cell) => cell.trim())));
  const replaced = new Map(pipedAt.map((index, at) => [index, (table.redacted[at] ?? []).join(" | ")]));
  for (const hit of table.hits) {
    hits.push({ ...hit, line: hit.cell ? pipedAt[hit.cell.row] : hit.line });
  }
  return { hits, redacted: lines.map((line, index) => replaced.get(index) ?? scanPlainLine(line, index, hits)).join("\n") };
}

// ---------------------------------------------------------------------------------------------
// Line items
// ---------------------------------------------------------------------------------------------

/**
 * Confirmed line items carry no headers, so only the free-text fields are scanned and `amount` is
 * never read. A person's name that survived as prose inside a label survives here too — by design:
 * the place to catch it is the sheet it came from, where the column above it says what it is.
 */
function scanLineItems(items: ReadonlyArray<LineItem>): FinancePiiScan<LineItem[]> {
  const hits: FinancePiiHit[] = [];
  const redacted = items.map((item, index) => {
    const label = maskPii(item.label);
    const period = maskPii(item.period);
    if (label === item.label && period === item.period) {
      return item;
    }
    for (const kind of new Set([...freeTextKinds(item.label), ...freeTextKinds(item.period)])) {
      hits.push({ kind, line: index, preview: previewOf(`${label} ${period}`) });
    }
    return { ...item, label, period };
  });
  return { hits, redacted };
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

export function scanFinanceTablePii(input: { rows: ReadonlyArray<ReadonlyArray<string>> }): FinancePiiScan<string[][]>;
export function scanFinanceTablePii(input: { figuresText: string }): FinancePiiScan<string>;
export function scanFinanceTablePii(input: { lineItems: ReadonlyArray<LineItem> }): FinancePiiScan<LineItem[]>;
export function scanFinanceTablePii(
  input: FinancePiiInput,
): FinancePiiScan<string[][]> | FinancePiiScan<string> | FinancePiiScan<LineItem[]> {
  if ("rows" in input) {
    return scanRows(input.rows);
  }
  if ("figuresText" in input) {
    return scanFiguresText(input.figuresText);
  }
  return scanLineItems(input.lineItems);
}
