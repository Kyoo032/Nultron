/**
 * What every emitter needs to know about a body row before it writes it out: the section it sits in,
 * whether it is a row at all, whether it is a total of the rows above it — and how to say what the
 * reader could not keep.
 *
 * This lived inside the wide/narrow writer until the register reader needed exactly the same facts.
 * Nothing here writes a figures line; it only reads the block.
 */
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

const INFLOW_SECTION_RE =
  /\b(?:kas[\s-]+masuk|pemasukan|penerimaan|cash[\s-]+in(?:flows?)?|inflows?|receipts?|payments?\s+(?:received|from\s+(?:customers?|clients?))|pendapatan)\b|\bincomes?\b(?!\s+(?:tax(?:es|ation)?|statement)\b)|\brevenues?\b(?!\s+tax(?:es)?\b)/i;
const OUTFLOW_SECTION_RE =
  /\b(?:kas[\s-]+keluar|pengeluaran|cash[\s-]+out(?:flows?)?|outflows?|disbursements?|expenses?|beban|biaya)\b|\bpayments?\b(?!\s+(?:received|from\s+(?:customers?|clients?)))/i;
/** Shorthand headings that name both sides without repeating the prefix ("Cash In and Out", "Kas Masuk dan Keluar"). */
const DUAL_DIRECTION_SECTION_RE =
  /\b(?:cash[\s-]+in(?:flows?)?\s*(?:and|&|\/|-|vs\.?|versus|less|or)\s*(?:cash[\s-]+)?out(?:flows?)?|cash[\s-]+out(?:flows?)?\s*(?:and|&|\/|-|vs\.?|versus|less|or)\s*(?:cash[\s-]+)?in(?:flows?)?|kas[\s-]+masuk\s*(?:dan|&|\/|-|vs\.?|atau)\s*(?:kas[\s-]+)?keluar|kas[\s-]+keluar\s*(?:dan|&|\/|-|vs\.?|atau)\s*(?:kas[\s-]+)?masuk|arus\s+kas\s+masuk\s*(?:dan|&|\/|-|vs\.?|atau)\s*(?:arus\s+kas\s+|kas[\s-]+)?keluar|payments?\s+received\s*(?:and|&|\/|or)\s*(?:paid|made|disbursed|sent))\b/i;

/** Cash-flow direction headings that still establish a section even in mixed case, when unambiguous. */
const CASHFLOW_DIRECTION_HEADING_RE =
  /^(?:(?:operating|investing|financing)\s+)?(?:cash[\s-]*(?:in|out|inflows?|outflows?|receipts?|disbursements?|payments?)|kas[\s-]*(?:masuk|keluar)|arus\s+kas[\s-]*(?:masuk|keluar)|pemasukan|penerimaan|pengeluaran|receipts?|disbursements?|payments?|expenses?|beban|biaya|inflows?|outflows?)(?=$|[\s\-:(])/i;

type SegmentDirection = "inflow" | "outflow" | "both" | null;

function segmentDirection(text: string): SegmentDirection {
  const hasDual = DUAL_DIRECTION_SECTION_RE.test(text);
  const hasIn = INFLOW_SECTION_RE.test(text);
  const hasOut = OUTFLOW_SECTION_RE.test(text);
  if (hasDual || (hasIn && hasOut)) {
    return "both";
  }
  if (hasOut) {
    return "outflow";
  }
  if (hasIn) {
    return "inflow";
  }
  return null;
}

/** Collapse literal spaced slashes inside a single heading so `" / "` always marks a true parent/child boundary. */
function headingSegment(label: string): string {
  return label.replace(/\s+\/\s+/g, "/");
}

/**
 * Unambiguous cash-flow direction named by a section heading (or nested `PARENT / Child` path),
 * walking from the most specific heading to its parent and returning `null` for neutral or
 * dual-direction headings (`Receipts and Disbursements`, `Cash In / Cash Out`, `Kas Masuk dan
 * Keluar`) so callers defer to the row's amount sign or label.
 */
export function cashflowSectionDirection(section: string): "inflow" | "outflow" | null {
  const trimmed = section.trim();
  if (trimmed === "") {
    return null;
  }
  if (!trimmed.includes(" / ")) {
    const dir = segmentDirection(trimmed);
    return dir === "inflow" || dir === "outflow" ? dir : null;
  }
  const parts = trimmed
    .split(" / ")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (
    parts.length === 2 &&
    segmentDirection(parts[0] ?? "") !== "both" &&
    segmentDirection(parts[1] ?? "") !== "both" &&
    DUAL_DIRECTION_SECTION_RE.test(trimmed)
  ) {
    return null;
  }
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const dir = segmentDirection(parts[index] ?? "");
    if (dir === "inflow" || dir === "outflow") {
      return dir;
    }
    if (dir === "both") {
      return null;
    }
  }
  return null;
}

function isUnambiguousCashflowDirectionHeading(label: string): boolean {
  const dir = segmentDirection(label);
  return CASHFLOW_DIRECTION_HEADING_RE.test(label) && (dir === "inflow" || dir === "outflow");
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
        path = pushHeading(path, headingSegment(label));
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
