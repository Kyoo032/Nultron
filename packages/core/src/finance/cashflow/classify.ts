/**
 * What one row of a cash book is: which side, how its cost behaves, and which named slice it belongs
 * to — decided by rules, in code, with a confidence the reader is shown.
 *
 * This is deliberately not a model call. Every rule here is a keyword a bookkeeper would recognise in
 * either language, and where no rule fires the answer is "fixed, and please check" rather than a
 * guess dressed up as a fact. The studio shows every classification below
 * `CASHFLOW_CONFIRM_BELOW` for confirmation before a single number is computed, so a wrong rule costs
 * the reader one click and never a wrong report.
 */
import { cashflowSectionDirection } from "../import-table";
import { isFinancingCategory } from "./ledger";
import type { CashflowCategory, CashflowRole, CashflowRowKind, CostBehaviour } from "./types";

/** A rule fired on the label itself. */
const STRONG = 1;
/** Nothing matched: the row defaulted, and the reader is asked. */
const DEFAULTED = 0.6;
/** The side came from the sheet's own section heading or from the sign, not from the words. */
const FROM_CONTEXT = 0.9;

/** Customer/sales invoice or payment receipts (excluding labels where they modify a fee, cost, or vendor). */
const CUSTOMER_RECEIPT_LABEL = /\b(?:(?:customer|client|sales|receivable)\s+invoices?|(?:customer|client)\s+payments?)\b/i;
const FEE_OR_COST_NOUN_RE = /\b(?:fees?|charges?|costs?|expenses?|commissions?|tax(?:es)?|discounts?|refunds?)\b/i;
const VENDOR_NOUN_RE = /\b(?:suppliers?|vendors?)\b/i;
const EXPLICIT_OUTFLOW_LABEL =
  /\b(?:(?:supplier|vendor|contractor|utility)\s+(?:invoices?|bills?|payments?)|(?:tax|vat|gst|ppn)\s+(?:invoices?|bills?|payments?(?!\s+(?:received|collected)\b))|(?:invoices?|bills?|fees?|expenses?|tax(?:es)?|vat|gst|ppn|rent|salaries|wages|payroll|refunds?)\s+(?:paid|settled|disbursed|issued)|payments?\s+(?:to\s+(?:suppliers?|vendors?)|made))\b/i;
const EXPLICIT_INFLOW_LABEL =
  /\b(?:(?:fees?|invoices?|payments?|grants?|refunds?|subscriptions?|retainers?|royalties|commissions?|tax(?:es)?|vat|gst|ppn)\s+(?:received|collected)|(?:received|collected)\s+from\s+(?:customers?|clients?))\b/i;
/**
 * Trailing net/deduction clause describing fees or taxes netted out of a receipt
 * ("Customer payments net of processing fees", "Customer payments (after fees)").
 * Requires an actual deduction noun and never crosses `-`/`;`/`:`/`(` boundaries so separate fee
 * descriptions ("Customer payments after hours - processing fees") remain intact.
 */
const DEDUCTION_BODY =
  "(?:net\\s+of|after|less|excluding|minus)\\s+(?:[^\\-–—:;()]{0,40}\\b)?(?:fees?|charges?|costs?|commissions?|tax(?:es)?|vat|discounts?|refunds?|returns?|deductions?|withholding)\\b";
const NET_DEDUCTION_QUALIFIER_RE = new RegExp(
  `(?:\\s*\\(\\s*${DEDUCTION_BODY}\\s*\\)|(?:\\s*,\\s*|\\s+)\\b${DEDUCTION_BODY})\\s*$`,
  "i",
);
/** Bare fee-type expenses evaluated after explicit receipt phrases (`Service fees received` stays inflow). */
const BARE_FEE_OUTFLOW_LABEL =
  /\b(?:processing|transaction|merchant|payment|bank|admin(?:istration)?|service|platform|brokerage|collection|late)\s+fees?\b/i;

const INFLOW_LABEL =
  /\b(?:penjualan|pendapatan|omzet|bunga|hibah|grants?|refunds?|pengembalian|invoices?|receipts?|penerimaan|pemasukan|cash[\s-]+in(?:flows?)?|kas[\s-]+masuk|inflows?)\b|\binterest\b(?!\s+(?:expense|paid|cost|charge|payment)s?\b)|\bincomes?\b(?!\s+tax(?:es|ation)?\b)|\brevenues?\b(?!\s+(?:tax(?:es)?|shar(?:e|ing))\b)|\bsales\b(?!\s+(?:tax(?:es)?|vat|gst|ppn)\b)|\bsubscriptions?\b(?!\s+fees?\b)/i;

/** Already-aggregated cash-out summary lines ("Kas keluar", "Cash out", "Operating cash out"). */
const SUMMARY_OUTFLOW_LABEL =
  /^(?:total\s+)?(?:operating\s+)?(?:kas[\s-]+keluar|cash[\s-]+out(?:flows?)?|pengeluaran|outflows?)$/i;

