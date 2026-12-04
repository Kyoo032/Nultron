/**
 * What every emitter needs to know about a body row before it writes it out: the section it sits in,
 * whether it is a row at all, whether it is a total of the rows above it — and how to say what the
 * reader could not keep.
 *
 * This lived inside the wide/narrow writer until the register reader needed exactly the same facts.
 * Nothing here writes a figures line; it only reads the block.
 */
import {
  FUNDING_SOURCE_VALUE_PART,
  HELD_FOR_SALE_ASSET_PART,
  INVESTMENT_CLASS_QUALIFIER_PART,
  LENDER_LOAN_VETO_PART,
  MATURITY_QUALIFIER_AFTER_LIST_PART,
  STRICT_BALANCE_SHEET_ACCOUNT_MODIFIER_PART,
  isContraRevenueText,
  stripCollateralClauses,
  stripDeductionClauses,
  stripFundingSourceSuffix,
  stripInclusionClauses,
  stripRevenueSourceSuffix,
} from "../section-heading";
import { markDerivedRows } from "./derived";
import { headingDepth, isNoteRow, isSectionHeading, pushHeading } from "./layout";
import type { FinanceImportWarning } from "./limits";
import type { NumberStyle } from "./numbers";

/** The tag a derived row carries so the parse step can keep it out of the line items. */
export const DERIVED_TAG = "[subtotal]";
/** Past this many body rows a statement is a transaction list; the subtotal walk is skipped. */
export const DERIVED_MAX_ROWS = 400;

export type RowContext = {
  readonly section: string;
  readonly kind: "row" | "heading" | "note";
  readonly label: string;
};

/** Explicit cash-movement direction words (outrank generic accounting nouns on child headings). */
const EXPLICIT_INFLOW_SECTION_RE =
  /\b(?:kas[\s-]+masuk|pemasukan|penerimaan|cash[\s-]+in(?:flows?)?|inflows?|receipts?|payments?\s+(?:received|from\s+(?:customers?|clients?)))\b/i;
const EXPLICIT_OUTFLOW_SECTION_RE =
  /\b(?:kas[\s-]+keluar|pengeluaran|cash[\s-]+out(?:flows?)?|outflows?|disbursements?)\b|\bpayments?\b(?!\s+(?:received|from\s+(?:customers?|clients?)))/i;
/** Generic accounting direction words used when no heading in the path names an explicit cash direction. */
const GENERIC_INFLOW_SECTION_RE =
  /\bpendapatan\b|\bincomes?\b(?!\s+(?:tax(?:es|ation)?|statement|refunds?|rebates?|returns?|adjustments?|shar(?:e|ing)|fees?|payouts?)\b)|\brevenues?\b(?!\s+(?:tax(?:es)?|shar(?:e|ing)|refunds?|rebates?|returns?|discounts?|chargebacks?|clawbacks?|reversals?|adjustments?|credits?|allowances?|deductions?|payouts?|fees?|costs?|expenses?)\b)/i;
const CONTRA_REVENUE_HEADING_RE =
  /\b(?:refunds?|rebates?|returns?|chargebacks?|clawbacks?|reversals?)\s+(?:of|on|for)\s+(?:[a-z0-9-]+\s+){0,4}(?:revenues?|incomes?|sales)\b/i;
const GENERIC_OUTFLOW_SECTION_RE = /\b(?:expenses?|beban|biaya)\b/i;
/** Shorthand headings that name both sides without repeating the prefix ("Cash In and Out", "Kas Masuk dan Keluar"). */
const DUAL_DIRECTION_SECTION_RE =
  /\b(?:cash[\s-]+in(?:flows?)?\s*(?:and|&|\/|-|vs\.?|versus|less|or)\s*(?:cash[\s-]+)?out(?:flows?)?|cash[\s-]+out(?:flows?)?\s*(?:and|&|\/|-|vs\.?|versus|less|or)\s*(?:cash[\s-]+)?in(?:flows?)?|kas[\s-]+masuk\s*(?:dan|&|\/|-|vs\.?|atau)\s*(?:kas[\s-]+)?keluar|kas[\s-]+keluar\s*(?:dan|&|\/|-|vs\.?|atau)\s*(?:kas[\s-]+)?masuk|arus\s+kas\s+masuk\s*(?:dan|&|\/|-|vs\.?|atau)\s*(?:arus\s+kas\s+|kas[\s-]+)?keluar|payments?\s+received\s*(?:and|&|\/|or)\s*(?:paid|made|disbursed|sent))\b/i;