/** A single event. It is real money and it is not a monthly cost, so it never enters a per-period base. */
const ONE_OFF =
  /overhaul|renovasi|renovation|capex|one[-\s]?off|sekali|instalasi|installation|pembelian mesin|pembelian aset|equipment|peralatan|furniture|perabot|deposit|setup fee/i;

/** Cost that rides along with sales: goods, the things they are wrapped in, and per-sale fees. */
const VARIABLE =
  /bahan baku|raw material|persediaan|inventory|kemasan|packaging|perlengkapan|supplies|consumable|hpp|cogs|harga pokok|komisi|commission|merchant fee|payment fee|ongkir|shipping|freight|pengiriman/i;

const ROLE_RULES: ReadonlyArray<readonly [CashflowRole, RegExp]> = Object.freeze([
  ["rent", /sewa|rent\b|rental|lease|kontrak tempat/i],
  ["payroll", /gaji|upah|payroll|salar(y|ies)|tunjangan|\bthr\b|wages|bpjs|honor|contractor|kontraktor|freelance/i],
  ["marketing", /pemasaran|promosi|marketing|advertis|iklan|\bads\b|campaign/i],
  ["utilities", /listrik|\bair\b|utilit|electric|water|internet|telepon|phone|langganan|subscription fee/i],
]);

export type CashflowClassifyHint = {
  /** The sheet's own section heading above this row, when it had one. */
  readonly section?: string;
  /** The amount as written. A signed ledger says the direction in the sign and nowhere else. */
  readonly amount?: number;
  /**
   * The side the row already carries — from a confirmed `kind`, or from a line-item category. It
   * beats the section and the sign, because something upstream already decided this one.
   */
  readonly kind?: CashflowRowKind;
};

function roleOf(label: string): CashflowRole | undefined {
  return ROLE_RULES.find(([, pattern]) => pattern.test(label))?.[0];
}

function behaviourOf(label: string): { behaviour: CostBehaviour; confident: boolean } {
  if (ONE_OFF.test(label)) {
    return { behaviour: "oneOff", confident: true };
  }
  if (VARIABLE.test(label)) {
    return { behaviour: "variable", confident: true };
  }
  // Rent, payroll, marketing, utilities, and already-aggregated cash-out summary lines are the fixed base.
  return { behaviour: "fixed", confident: roleOf(label) !== undefined || SUMMARY_OUTFLOW_LABEL.test(label.trim()) };
}

function kindOf(label: string, hint: CashflowClassifyHint): { kind: CashflowRowKind; confidence: number } {
  if (isFinancingCategory(label)) {
    return { kind: "financing", confidence: STRONG };
  }
  if (hint.kind !== undefined) {
    return { kind: hint.kind, confidence: FROM_CONTEXT };
  }
  const sectionDirection = cashflowSectionDirection(hint.section ?? "");
  if (sectionDirection !== null) {
    return { kind: sectionDirection, confidence: FROM_CONTEXT };
  }
  if (hint.amount !== undefined && hint.amount !== 0) {
    return { kind: hint.amount < 0 ? "outflow" : "inflow", confidence: FROM_CONTEXT };
  }
  const head = label.replace(NET_DEDUCTION_QUALIFIER_RE, "").trim() || label.trim();
  const isCustomerReceipt =
    CUSTOMER_RECEIPT_LABEL.test(head) && !FEE_OR_COST_NOUN_RE.test(head) && !VENDOR_NOUN_RE.test(head);
  if (isCustomerReceipt || (EXPLICIT_INFLOW_LABEL.test(head) && !EXPLICIT_OUTFLOW_LABEL.test(head))) {
    return { kind: "inflow", confidence: STRONG };
  }
  if (EXPLICIT_OUTFLOW_LABEL.test(head) || BARE_FEE_OUTFLOW_LABEL.test(head)) {
    return { kind: "outflow", confidence: DEFAULTED };
  }
  if (INFLOW_LABEL.test(head)) {
    return { kind: "inflow", confidence: STRONG };
  }
  return SUMMARY_OUTFLOW_LABEL.test(head)
    ? { kind: "outflow", confidence: STRONG }
    : { kind: "outflow", confidence: DEFAULTED };
}

/** One row classified, with the confidence the studio decides whether to ask about. */
export function classifyCashflowLabel(label: string, hint: CashflowClassifyHint = {}): CashflowCategory {
  const side = kindOf(label, hint);
  if (side.kind !== "outflow") {
    return { label, kind: side.kind, confidence: side.confidence };
  }
  const cost = behaviourOf(label);
  const role = roleOf(label);
  return {
    label,
    kind: "outflow",
    behaviour: cost.behaviour,
    ...(role ? { role } : {}),
    confidence: Math.min(side.confidence, cost.confident ? STRONG : DEFAULTED),
  };
}

/** The rows whose classification the reader should look at before anything is computed. */
export function lowConfidenceCategories(
  categories: readonly CashflowCategory[],
  below: number,
): readonly CashflowCategory[] {
  return categories.filter((category) => category.confidence < below);
}