/** Cash-flow direction headings that still establish a section even in mixed case, when unambiguous. */
const CASHFLOW_DIRECTION_HEADING_RE =
  /^(?:(?:operating|investing|financing)\s+)?(?:cash[\s-]*(?:in|out|inflows?|outflows?|receipts?|disbursements?|payments?)|kas[\s-]*(?:masuk|keluar)|arus\s+kas[\s-]*(?:masuk|keluar)|pemasukan|penerimaan|pengeluaran|receipts?|disbursements?|payments?|expenses?|beban|biaya|inflows?|outflows?)(?=$|[\s\-:(])/i;

/**
 * Recognized balance-sheet peer sections (`Current Assets`, `Non-Current Assets`, `Current
 * Liabilities`, `Non-Current Liabilities`, `Equity`, and Indonesian equivalents). Peer sections
 * replace each other so balance-sheet sections stay flat, while non-peer subheadings beneath them
 * (`Other balances`, `Accrued Expenses`) nest so ratio classification keeps the parent context.
 * P&L headings (`Revenue`, `Cost of Services`) are deliberately excluded from nesting parents so
 * unrecognized expense headings can never inherit `[Revenue / ...]`.
 */
const SECTION_BOUNDARY_PART = `(?=$|\\s*[-–—:(]|\\s*[,;]\\s*${MATURITY_QUALIFIER_AFTER_LIST_PART}|\\s+${MATURITY_QUALIFIER_AFTER_LIST_PART})`;
const EQUITY_OWNER_PREFIX_PART = "(?:(?:shareholders?|stockholders?|owners?|members?|partners?)(?:['’]s?)?\\s+)?";
const COMBINED_LIABILITY_SECTION_PART = `(?:liabilit(?:y|ies)(?:\\s+(?:and|&)\\s+${EQUITY_OWNER_PREFIX_PART}(?:equity|deficit|capital))?|liabilitas(?:\\s+(?:lancar|tidak\\s+lancar|jangka\\s+(?:pendek|panjang)))?(?:\\s+(?:dan|&)\\s+(?:ekuitas|modal))?|kewajiban(?:\\s+(?:lancar|tidak\\s+lancar|jangka\\s+(?:pendek|panjang)))?(?:\\s+(?:dan|&)\\s+(?:ekuitas|modal))?)`;
const STANDALONE_EQUITY_SECTION_PART = `(?:(?:${EQUITY_OWNER_PREFIX_PART}(?:equity(?:\\s+(?:capital|reserves?|(?:and|&)\\s+reserves))?|deficit)|ekuitas)(?:\\s+(?:attributable\\s+to|yang\\s+dapat\\s+diatribusikan)\\b[^,;:–—()\\n]*)?|modal)`;
const MAJOR_ASSET_SECTION_PART = `(?:(?:other\\s+)?(?:(?:non[\\s-]?current|current|short[\\s-]?term|long[\\s-]?term)\\s+(?:(?:financial|other|operating|intangible|tangible|contract|loan|lease|biological|deferred|tax)\\s+){0,2}assets?(?:\\s+(?:classified\\s+as\\s+)?held\\s+for\\s+sale)?|fixed\\s+assets?|${HELD_FOR_SALE_ASSET_PART})|assets?|aset(?:\\s+(?:lancar|tidak\\s+lancar|tetap|jangka\\s+(?:pendek|panjang)))?)`;

/**
 * Broad balance-sheet statement divisions (`Current Assets`, `Non-Current Assets`,
 * `Current Liabilities`, `Liabilities and Shareholders' Equity`, `Equity`) that close an active
 * cash-flow direction section (`Cash In`, `Cash Out`) on multi-statement workbooks, without
 * closing cash-flow direction on financing/borrowing subheadings (`Current Debt Securities
 * Issued`, `Long-Term Borrowings`, `Current Portion of Long-Term Debt`).
 */
const MAJOR_BALANCE_SHEET_SECTION_RE = new RegExp(
  `^(?:(?:total\\s+)?(?:${MAJOR_ASSET_SECTION_PART}|(?:(?:non[\\s-]?current|current|short[\\s-]?term|long[\\s-]?term)\\s+)?${COMBINED_LIABILITY_SECTION_PART}|${STANDALONE_EQUITY_SECTION_PART}))${SECTION_BOUNDARY_PART}`,
  "i",
);

const BALANCE_SHEET_SECTION_RE = new RegExp(
  `^(?:(?:total\\s+)?(?:${MAJOR_ASSET_SECTION_PART}|(?:(?:non[\\s-]?current|current|short[\\s-]?term|long[\\s-]?term)\\s+)?${COMBINED_LIABILITY_SECTION_PART}|(?:non[\\s-]?current|current|short[\\s-]?term|long[\\s-]?term)\\s+(?:debts?(?:\\s+securities\\s+(?:issued(?!\\s+by\\b)|payable))?|borrowings?)|${STANDALONE_EQUITY_SECTION_PART})|(?:non[\\s-]?current|current|long[\\s-]?term)\\s+(?:portion|maturit(?:y|ies))(?:\\s+of\\s+|\\s*[-–—:]\\s*|\\s+)(?:(?:long[\\s-]?term|non[\\s-]?current|term|bank|senior|subordinated|lease|finance|asset[\\s-]?backed|receivables?[\\s-]?backed)\\s+)*(?:issued\\s+(?:debt\\s+)?securities|debts?(?:\\s+securities\\s+(?:issued(?!\\s+by\\b)|payable))?|borrowings?|loans?|bonds?|notes?\\s+payable|lease\\s+liabilit(?:y|ies)|securities\\s+(?:issued(?!\\s+by\\b)|payable))|bagian\\s+(?:lancar|jangka\\s+pendek)\\s+(?:utang|hutang|pinjaman|liabilitas)\\b.*|(?:utang|hutang|pinjaman)\\s+jangka\\s+(?:pendek|panjang))${SECTION_BOUNDARY_PART}`,
  "i",
);

const ASSET_ROOT_RE = new RegExp(
  `\\b(?:assets?(?!\\s+(?:based|backed|financing|finance|lending|securiti[sz]ed)\\b)|aset(?!\\s+(?:berbasis|dijamin)\\b)|${HELD_FOR_SALE_ASSET_PART})\\b`,
  "i",
);
const ASSET_ROOT_DEBT_VETO_RE =
  /\b(?:debts?(?!\s+(?:securities|instruments?|investments?|holdings?)\b)|borrowings?|financing|lending|loans?(?!\s+(?:assets?|receivables?|to|granted|advanced|made|portfolio)\b)|utang|hutang|pinjaman(?!\s+(?:kepada|aset)\b)|liabilit(?:y|ies)|liabilitas|kewajiban|obligations?)\b/i;
const FUNDING_SOURCE_SUFFIX_PART = `(?:\\s+(?:(?:from|with|dari)\\s+${FUNDING_SOURCE_VALUE_PART}|(?:(?:granted|provided|extended|made|advanced)\\s+by|(?:due|owed|payable|issued)\\s+to|yang\\s+diberikan\\s+oleh|terutang\\s+kepada)\\s+${FUNDING_SOURCE_VALUE_PART}))?`;
const STANDALONE_EQUITY_PEER_RE = new RegExp(`^(?:total\\s+)?${STANDALONE_EQUITY_SECTION_PART}${SECTION_BOUNDARY_PART}`, "i");
const COMBINED_LIABILITIES_AND_EQUITY_RE = new RegExp(
  `^(?:total\\s+|jumlah\\s+)?(?:liabilit(?:y|ies)\\s+(?:and|&)\\s+${EQUITY_OWNER_PREFIX_PART}(?:equity|deficit|capital)|(?:liabilitas|kewajiban)\\s+(?:dan|&)\\s+(?:ekuitas|modal))${SECTION_BOUNDARY_PART}`,
  "i",
);
const EXPLICIT_LIABILITY_OR_EQUITY_PEER_RE = new RegExp(
  `^(?:(?:total\\s+)?(?:(?:non[\\s-]?current|current|short[\\s-]?term|long[\\s-]?term)\\s+)?${COMBINED_LIABILITY_SECTION_PART}|(?:total\\s+)?(?:non[\\s-]?current|current|short[\\s-]?term|long[\\s-]?term)\\s+(?:debts?(?:\\s+securities\\s+(?:issued(?!\\s+by\\b)|payable))?|borrowings?)${FUNDING_SOURCE_SUFFIX_PART}|(?:utang|hutang|pinjaman)\\s+jangka\\s+(?:pendek|panjang)${FUNDING_SOURCE_SUFFIX_PART}|(?:non[\\s-]?current|current|long[\\s-]?term)\\s+(?:portion|maturit(?:y|ies))(?:\\s+of\\s+|\\s*[-–—:]\\s*|\\s+)(?:(?:long[\\s-]?term|non[\\s-]?current|term|bank|senior|subordinated|lease|finance|asset[\\s-]?backed|receivables?[\\s-]?backed)\\s+)*(?:issued\\s+(?:debt\\s+)?securities|debts?(?:\\s+securities\\s+(?:issued(?!\\s+by\\b)|payable))?|borrowings?|bank\\s+loans?|notes?\\s+payable|lease\\s+liabilit(?:y|ies)|bonds?\\s+(?:payable|issued(?!\\s+by\\b))|loans?\\s+payable|securities\\s+(?:issued(?!\\s+by\\b)|payable))${FUNDING_SOURCE_SUFFIX_PART}|bagian\\s+(?:lancar|jangka\\s+pendek)\\s+(?:utang|hutang|liabilitas|pinjaman\\s+(?:bank|dari\\s+\\S+|jangka\\s+panjang))\\b.*|(?:total\\s+)?${STANDALONE_EQUITY_SECTION_PART})${SECTION_BOUNDARY_PART}`,
  "i",
);
const LIABILITY_PEER_ASSET_VETO_RE = new RegExp(
  `\\breceivables?(?!\\s+(?:based|backed|financing|finance|lending|securiti[sz]ed)\\b)|\\bpiutang\\b|\\binvestments?\\b|\\binvestasi\\b|\\bholdings?\\b|\\b(?:${INVESTMENT_CLASS_QUALIFIER_PART})\\b|(?<!\\bissued\\s+)(?<!\\bissued\\s+debt\\s+)\\bsecurities\\b(?!\\s+(?:issued(?!\\s+by\\b)|payable)\\b)|\\bportfolio\\b|\\bmarketable\\b|${LENDER_LOAN_VETO_PART}`,
  "i",
);

function headingSubject(heading: string): string {
  return stripDeductionClauses(stripCollateralClauses(heading));
}

function isMajorBalanceSheetSectionHeading(heading: string): boolean {
  const subject = headingSubject(heading);
  return MAJOR_BALANCE_SHEET_SECTION_RE.test(subject) || MAJOR_BALANCE_SHEET_SECTION_RE.test(stripInclusionClauses(subject));
}

function isBalanceSheetSectionHeading(heading: string): boolean {
  const subject = headingSubject(heading);
  return BALANCE_SHEET_SECTION_RE.test(subject) || BALANCE_SHEET_SECTION_RE.test(stripInclusionClauses(subject));
}

function isAssetRootHeading(heading: string): boolean {
  const subject = stripInclusionClauses(headingSubject(heading));
  return ASSET_ROOT_RE.test(subject) && !ASSET_ROOT_DEBT_VETO_RE.test(subject);
}

function isExplicitLiabilityOrEquityPeer(heading: string): boolean {
  const subject = headingSubject(heading);
  return (
    EXPLICIT_LIABILITY_OR_EQUITY_PEER_RE.test(subject) &&
    !LIABILITY_PEER_ASSET_VETO_RE.test(stripFundingSourceSuffix(subject))
  );
}

function isStandaloneEquityPeer(heading: string): boolean {
  const subject = headingSubject(heading);
  return STANDALONE_EQUITY_PEER_RE.test(subject) && !LIABILITY_PEER_ASSET_VETO_RE.test(subject);
}

function isCombinedLiabilitiesAndEquityHeading(heading: string): boolean {
  return COMBINED_LIABILITIES_AND_EQUITY_RE.test(headingSubject(heading));
}

/**
 * Recognized income-statement (P&L) section headings (`Revenue`, `Cost of Services`, `Cost of
 * Goods Sold`, `Operating Expenses`, `Finance Costs`, `Income Taxes`) that must replace an open
 * balance-sheet or cash-flow parent rather than nesting beneath it.
 */
const PNL_SECTION_RE =
  /^(?:(?:total\s+)?(?:(?:operating|net|gross|other)\s+(?:revenues?|sales|incomes?|profits?|loss(?:es)?|margins?)|(?:[a-z0-9&'-]+\s+){0,3}revenues?|sales|pendapatan(?:\s+(?:usaha|operasi(?:onal)?|lain(?:[\s-]+lain)?))?|penjualan(?:\s+bersih)?|cost\s+of\s+\S.*|direct\s+costs?|cogs|harga\s+pokok(?:\s+(?:penjualan|produksi))?|beban\s+pokok(?:\s+(?:penjualan|pendapatan))?|hpp|(?:(?:operating|other|general|admin(?:istrative)?|selling|sg&a|non[\s-]?operating|finance|financial|interest)(?:\s+(?:and|&)\s+(?:general|admin(?:istrative)?|selling))?\s+)?(?:expenses?|costs?)|beban(?:\s+(?:usaha|operasi(?:onal)?|keuangan|bunga|pajak|lain(?:[\s-]+lain)?))?|biaya(?:\s+(?:usaha|operasi(?:onal)?))?|income\s+statement|profit\s+(?:and|&)\s+loss|laba\s+(?:kotor|usaha|bersih|rugi)))(?=$|\s*[-–—:(]|\s+(?:from|dari|after|setelah)\b)/i;
const PNL_STATEMENT_TITLE_RE =
  /^(?:income\s+statement|statement\s+of\s+(?:profit\s+(?:and|&)\s+loss|operations|comprehensive\s+income|income)|profit\s+(?:and|&)\s+loss|laporan\s+laba\s+rugi)(?=$|\s*[-–—:(])/i;
const COST_OF_HEAD_RE = /^(?:total\s+)?cost\s+of\s+/i;
const COST_OF_ACTIVITY_MODIFIER_RE =
  /\b(?:deposits?(?=\s+(?:accounts?|banking|services?|servicing|products?|operations?)\b)|prepaid(?=\s+cards?\b))/gi;
const PNL_BALANCE_SHEET_MODIFIER_RE = new RegExp(STRICT_BALANCE_SHEET_ACCOUNT_MODIFIER_PART, "i");

function isPnlSectionHeading(heading: string): boolean {
  const cleaned = stripRevenueSourceSuffix(headingSubject(heading));
  const modifierCheckText = COST_OF_HEAD_RE.test(cleaned)
    ? cleaned.replace(COST_OF_ACTIVITY_MODIFIER_RE, " ")
    : cleaned;
  return (
    PNL_SECTION_RE.test(cleaned) &&
    !PNL_BALANCE_SHEET_MODIFIER_RE.test(modifierCheckText) &&
    !isContraRevenueText(cleaned)
  );
}

function isContraRevenueSectionHeading(heading: string): boolean {
  const cleaned = stripRevenueSourceSuffix(headingSubject(heading));
  return isContraRevenueText(cleaned) && !PNL_BALANCE_SHEET_MODIFIER_RE.test(cleaned);
}

type SegmentDirection = "inflow" | "outflow" | "both" | null;
type SegmentDirections = { readonly explicit: SegmentDirection; readonly generic: SegmentDirection };

function segmentDirections(text: string): SegmentDirections {
  const hasDual = DUAL_DIRECTION_SECTION_RE.test(text);
  const hasExplicitIn = EXPLICIT_INFLOW_SECTION_RE.test(text);
  const hasExplicitOut = EXPLICIT_OUTFLOW_SECTION_RE.test(text);
  const hasGenericIn = GENERIC_INFLOW_SECTION_RE.test(text) && !CONTRA_REVENUE_HEADING_RE.test(text);
  const hasGenericOut = GENERIC_OUTFLOW_SECTION_RE.test(text);
  if (hasDual || ((hasExplicitIn || hasGenericIn) && (hasExplicitOut || hasGenericOut))) {
    return { explicit: "both", generic: "both" };
  }
  const explicit: SegmentDirection = hasExplicitOut ? "outflow" : hasExplicitIn ? "inflow" : null;
  const generic: SegmentDirection = hasGenericOut ? "outflow" : hasGenericIn ? "inflow" : null;
  return { explicit, generic };
}

/** Collapse literal spaced slashes inside a single heading so `" / "` always marks a true parent/child boundary. */
function headingSegment(label: string): string {
  return label.replace(/\s+\/\s+/g, "/");
}

/**
 * Unambiguous cash-flow direction named by a section heading (or nested `PARENT / Child` path).
 * Explicit cash-direction headings (`CASH OUT`, `Cash In`) take priority over generic accounting
 * subheadings (`Revenue Sharing`, `Income Tax`), while an explicit child (`Cash Out`) can still
 * refine a neutral or dual-direction parent (`CASH IN/CASH OUT / Cash Out`). Returns `null` for
 * neutral or dual-direction headings (`Receipts and Disbursements`, `Cash In / Cash Out`) so
 * callers defer to the row's amount sign or label.
 */
export function cashflowSectionDirection(section: string): "inflow" | "outflow" | null {
  const trimmed = section.trim();
  if (trimmed === "") {
    return null;
  }
  const parts = trimmed.includes(" / ")
    ? trimmed
        .split(" / ")
        .map((part) => part.trim())
        .filter((part) => part !== "")
    : [trimmed];
  if (
    parts.length === 2 &&
    segmentDirections(parts[0] ?? "").explicit !== "both" &&
    segmentDirections(parts[1] ?? "").explicit !== "both" &&
    DUAL_DIRECTION_SECTION_RE.test(trimmed)
  ) {
    return null;
  }
  const analysed = parts.map(segmentDirections);
  // Walk from innermost heading outward: explicit cash-movement direction beats generic accounting
  // subheadings (`CASH OUT / Revenue Sharing` -> outflow), while a generic descendant can still
  // narrow a dual-direction ancestor (`CASH IN AND OUT / Income` -> inflow).
  let descendantGeneric: "inflow" | "outflow" | null = null;
  for (let index = analysed.length - 1; index >= 0; index -= 1) {
    const entry = analysed[index];
    if (!entry) {
      continue;
    }
    if (entry.explicit === "inflow" || entry.explicit === "outflow") {
      return entry.explicit;
    }
    if (entry.explicit === "both") {
      return descendantGeneric;
    }
    if (descendantGeneric === null) {
      if (entry.generic === "inflow" || entry.generic === "outflow") {
        descendantGeneric = entry.generic;
      } else if (entry.generic === "both") {
        return null;
      }
    }
  }
  return descendantGeneric;
}

function isUnambiguousCashflowDirectionHeading(label: string): boolean {
  const { explicit, generic } = segmentDirections(label);
  const dir = explicit ?? generic;
  return CASHFLOW_DIRECTION_HEADING_RE.test(label) && (dir === "inflow" || dir === "outflow");
}

function nextHeadingPath(path: ReadonlyArray<string>, label: string): string[] {
  const segment = headingSegment(label);
  if (headingDepth(segment) === 1) {
    return [segment];
  }
  const root = path[0];
  if (root === undefined) {
    return [segment];
  }
  if (headingDepth(root) === 1) {
    if (isAssetRootHeading(root) && isExplicitLiabilityOrEquityPeer(segment)) {
      return [segment];
    }
    if (
      isBalanceSheetSectionHeading(root) &&
      !isCombinedLiabilitiesAndEquityHeading(root) &&
      isStandaloneEquityPeer(segment)
    ) {
      return [segment];
    }
    if (
      isBalanceSheetSectionHeading(root) &&
      (isPnlSectionHeading(segment) || isContraRevenueSectionHeading(segment))
    ) {
      return [segment];
    }
    if (PNL_STATEMENT_TITLE_RE.test(headingSubject(root)) && isMajorBalanceSheetSectionHeading(segment)) {
      return [segment];
    }
    return pushHeading(path, segment);
  }
  // Mixed-case parent/child nesting:
  // 1. Beneath an explicit cash-flow direction parent (`Cash In`, `Cash Out`), nest neutral or
  //    contra-revenue subheadings (`Card Settlements`, `Revenue Refunds`) while letting peer
  //    direction headings (`Cash Out`, `Expenses`, `Revenue`) or financial-statement sections
  //    (`Cost of Services`, `Current Assets`) replace the parent.
  // 2. Beneath a recognized balance-sheet section (`Current Assets`, `Current Liabilities`,
  //    `Equity`), nest non-peer subheadings (`Other balances`, `Accrued Expenses`) while letting
  //    peer balance-sheet sections, P&L sections, or cash-flow headings replace it. P&L headings
  //    (`Revenue`) never nest arbitrary subsequent mixed-case headings (`Cost of Services`).
  const rootDir = segmentDirections(root);
  const segDir = segmentDirections(segment);
  const segmentIsDirectionPeer =
    segDir.explicit !== null || segDir.generic !== null || CASHFLOW_DIRECTION_HEADING_RE.test(segment);
  if (
    (rootDir.explicit === "inflow" || rootDir.explicit === "outflow") &&
    !segmentIsDirectionPeer &&
    !isMajorBalanceSheetSectionHeading(segment) &&
    !isPnlSectionHeading(segment)
  ) {
    return pushHeading(path, segment);
  }
  const segmentReplacesRoot = isAssetRootHeading(root)
    ? (isBalanceSheetSectionHeading(segment) && isAssetRootHeading(segment)) || isExplicitLiabilityOrEquityPeer(segment)
    : isBalanceSheetSectionHeading(segment);
  if (
    isBalanceSheetSectionHeading(root) &&
    !segmentReplacesRoot &&
    !isPnlSectionHeading(segment) &&
    !isContraRevenueSectionHeading(segment) &&
    !isUnambiguousCashflowDirectionHeading(segment)
  ) {
    return pushHeading(path, segment);
  }
  return [segment];
}

/**
 * A single stray heading is a stray row; a sheet that groups its rows does it more than once. So a
 * mixed-case heading only opens a section when the block has at least two headings, while an
 * ALL-CAPS heading or an unambiguous cash-flow direction heading (`Cash Out`, `Cash In`,
 * `Kas Keluar`) always does — that is the shape of every statement that separates ASET from
 * LIABILITAS or inflows from outflows.
 */
export function rowContexts(body: ReadonlyArray<ReadonlyArray<string>>, labelAt: number): RowContext[] {
  const headings = body.filter((row) => isSectionHeading(row) && !isNoteRow(row));
  const useAll = headings.length >= 2;
  const all: RowContext[] = [];
  let path: string[] = [];
  for (const row of body) {
    const section = path.join(" / ");
    const label = (row[labelAt] ?? row.find((cell) => cell.trim() !== "") ?? "").trim();
    if (isNoteRow(row)) {
      all.push({ section, kind: "note", label });
    } else if (isSectionHeading(row)) {
      const opens = useAll || headingDepth(label) === 1 || isUnambiguousCashflowDirectionHeading(label);
      if (opens) {
        path = nextHeadingPath(path, label);
      }
      all.push({ section: path.join(" / "), kind: "heading", label });
    } else {
      all.push({ section, kind: "row", label });
    }
  }
  return all;
}

export function derivedFlags(
  body: ReadonlyArray<ReadonlyArray<string>>,
  contexts: ReadonlyArray<RowContext>,
  columns: readonly number[],
  style: NumberStyle,
): boolean[] {
  if (body.length > DERIVED_MAX_ROWS || columns.length === 0) {
    return body.map(() => false);
  }
  return markDerivedRows({
    rows: body,
    labels: contexts.map((context) => context.label),
    skipped: contexts.map((context) => context.kind !== "row"),
    columns,
    style,
  });
}

/** `[subtotal] [BEBAN USAHA] Penyusutan` — the two facts about a row that its own label cannot carry. */
export function tagged(derived: boolean, section: string, label: string): string {
  return `${derived ? `${DERIVED_TAG} ` : ""}${section === "" ? "" : `[${section}] `}${label}`;
}

export function noteLine(context: RowContext): string {
  return `Note: ${context.label}`;
}

export function droppedRowsWarning(dropped: ReadonlyArray<string>): FinanceImportWarning[] {
  return dropped.length === 0
    ? []
    : [
        {
          code: "dropped_rows" as const,
          message: `${dropped.length} rows carried no figure and were not imported`,
          detail: [...dropped],
        },
      ];
}

export function droppedColumnsWarning(columns: ReadonlyArray<string>): FinanceImportWarning[] {
  return columns.length === 0
    ? []
    : [
        {
          code: "dropped_columns" as const,
          message: `${columns.length} columns were not imported`,
          detail: [...columns],
        },
      ];
}
