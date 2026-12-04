import { describe, expect, it } from "vitest";
import type { TenantContext } from "@agentforge/core";
import { foldCategories, type CashflowCategory, type CashflowItem, type FinanceSheet } from "@agentforge/core/finance";
import { guardFinanceInput } from "../finance-privacy";
import { parseCashflowInput } from "./parse-cashflow";

const TENANT = { organizationId: "o", workspaceId: "w", userId: "u", role: "owner" } as unknown as TenantContext;

/** The importer's own output for an Indonesian cash book, months as columns, trimmed to two months. */
const WIDE = [
  "Sheet: Arus Kas 2024",
  "Saldo awal (1 Jan 2024): 45000000",
  "Keterangan | Jan 2024 | Feb 2024",
  "[KAS MASUK] Penjualan tunai | 54200000 | 51800000",
  "[KAS MASUK] Penjualan QRIS & transfer | 33600000 | 32100000",
  "[KAS MASUK] Pendapatan katering | 0 | 3500000",
  "[KAS MASUK] Penjualan biji kopi retail | 4200000 | 3900000",
  "[subtotal] [KAS MASUK] Total masuk | 92000000 | 91300000",
  "[KAS KELUAR] Pembelian bahan baku | 34100000 | 33000000",
  "[KAS KELUAR] Sewa tempat | 15000000 | 15000000",
  "[KAS KELUAR] Perlengkapan & kemasan | 4500000 | 4200000",
  "[KAS KELUAR] Perawatan mesin (overhaul) | 0 | 12000000",
  "[subtotal] [KAS KELUAR] Total keluar | 53600000 | 64200000",
  "[subtotal] [KAS KELUAR] Arus kas bersih | 38400000 | 27100000",
].join("\n");

/** The importer's output for a bank export it has already summed to month x category. */
const LEDGER = [
  "Sheet: bank-export-2024",
  "Ledger: 8 rows summed to one figure per month and category (signs as written)",
  "Note: Financing is financing, so it is outside operating cash in and cash out",
  "Cloud hosting (2024-01): -14200",
  "Payroll (2024-01): -196000",
  "Subscription revenue (2024-01): 44000",
  "Interest income (2024-01): 980",
  "Financing (2024-05): 2500000",
  "Subscription revenue (2024-05): 58120",
  "[subtotal] Operating cash in (2024-01): 44980",
  "[subtotal] Operating cash out (2024-01): 210200",
].join("\n");

/** A bank export nobody aggregated: one transaction per line, several on the same day. */
const RAW_LEDGER = [
  "Rent (2024-01-01): -12500",
  "Subscription revenue (2024-01-01): 31200",
  "Cloud hosting (2024-01-03): -14200",
  "Subscription revenue (2024-01-15): 12800",
  "Rent (2024-02-01): -12500",
].join("\n");

const parse = (figures: string) => parseCashflowInput(TENANT, { figures });
const rowAt = (items: readonly CashflowItem[], label: string, period: string) =>
  items.find((item) => item.label === label && item.period === period);

describe("an Indonesian cash book with months as columns", () => {
  it("answers with one cash-in and one cash-out row per month, named for the book's language", async () => {
    const parsed = (await parse(WIDE)) as { items: CashflowItem[]; periods: string[] };
    expect(parsed.periods).toEqual(["Jan 2024", "Feb 2024"]);
    expect(rowAt(parsed.items, "Total kas masuk", "Jan 2024")?.amount).toBe(92_000_000);
    expect(rowAt(parsed.items, "Total kas keluar", "Jan 2024")?.amount).toBe(53_600_000);
    expect(rowAt(parsed.items, "Total kas masuk", "Feb 2024")?.amount).toBe(91_300_000);
  });

  it("never adds a subtotal row to the rows it totals", async () => {
    const parsed = (await parse(WIDE)) as { items: CashflowItem[] };
    // Total masuk is 92.000.000. Counting it as a category too would answer 184.000.000.
    expect(rowAt(parsed.items, "Total kas masuk", "Jan 2024")?.amount).toBe(92_000_000);
    expect(parsed.items.filter((item) => item.period === "Jan 2024")).toHaveLength(2);
  });

  it("picks the opening balance up from the fact line above the table", async () => {
    const parsed = (await parse(WIDE)) as { openingCash: number; items: CashflowItem[] };
    expect(parsed.openingCash).toBe(45_000_000);
    expect(parsed.items[0]).toMatchObject({ kind: "opening", amount: 45_000_000, period: "" });
  });

  it("splits each month's outflow into the cost behaviour the breakeven base needs", async () => {
    const parsed = (await parse(WIDE)) as { items: CashflowItem[] };
    expect(rowAt(parsed.items, "Total kas keluar", "Jan 2024")?.breakdown).toEqual({
      variable: 38_600_000,
      fixed: 15_000_000,
      oneOff: 0,
      roles: { rent: 15_000_000 },
    });
    // The overhaul is a single event and is held out of February's fixed base.
    expect(rowAt(parsed.items, "Total kas keluar", "Feb 2024")?.breakdown).toMatchObject({
      variable: 37_200_000,
      fixed: 15_000_000,
      oneOff: 12_000_000,
    });
  });

  it("shows the reader what each source row was read as, with a confidence", async () => {
    const parsed = (await parse(WIDE)) as { categories: { label: string; behaviour?: string }[]; items: CashflowItem[] };
    expect(parsed.categories.find((entry) => entry.label === "Pembelian bahan baku")?.behaviour).toBe("variable");
    expect(parsed.categories.find((entry) => entry.label === "Sewa tempat")?.behaviour).toBe("fixed");
    expect(parsed.items[0]?.classification?.length).toBe(parsed.categories.length);
  });

  it("says so when a subtotal row disagrees with the rows above it", async () => {
    const broken = WIDE.replace("Total keluar | 53600000", "Total keluar | 99000000");
    const parsed = (await parse(broken)) as { warnings: string[] };
    expect(parsed.warnings.some((warning) => warning.includes("Total keluar"))).toBe(true);
  });
});

describe("a bank export", () => {
  it("keeps the names the export used and the sign it wrote", async () => {
    const parsed = (await parse(LEDGER)) as { items: CashflowItem[]; periods: string[]; currency: string };
    expect(parsed.periods).toEqual(["2024-01", "2024-05"]);
    expect(rowAt(parsed.items, "Operating cash in", "2024-01")?.amount).toBe(44_980);
    expect(rowAt(parsed.items, "Operating cash out", "2024-01")?.amount).toBe(210_200);
    expect(parsed.currency).toBe("USD");
  });

  it("keeps the funding round out of operating cash in", async () => {
    const parsed = (await parse(LEDGER)) as { items: CashflowItem[] };
    expect(rowAt(parsed.items, "Financing", "2024-05")?.amount).toBe(2_500_000);
    expect(rowAt(parsed.items, "Operating cash in", "2024-05")?.amount).toBe(58_120);
  });

  it("sums a ledger nobody aggregated into months, several rows a day and all", async () => {
    const parsed = (await parse(RAW_LEDGER)) as { items: CashflowItem[]; periods: string[] };
    expect(parsed.periods).toEqual(["2024-01", "2024-02"]);
    expect(rowAt(parsed.items, "Operating cash in", "2024-01")?.amount).toBe(44_000);
    expect(rowAt(parsed.items, "Operating cash out", "2024-01")?.amount).toBe(26_700);
    expect(rowAt(parsed.items, "Operating cash out", "2024-02")?.amount).toBe(12_500);
  });

  it("does not rescale pasted dot-thousands figures when combined with an uploaded bank balance", async () => {
    const uploaded: FinanceSheet = {
      name: "Cash balance",
      rows: [
        ["Item", "Amount"],
        ["Rekening Bank", "1250000000"],
      ],
    };
    const guarded = guardFinanceInput({ sheet: uploaded });
    const combined = `${guarded.figuresText}\nCash in (Jan): 12.500\nRent (Jan): -5.000`;
    const parsed = (await parse(combined)) as { items: CashflowItem[] };
    expect(rowAt(parsed.items, "Operating cash in", "Jan")?.amount).toBe(12_500);
    expect(rowAt(parsed.items, "Operating cash out", "Jan")?.amount).toBe(5_000);
  });

  it("preserves header-only EUR currency from an imported English bank balance sheet", async () => {
    const uploaded: FinanceSheet = {
      name: "Cash balance",
      rows: [
        ["Item", "Amount EUR"],
        ["Rekening Bank", "1250000000"],
        ["Rent", "200000000"],
      ],
    };
    const guarded = guardFinanceInput({ sheet: uploaded });
    const parsed = (await parse(guarded.figuresText)) as { currency: string; items: CashflowItem[] };
    expect(parsed.currency).toBe("EUR");
  });

  it("reads signed dot-grouped amounts and ignores note punctuation when inferring separator style", async () => {
    const signedOnly = (await parse("Cash in (Jan): 12500\nRent (Jan): -5.000")) as { items: CashflowItem[] };
    expect(rowAt(signedOnly.items, "Operating cash in", "Jan")?.amount).toBe(12_500);
    expect(rowAt(signedOnly.items, "Operating cash out", "Jan")?.amount).toBe(5_000);

    const withNote = (await parse(
      "Note: Figures exclude rent, tax, etc.\nCash in (Jan): 12.500\nRent (Jan): -5.000",
    )) as { items: CashflowItem[] };
    expect(rowAt(withNote.items, "Operating cash in", "Jan")?.amount).toBe(12_500);
    expect(rowAt(withNote.items, "Operating cash out", "Jan")?.amount).toBe(5_000);
  });

  it("prefers explicit amount-cell currencies over currency names mentioned in the sheet title", async () => {
    const uploaded: FinanceSheet = {
      name: "GBP converted to SGD",
      rows: [
        ["Item", "Period", "Amount SGD"],
        ["Cash in", "Jan", "12000"],
        ["Rent", "Jan", "-3000"],
      ],
    };
    const guarded = guardFinanceInput({ sheet: uploaded });
    const parsed = (await parse(guarded.figuresText)) as { currency: string; items: CashflowItem[] };
    expect(parsed.currency).toBe("SGD");
    expect(rowAt(parsed.items, "Operating cash in", "Jan")?.amount).toBe(12_000);
  });

  it("ignores nonnumeric foreign-currency placeholders when choosing the reporting currency", async () => {
    const withUsdTitle = [
      "Sheet: USD",
      "Label | Jan | Feb",
      "Cash in | 12000 | Pending EUR conversion",
      "Rent | -2500 | -2700",
    ].join("\n");
    const parsedUsd = (await parse(withUsdTitle)) as { currency: string; items: CashflowItem[] };
    expect(parsedUsd.currency).toBe("USD");
    expect(rowAt(parsedUsd.items, "Operating cash in", "Jan")?.amount).toBe(12_000);
    expect(rowAt(parsedUsd.items, "Operating cash out", "Jan")?.amount).toBe(2_500);

    const withSgdTitle = [
      "Sheet: SGD",
      "Label | Jan | Feb",
      "Cash in | 12000 | Pending EUR conversion",
      "Rent | -2500 | -2700",
    ].join("\n");
    const parsedSgd = (await parse(withSgdTitle)) as { currency: string; items: CashflowItem[] };
    expect(parsedSgd.currency).toBe("SGD");

    const declaredEuro = [
      "Currency: EUR",
      "Opening cash: 90000",
      "Label | Jan | Feb",
      "Cash in | 12000 | 13000",
      "Rent | -2500 | -2700",
    ].join("\n");
    const parsedDeclaredEuro = (await parse(declaredEuro)) as { currency: string; items: CashflowItem[] };
    expect(parsedDeclaredEuro.currency).toBe("EUR");
    expect(rowAt(parsedDeclaredEuro.items, "Operating cash in", "Jan")?.amount).toBe(12_000);

    const annotatedEuro = [
      "Currency: EUR (€)",
      "Label | Jan | Feb",
      "Cash in | 12000 | 13000",
      "Rent | -2500 | -2700",
    ].join("\n");
    const parsedAnnotatedEuro = (await parse(annotatedEuro)) as { currency: string; items: CashflowItem[] };
    expect(parsedAnnotatedEuro.currency).toBe("EUR");
    expect(rowAt(parsedAnnotatedEuro.items, "Operating cash in", "Jan")?.amount).toBe(12_000);

    const rowLabelNotDeclaration = [
      "Sheet: USD",
      "Label | Jan | Feb",
      "Cash in | 12000 | 13000",
      "Currency: EUR conversion fees | -2500 | -2700",
    ].join("\n");
    const parsedRowLabel = (await parse(rowLabelNotDeclaration)) as { currency: string; items: CashflowItem[] };
    expect(parsedRowLabel.currency).toBe("USD");
    expect(rowAt(parsedRowLabel.items, "Operating cash in", "Jan")?.amount).toBe(12_000);
  });

  it("preserves three-decimal IDR fractions and raw point-grouped rupiah without inflation", async () => {
    const fractionalIdr: FinanceSheet = {
      name: "Arus Kas",
      rows: [
        ["Item", "Period", "Amount IDR"],
        ["Cash in", "Jan", "1,234"],
        ["Rent", "Jan", "-12,50"],
      ],
    };
    const guarded = guardFinanceInput({ sheet: fractionalIdr });
    const parsed = (await parse(guarded.figuresText)) as { currency: string; items: CashflowItem[] };
    expect(parsed.currency).toBe("IDR");
    expect(rowAt(parsed.items, "Operating cash in", "Jan")?.amount).toBeCloseTo(1.234, 6);
    expect(rowAt(parsed.items, "Operating cash out", "Jan")?.amount).toBeCloseTo(12.5, 6);

    const rawPointRupiah = (await parse("Cash in (Jan): Rp 1.250\nRent (Jan): Rp -500")) as {
      currency: string;
      items: CashflowItem[];
    };
    expect(rawPointRupiah.currency).toBe("IDR");
    expect(rowAt(rawPointRupiah.items, "Operating cash in", "Jan")?.amount).toBe(1_250);
    expect(rowAt(rawPointRupiah.items, "Operating cash out", "Jan")?.amount).toBe(500);

    const prefixedCommaDecimalIdr: FinanceSheet = {
      name: "Arus Kas",
      rows: [
        ["Item", "Jan", "Feb"],
        ["Cash in", "IDR 1,234", "IDR 1.000,50"],
        ["Rent", "IDR -12,50", "IDR -20,00"],
      ],
    };
    const guardedWide = guardFinanceInput({ sheet: prefixedCommaDecimalIdr });
    const parsedWide = (await parse(guardedWide.figuresText)) as { currency: string; items: CashflowItem[] };
    expect(parsedWide.currency).toBe("IDR");
    expect(rowAt(parsedWide.items, "Operating cash in", "Jan")?.amount).toBeCloseTo(1.234, 6);
    expect(rowAt(parsedWide.items, "Operating cash in", "Feb")?.amount).toBeCloseTo(1_000.5, 6);

    // Padded three-decimal IDR output (`IDR 1.2340`) must NOT vote as point-decimal evidence for
    // subsequent unmarked pasted thousands (`12.500` stays 12,500 rather than shrinking to 12.5).
    const fractionalPlusIntegerIdr: FinanceSheet = {
      name: "Arus Kas",
      rows: [
        ["Item", "Period", "Amount IDR"],
        ["Cash in", "Jan", "1,234"],
        ["Rent", "Jan", "-12,00"],
      ],
    };
    const guardedFractional = guardFinanceInput({ sheet: fractionalPlusIntegerIdr });
    const withPastedThousands = `${guardedFractional.figuresText}\nCash in (Feb): 12.500`;
    const parsedMixedPaste = (await parse(withPastedThousands)) as { currency: string; items: CashflowItem[] };
    expect(parsedMixedPaste.currency).toBe("IDR");
    expect(rowAt(parsedMixedPaste.items, "Operating cash in", "Jan")?.amount).toBeCloseTo(1.234, 6);
    expect(rowAt(parsedMixedPaste.items, "Operating cash out", "Jan")?.amount).toBe(12);
    expect(rowAt(parsedMixedPaste.items, "Operating cash in", "Feb")?.amount).toBe(12_500);

    // Raw four-place rupiah decimals (`Rp 12.3450`) in a workbook remain point-decimal evidence so
    // an accompanying unmarked three-decimal expense (`-1.234`) is not inflated 1,000x to 1,234.
    const rawFourPlaceDecimalSheet: FinanceSheet = {
      name: "Summary",
      rows: [
        ["Item", "Period", "Amount"],
        ["Cash in", "Jan", "Rp 12.3450"],
        ["Rent", "Jan", "-1.234"],
      ],
    };
    const guardedRawFourPlace = guardFinanceInput({ sheet: rawFourPlaceDecimalSheet });
    const parsedRawFourPlace = (await parse(guardedRawFourPlace.figuresText)) as {
      currency: string;
      items: CashflowItem[];
    };
    expect(parsedRawFourPlace.currency).toBe("IDR");
    expect(rowAt(parsedRawFourPlace.items, "Operating cash in", "Jan")?.amount).toBeCloseTo(12.345, 6);
    expect(rowAt(parsedRawFourPlace.items, "Operating cash out", "Jan")?.amount).toBeCloseTo(1.234, 6);

    // Payout sheet with `Employee Bank Account Name` and `Employee Account Number` keeps payouts
    // under distinct pseudonyms instead of turning the label into `[account]` and dropping the row.
    const accountHolderPayoutSheet: FinanceSheet = {
      name: "Payouts",
      rows: [
        ["Employee Bank Account Name", "Employee Account Number", "Period", "Amount"],
        ["Budi Santoso", "1234567890", "Jan", "-900"],
      ],
    };
    const guardedAccountHolder = guardFinanceInput({ sheet: accountHolderPayoutSheet });
    expect(guardedAccountHolder.figuresText).not.toContain("Budi Santoso");
    expect(guardedAccountHolder.figuresText).not.toContain("1234567890");
    const parsedAccountHolder = (await parse(guardedAccountHolder.figuresText)) as {
      items: CashflowItem[];
    };
    expect(rowAt(parsedAccountHolder.items, "Operating cash out", "Jan")?.amount).toBe(900);
  });

  it("keeps SGD sheet currency on Amount ($) while preserving USD on standalone Amount ($) sheets", async () => {
    const sgdDollarHeader: FinanceSheet = {
      name: "SGD",
      rows: [
        ["Item", "Period", "Amount ($)"],
        ["Cash in", "Jan", "1200"],
        ["Rent", "Jan", "-300"],
      ],
    };
    const guarded = guardFinanceInput({ sheet: sgdDollarHeader });
    const parsed = (await parse(guarded.figuresText)) as { currency: string; items: CashflowItem[] };
    expect(parsed.currency).toBe("SGD");
    expect(rowAt(parsed.items, "Operating cash in", "Jan")?.amount).toBe(1_200);
    expect(rowAt(parsed.items, "Operating cash out", "Jan")?.amount).toBe(300);

    // Explicit SGD denomination footnote on an `Amount ($)` sheet beats unqualified `$` both on
    // workbook import and in pasted figures text, while an incidental `Pending EUR conversion`
    // note does not override `$`.
    const sgdFootnoteSheet: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Period", "Amount ($)"],
        ["Receipt", "Jan", "1200"],
        ["All amounts are in SGD"],
      ],
    };
    const guardedSgdFootnote = guardFinanceInput({ sheet: sgdFootnoteSheet });
    const parsedSgdFootnote = (await parse(guardedSgdFootnote.figuresText)) as {
      currency: string;
      items: CashflowItem[];
    };
    expect(parsedSgdFootnote.currency).toBe("SGD");
    expect(rowAt(parsedSgdFootnote.items, "Operating cash in", "Jan")?.amount).toBe(1_200);

    const pastedSgdFootnote = (await parse(
      "Sheet: Cash Flow\nReceipt (Jan): $ 1200\nNote: All amounts are in SGD",
    )) as { currency: string; items: CashflowItem[] };
    expect(pastedSgdFootnote.currency).toBe("SGD");

    // Comma-separated rounding/scale qualifiers after a currency declaration must also be
    // recognized for both workbook imports and pasted figures.
    const sgdRoundedFootnoteSheet: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Period", "Amount ($)"],
        ["Receipt", "Jan", "1200"],
        ["All amounts are in SGD, rounded to the nearest dollar."],
      ],
    };
    const guardedSgdRounded = guardFinanceInput({ sheet: sgdRoundedFootnoteSheet });
    const parsedSgdRounded = (await parse(guardedSgdRounded.figuresText)) as {
      currency: string;
      items: CashflowItem[];
    };
    expect(parsedSgdRounded.currency).toBe("SGD");
    expect(rowAt(parsedSgdRounded.items, "Operating cash in", "Jan")?.amount).toBe(1_200);

    const pastedSgdRounded = (await parse(
      "Sheet: Cash Flow\nReceipt (Jan): $ 1200\nNote: All amounts are in SGD, rounded to the nearest dollar.",
    )) as { currency: string; items: CashflowItem[] };
    expect(pastedSgdRounded.currency).toBe("SGD");

    // Section heading containing embedded denomination words (`CASH OUT - AMOUNTS IN USD`) must
    // remain a section heading (not a note) so positive expenses under it stay cash out.
    const sectionWithEmbeddedDenomination: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Period", "Amount"],
        ["CASH IN"],
        ["Receipt", "Jan", "1200"],
        ["CASH OUT - AMOUNTS IN USD"],
        ["Rent", "Jan", "300"],
      ],
    };
    const guardedSection = guardFinanceInput({ sheet: sectionWithEmbeddedDenomination });
    const parsedSection = (await parse(guardedSection.figuresText)) as {
      currency: string;
      items: CashflowItem[];
    };
    expect(rowAt(parsedSection.items, "Operating cash in", "Jan")?.amount).toBe(1_200);
    expect(rowAt(parsedSection.items, "Operating cash out", "Jan")?.amount).toBe(300);

    // Scoped prior-year currency note (`Prior-year figures are in SGD.`) must NOT override
    // current-year `$` figures in either uploaded workbooks or pasted notes.
    const priorYearSgdNoteSheet: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Period", "Amount ($)"],
        ["Receipt", "Jan", "1200"],
        ["Note: Prior-year figures are in SGD."],
      ],
    };
    const guardedPriorYear = guardFinanceInput({ sheet: priorYearSgdNoteSheet });
    const parsedPriorYear = (await parse(guardedPriorYear.figuresText)) as {
      currency: string;
      items: CashflowItem[];
    };
    expect(parsedPriorYear.currency).toBe("USD");
    expect(rowAt(parsedPriorYear.items, "Operating cash in", "Jan")?.amount).toBe(1_200);

    const pastedPriorYear = (await parse(
      "Sheet: Cash Flow\nReceipt (Jan): $ 1200\nNote: Prior-year figures are in SGD.",
    )) as { currency: string; items: CashflowItem[] };
    expect(pastedPriorYear.currency).toBe("USD");

    const pastedScopedTrailing = (await parse(
      "Sheet: Cash Flow\nReceipt (Jan): $ 1200\nNote: Amounts in SGD, prior year only.",
    )) as { currency: string; items: CashflowItem[] };
    expect(pastedScopedTrailing.currency).toBe("USD");

    const pastedMultiCurrencyList = (await parse(
      "Sheet: Cash Flow\nReceipt (Jan): $ 1200\nNote: Amounts in SGD, JPY and USD.",
    )) as { currency: string; items: CashflowItem[] };
    expect(pastedMultiCurrencyList.currency).toBe("USD");

    // Unprefixed uppercase scoped currency note inside `CASH OUT` stays a note (never replaces
    // the `CASH OUT` section heading) and does not override `$` currency on current figures.
    const uppercaseScopedNoteInCashOut: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Period", "Amount ($)"],
        ["CASH OUT"],
        ["AMOUNTS IN SGD, PRIOR YEAR ONLY."],
        ["Rent", "Jan", "300"],
      ],
    };
    const guardedScopedNote = guardFinanceInput({ sheet: uppercaseScopedNoteInCashOut });
    const parsedScopedNote = (await parse(guardedScopedNote.figuresText)) as {
      currency: string;
      items: CashflowItem[];
    };
    expect(parsedScopedNote.currency).toBe("USD");
    expect(rowAt(parsedScopedNote.items, "Operating cash out", "Jan")?.amount).toBe(300);
    expect(rowAt(parsedScopedNote.items, "Operating cash in", "Jan")?.amount).toBe(0);

    // Same scoped prior-year note on a plain `Amount` column (no `$`) stays excluded from
    // currency fallback so English sheets keep the USD default instead of inheriting SGD.
    const plainAmountScopedNote: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Period", "Amount"],
        ["Receipt", "Jan", "1200"],
        ["AMOUNTS IN SGD, PRIOR YEAR ONLY."],
      ],
    };
    const guardedPlainScoped = guardFinanceInput({ sheet: plainAmountScopedNote });
    const parsedPlainScoped = (await parse(guardedPlainScoped.figuresText)) as {
      currency: string;
      items: CashflowItem[];
    };
    expect(parsedPlainScoped.currency).toBe("USD");
    expect(rowAt(parsedPlainScoped.items, "Operating cash in", "Jan")?.amount).toBe(1_200);

    // Mixed-case `Cash Out` heading remains an active section even when a currency footnote is
    // the only other single-cell row in the block.
    const titleCaseCashOutWithNote: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Period", "Amount ($)"],
        ["Cash Out"],
        ["Amounts in SGD, prior year only."],
        ["Rent", "Jan", "300"],
      ],
    };
    const guardedTitleCase = guardFinanceInput({ sheet: titleCaseCashOutWithNote });
    const parsedTitleCase = (await parse(guardedTitleCase.figuresText)) as {
      currency: string;
      items: CashflowItem[];
    };
    expect(parsedTitleCase.currency).toBe("USD");
    expect(rowAt(parsedTitleCase.items, "Operating cash out", "Jan")?.amount).toBe(300);
    expect(rowAt(parsedTitleCase.items, "Operating cash in", "Jan")?.amount).toBe(0);

    // Lone `Payments` / `Expenses` headings keep unsigned expenses as cash outflows, while
    // `Payments received` keeps positive customer receipts as cash inflows.
    for (const heading of ["Payments", "Expenses"]) {
      const outflowSheet: FinanceSheet = {
        name: "Cash Flow",
        rows: [
          ["Item", "Period", "Amount"],
          [heading],
          ["Rent", "Jan", "1200"],
        ],
      };
      const guardedOutflow = guardFinanceInput({ sheet: outflowSheet });
      const parsedOutflow = (await parse(guardedOutflow.figuresText)) as {
        items: CashflowItem[];
      };
      expect(rowAt(parsedOutflow.items, "Operating cash out", "Jan")?.amount).toBe(1_200);
      expect(rowAt(parsedOutflow.items, "Operating cash in", "Jan")?.amount).toBe(0);
    }

    const paymentsReceivedSheet: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Period", "Amount"],
        ["Payments received"],
        ["Customer A", "Jan", "1200"],
      ],
    };
    const guardedPaymentsReceived = guardFinanceInput({ sheet: paymentsReceivedSheet });
    const parsedPaymentsReceived = (await parse(guardedPaymentsReceived.figuresText)) as {
      items: CashflowItem[];
    };
    expect(rowAt(parsedPaymentsReceived.items, "Operating cash in", "Jan")?.amount).toBe(1_200);
    expect(rowAt(parsedPaymentsReceived.items, "Operating cash out", "Jan")?.amount).toBe(0);

    // A lone dual-direction heading (`Receipts and Disbursements`, `CASH IN / CASH OUT`) must not
    // tag negative one-off payments as inflows and collapse their cost behaviour into `fixed`.
    for (const heading of [
      "Receipts and Disbursements",
      "RECEIPTS AND DISBURSEMENTS",
      "Cash In and Out",
      "CASH IN / CASH OUT",
    ]) {
      const dualDirectionSheet: FinanceSheet = {
        name: "Cash Flow",
        rows: [
          ["Item", "Jan", "Feb"],
          [heading],
          ["Sales", "2000", "2100"],
          ["Office renovation", "-1200", "0"],
        ],
      };
      const guardedDual = guardFinanceInput({ sheet: dualDirectionSheet });
      const parsedDual = (await parse(guardedDual.figuresText)) as {
        items: CashflowItem[];
      };
      expect(rowAt(parsedDual.items, "Operating cash in", "Jan")?.amount).toBe(2_000);
      const janOut = rowAt(parsedDual.items, "Operating cash out", "Jan");
      expect(janOut?.amount).toBe(1_200);
      expect(janOut?.breakdown?.oneOff).toBe(1_200);
      expect(janOut?.breakdown?.fixed).toBe(0);
    }

    // Unsigned workbooks preserve cash-out direction under `CASH OUT` -> `Income Tax` and under
    // `CASH IN / CASH OUT` -> `Cash Out`.
    for (const headings of [
      ["CASH OUT", "Income Tax"],
      ["CASH IN / CASH OUT", "Cash Out"],
    ]) {
      const nestedOutflowSheet: FinanceSheet = {
        name: "Cash Flow",
        rows: [
          ["Item", "Jan", "Feb"],
          [headings[0] ?? ""],
          [headings[1] ?? ""],
          ["Corporate tax", "100", "200"],
        ],
      };
      const guardedNested = guardFinanceInput({ sheet: nestedOutflowSheet });
      const parsedNested = (await parse(guardedNested.figuresText)) as {
        items: CashflowItem[];
      };
      expect(rowAt(parsedNested.items, "Operating cash in", "Jan")?.amount).toBe(0);
      expect(rowAt(parsedNested.items, "Operating cash out", "Jan")?.amount).toBe(100);
      expect(rowAt(parsedNested.items, "Operating cash in", "Feb")?.amount).toBe(0);
      expect(rowAt(parsedNested.items, "Operating cash out", "Feb")?.amount).toBe(200);
    }

    // Unsectioned, unsigned rows starting at zero keep label-based expense classification rather
    // than turning a later positive magnitude into receipts; signed rows preceded by zero and a
    // positive refund keep their one-off expense behaviour for later negative periods.
    const zeroLeadingUnsignedSheet: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Jan", "Feb"],
        ["Office renovation", "0", "1200"],
      ],
    };
    const guardedUnsignedZero = guardFinanceInput({ sheet: zeroLeadingUnsignedSheet });
    const parsedUnsignedZero = (await parse(guardedUnsignedZero.figuresText)) as {
      items: CashflowItem[];
    };
    expect(rowAt(parsedUnsignedZero.items, "Operating cash in", "Feb")?.amount).toBe(0);
    const febUnsignedOut = rowAt(parsedUnsignedZero.items, "Operating cash out", "Feb");
    expect(febUnsignedOut?.amount).toBe(1_200);
    expect(febUnsignedOut?.breakdown?.oneOff).toBe(1_200);
    expect(febUnsignedOut?.breakdown?.fixed).toBe(0);

    const signedRefundThenExpenseSheet: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Jan", "Feb", "Mar"],
        ["Sales", "5000", "5000", "5000"],
        ["Office renovation", "0", "200", "-1200"],
      ],
    };
    const guardedSignedRefund = guardFinanceInput({ sheet: signedRefundThenExpenseSheet });
    const parsedSignedRefund = (await parse(guardedSignedRefund.figuresText)) as {
      items: CashflowItem[];
    };
    expect(rowAt(parsedSignedRefund.items, "Operating cash in", "Feb")?.amount).toBe(5_200);
    expect(rowAt(parsedSignedRefund.items, "Operating cash out", "Feb")?.amount).toBe(0);
    expect(rowAt(parsedSignedRefund.items, "Operating cash in", "Mar")?.amount).toBe(5_000);
    const marOut = rowAt(parsedSignedRefund.items, "Operating cash out", "Mar");
    expect(marOut?.amount).toBe(1_200);
    expect(marOut?.breakdown?.oneOff).toBe(1_200);
    expect(marOut?.breakdown?.fixed).toBe(0);

    // Credits-only bank export (`Ledger:` transaction list with all positive amounts) honors the
    // ledger signs so Consulting and Card Settlement deposits count as operating cash in.
    const creditsOnlyBankExport: FinanceSheet = {
      name: "Bank Export",
      rows: [
        ["Date", "Category", "Amount"],
        ["2024-01-03", "Consulting", "2500"],
        ["2024-01-05", "Card Settlement", "1000"],
        ["2024-01-09", "Consulting", "1500"],
        ["2024-01-12", "Card Settlement", "1200"],
        ["2024-01-18", "Consulting", "1500"],
        ["2024-01-24", "Card Settlement", "800"],
        ["2024-02-03", "Consulting", "2200"],
        ["2024-02-05", "Card Settlement", "1100"],
        ["2024-02-09", "Consulting", "1700"],
        ["2024-02-12", "Card Settlement", "1300"],
        ["2024-02-18", "Consulting", "1600"],
        ["2024-02-24", "Card Settlement", "800"],
      ],
    };
    const guardedCredits = guardFinanceInput({ sheet: creditsOnlyBankExport });
    expect(guardedCredits.figuresText).toContain("Ledger:");
    const parsedCredits = (await parse(guardedCredits.figuresText)) as {
      items: CashflowItem[];
      warnings: string[];
    };
    expect(rowAt(parsedCredits.items, "Operating cash in", "2024-01")?.amount).toBe(8_500);
    expect(rowAt(parsedCredits.items, "Operating cash out", "2024-01")?.amount).toBe(0);
    expect(rowAt(parsedCredits.items, "Operating cash in", "2024-02")?.amount).toBe(8_700);
    expect(rowAt(parsedCredits.items, "Operating cash out", "2024-02")?.amount).toBe(0);
    expect(parsedCredits.warnings).toEqual([]);

    // Mixed-case `Cash In` preserves its direction across a neutral subheading (`Card Settlements`),
    // while a subsequent explicit `Cash Out` heading replaces it.
    const mixedCaseNestedCashflow: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Jan", "Feb"],
        ["Cash In"],
        ["Card Settlements"],
        ["Shopify", "300", "400"],
        ["Cash Out"],
        ["Rent", "100", "100"],
      ],
    };
    const guardedMixedNested = guardFinanceInput({ sheet: mixedCaseNestedCashflow });
    const parsedMixedNested = (await parse(guardedMixedNested.figuresText)) as {
      items: CashflowItem[];
    };
    expect(rowAt(parsedMixedNested.items, "Operating cash in", "Jan")?.amount).toBe(300);
    expect(rowAt(parsedMixedNested.items, "Operating cash out", "Jan")?.amount).toBe(100);
    expect(rowAt(parsedMixedNested.items, "Operating cash in", "Feb")?.amount).toBe(400);
    expect(rowAt(parsedMixedNested.items, "Operating cash out", "Feb")?.amount).toBe(100);

    // Explicit `CASH OUT` parent keeps generic child (`Revenue Sharing`) on the outflow side so
    // negative sales commissions preserve their `variable` cost behaviour.
    const revenueSharingUnderCashOut: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Jan", "Feb"],
        ["CASH OUT"],
        ["Revenue Sharing"],
        ["Sales commissions", "-200", "-300"],
      ],
    };
    const guardedRevShare = guardFinanceInput({ sheet: revenueSharingUnderCashOut });
    const parsedRevShare = (await parse(guardedRevShare.figuresText)) as {
      items: CashflowItem[];
    };
    const janRevShareOut = rowAt(parsedRevShare.items, "Operating cash out", "Jan");
    expect(janRevShareOut?.amount).toBe(200);
    expect(janRevShareOut?.breakdown?.variable).toBe(200);
    expect(janRevShareOut?.breakdown?.fixed).toBe(0);

    // Unsectioned unsigned workbooks recognize plural inflow labels (`Grants received`,
    // `Client invoices collected`) and explicit money-direction phrases (`Supplier invoices paid`
    // vs `Subscription fees received`).
    const pluralInflowsSheet: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Jan", "Feb"],
        ["Grants received", "500", "700"],
        ["Client invoices collected", "1000", "1200"],
      ],
    };
    const guardedPluralInflows = guardFinanceInput({ sheet: pluralInflowsSheet });
    const parsedPluralInflows = (await parse(guardedPluralInflows.figuresText)) as {
      items: CashflowItem[];
    };
    expect(rowAt(parsedPluralInflows.items, "Operating cash in", "Jan")?.amount).toBe(1_500);
    expect(rowAt(parsedPluralInflows.items, "Operating cash out", "Jan")?.amount).toBe(0);
    expect(rowAt(parsedPluralInflows.items, "Operating cash in", "Feb")?.amount).toBe(1_900);
    expect(rowAt(parsedPluralInflows.items, "Operating cash out", "Feb")?.amount).toBe(0);

    const invoiceAndFeeDirections = (await parse(
      "Sales invoices paid by customers (Jan): 500\nCustomer payments net of processing fees (Jan): 500\nCustomer payments after hours - processing fees (Jan): 100\nSales invoice processing fees paid (Jan): 100\nSupplier invoices paid (Jan): 100\nService fees received (Jan): 500\nSubscription fees received (Jan): 50\nSubscription fees (Feb): 40",
    )) as { items: CashflowItem[] };
    expect(rowAt(invoiceAndFeeDirections.items, "Operating cash in", "Jan")?.amount).toBe(1_550);
    expect(rowAt(invoiceAndFeeDirections.items, "Operating cash out", "Jan")?.amount).toBe(300);
    expect(rowAt(invoiceAndFeeDirections.items, "Operating cash in", "Feb")?.amount).toBe(0);
    expect(rowAt(invoiceAndFeeDirections.items, "Operating cash out", "Feb")?.amount).toBe(40);

    // Partial refund netting against an unsigned expense (`Rent: 100` + `Rent: -20` -> net `80`)
    // keeps the sheet unsigned so net rent stays cash out; a mixed-format summary (`Sales: +1000`,
    // `Rent: 200`) applies explicit `+` only to the signed row while leaving unsigned `Rent` as
    // cash out; an explicitly signed reversal ledger (`+500`, `-100`, `+100`) keeps `+500` as cash in.
    const partialRefundOnUnsigned = (await parse("Sales (Jan): 1000\nRent (Jan): 100\nRent (Jan): -20")) as {
      items: CashflowItem[];
    };
    expect(rowAt(partialRefundOnUnsigned.items, "Operating cash in", "Jan")?.amount).toBe(1_000);
    expect(rowAt(partialRefundOnUnsigned.items, "Operating cash out", "Jan")?.amount).toBe(80);

    const mixedPlusAndUnsignedSummary = (await parse("Sales (Jan): +1000\nRent (Jan): 200")) as {
      items: CashflowItem[];
    };
    expect(rowAt(mixedPlusAndUnsignedSummary.items, "Operating cash in", "Jan")?.amount).toBe(1_000);
    expect(rowAt(mixedPlusAndUnsignedSummary.items, "Operating cash out", "Jan")?.amount).toBe(200);

    // Uploaded workbooks preserve explicit `+` signs through normalization so unsectioned unsigned
    // sheets keep `+500` Consulting on cash in and `200` Rent on cash out, and mixed rows such as
    // `Rent | 0 | 200 | +50` split unsigned expenses from explicitly plus-signed credits cleanly.
    const uploadedExplicitPlusSheet: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Period", "Amount ($)"],
        ["Consulting", "Jan", "+500"],
        ["Rent", "Jan", "200"],
      ],
    };
    const guardedExplicitPlus = guardFinanceInput({ sheet: uploadedExplicitPlusSheet });
    expect(guardedExplicitPlus.figuresText).toContain("Consulting (Jan): $ +500");
    const parsedUploadedPlus = (await parse(guardedExplicitPlus.figuresText)) as {
      currency: string;
      items: CashflowItem[];
    };
    expect(parsedUploadedPlus.currency).toBe("USD");
    expect(rowAt(parsedUploadedPlus.items, "Operating cash in", "Jan")?.amount).toBe(500);
    expect(rowAt(parsedUploadedPlus.items, "Operating cash out", "Jan")?.amount).toBe(200);

    const mixedRowRentRefund = (await parse("Item | Jan | Feb | Mar\nRent | 0 | 200 | +50")) as {
      periods: string[];
      items: CashflowItem[];
      categories: readonly CashflowCategory[];
    };
    expect(mixedRowRentRefund.periods).toEqual(["Jan", "Feb", "Mar"]);
    expect(rowAt(mixedRowRentRefund.items, "Operating cash in", "Feb")?.amount).toBe(0);
    expect(rowAt(mixedRowRentRefund.items, "Operating cash out", "Feb")?.amount).toBe(200);
    expect(rowAt(mixedRowRentRefund.items, "Operating cash in", "Mar")?.amount).toBe(50);
    expect(rowAt(mixedRowRentRefund.items, "Operating cash out", "Mar")?.amount).toBe(0);
    const refoldedRent = foldCategories(mixedRowRentRefund.categories);
    expect(refoldedRent.get("Feb")).toMatchObject({ cashIn: 0, cashOut: 200 });
    expect(refoldedRent.get("Mar")).toMatchObject({ cashIn: 50, cashOut: 0 });

    const mixedRowPlusFirstOrder = (await parse("Item | Jan | Feb | Mar\nRent | 0 | +50 | 200")) as {
      periods: string[];
      items: CashflowItem[];
    };
    expect(mixedRowPlusFirstOrder.periods).toEqual(["Jan", "Feb", "Mar"]);
    expect(rowAt(mixedRowPlusFirstOrder.items, "Operating cash in", "Feb")?.amount).toBe(50);
    expect(rowAt(mixedRowPlusFirstOrder.items, "Operating cash out", "Mar")?.amount).toBe(200);

    const samePeriodUnsignedAndPlus = (await parse("Rent (Jan): 200\nRent (Jan): +50")) as {
      items: CashflowItem[];
    };
    expect(rowAt(samePeriodUnsignedAndPlus.items, "Operating cash out", "Jan")?.amount).toBe(200);
    expect(rowAt(samePeriodUnsignedAndPlus.items, "Operating cash in", "Jan")?.amount).toBe(50);

    // Same-period unsigned expenses, explicit credits, and negative refunds must allocate
    // commutatively across all six input row permutations.
    const mixedTriples: ReadonlyArray<readonly [string, string, string]> = [
      ["200", "+50", "-20"],
      ["200", "-20", "+50"],
      ["+50", "200", "-20"],
      ["+50", "-20", "200"],
      ["-20", "200", "+50"],
      ["-20", "+50", "200"],
    ];
    for (const [first, second, third] of mixedTriples) {
      const permuted = (await parse(`Rent (Jan): ${first}\nRent (Jan): ${second}\nRent (Jan): ${third}`)) as {
        items: CashflowItem[];
      };
      expect(rowAt(permuted.items, "Operating cash out", "Jan")?.amount).toBe(180);
      expect(rowAt(permuted.items, "Operating cash in", "Jan")?.amount).toBe(50);
    }

    // Mixed-case `Cash Out` keeps `Income Tax` nested so tax items stay cash outflows.
    const mixedCaseCashOutIncomeTax: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Jan", "Feb"],
        ["Cash Out"],
        ["Income Tax"],
        ["Tax settlement", "100", "200"],
      ],
    };
    const guardedIncomeTax = guardFinanceInput({ sheet: mixedCaseCashOutIncomeTax });
    const parsedIncomeTax = (await parse(guardedIncomeTax.figuresText)) as { items: CashflowItem[] };
    expect(rowAt(parsedIncomeTax.items, "Operating cash out", "Jan")?.amount).toBe(100);
    expect(rowAt(parsedIncomeTax.items, "Operating cash in", "Jan")?.amount).toBe(0);

    // Mixed-case `Cash Out` keeps contra-revenue child headings (`Revenue Refunds`) on cash out
    // while a standalone peer `Revenue` heading still opens an inflow section.
    const cashOutRevenueRefundsSheet: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Jan", "Feb"],
        ["Cash Out"],
        ["Revenue Refunds"],
        ["Customer refund", "500", "0"],
        ["Revenue"],
        ["Consulting", "900", "1000"],
      ],
    };
    const guardedRevRefunds = guardFinanceInput({ sheet: cashOutRevenueRefundsSheet });
    const parsedRevRefunds = (await parse(guardedRevRefunds.figuresText)) as { items: CashflowItem[] };
    expect(rowAt(parsedRevRefunds.items, "Operating cash out", "Jan")?.amount).toBe(500);
    expect(rowAt(parsedRevRefunds.items, "Operating cash in", "Jan")?.amount).toBe(900);
    expect(rowAt(parsedRevRefunds.items, "Operating cash in", "Feb")?.amount).toBe(1_000);

    // Mixed-case `Cash In` preserves its direction across borrowing/issuance subheadings — both
    // collateralized ones and ones that match the balance-sheet regex directly (`Current Debt
    // Securities Issued`, `Long-Term Borrowings`) — while `Cash Out` keeps `Current Portion of
    // Long-Term Debt` on outflows.
    const cashInBorrowingReceiptSheet: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Jan", "Feb"],
        ["Cash In"],
        ["Current Borrowings Secured by Receivables"],
        ["Facility A", "125", "0"],
        ["Current Debt Securities Issued"],
        ["Series A", "125", "140"],
        ["Long-Term Borrowings"],
        ["Facility B", "200", "0"],
        ["Cash Out"],
        ["Current Portion of Long-Term Debt"],
        ["Facility C", "75", "50"],
      ],
    };
    const guardedBorrowingIn = guardFinanceInput({ sheet: cashInBorrowingReceiptSheet });
    const parsedBorrowingIn = (await parse(guardedBorrowingIn.figuresText)) as { items: CashflowItem[] };
    expect(rowAt(parsedBorrowingIn.items, "Operating cash in", "Jan")?.amount).toBe(450);
    expect(rowAt(parsedBorrowingIn.items, "Operating cash in", "Feb")?.amount).toBe(140);
    expect(rowAt(parsedBorrowingIn.items, "Operating cash out", "Jan")?.amount).toBe(75);
    expect(rowAt(parsedBorrowingIn.items, "Operating cash out", "Feb")?.amount).toBe(50);

    // All-caps `EXPENSES` keeps balance-sheet-sounding subgroups (`Fixed Assets`) nested so
    // unsigned asset purchases with sales-related labels stay cash outflows rather than inflows.
    const expensesFixedAssetsSheet: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Jan", "Feb"],
        ["EXPENSES"],
        ["Fixed Assets"],
        ["Sales Office Fit-Out", "500", "0"],
      ],
    };
    const guardedExpensesFixedAssets = guardFinanceInput({ sheet: expensesFixedAssetsSheet });
    const parsedExpensesFixedAssets = (await parse(guardedExpensesFixedAssets.figuresText)) as {
      items: CashflowItem[];
    };
    expect(rowAt(parsedExpensesFixedAssets.items, "Operating cash out", "Jan")?.amount).toBe(500);
    expect(rowAt(parsedExpensesFixedAssets.items, "Operating cash in", "Jan")?.amount).toBe(0);

    // Explicit `Cost of Deposit Services`, `Cost of Receivables Servicing`, `Cost of Servicing
    // Receivables`, `Cost of Collection of Receivables`, and `Cost of Custody of Assets` after
    // `Cash In` close the inflow section so vendor servicing costs do not inherit cash-in
    // direction.
    for (const costHeading of [
      "Cost of Deposit Services",
      "Cost of Receivables Servicing",
      "Cost of Servicing Receivables",
      "Cost of Collection of Receivables",
      "Cost of Custody of Assets",
    ]) {
      const cashInServicingCostSheet: FinanceSheet = {
        name: "Cash Flow",
        rows: [
          ["Item", "Jan", "Feb"],
          ["Cash In"],
          ["Customer payment", "900", "0"],
          [costHeading],
          ["Vendor service fees", "500", "0"],
        ],
      };
      const guardedServicingCost = guardFinanceInput({ sheet: cashInServicingCostSheet });
      const parsedServicingCost = (await parse(guardedServicingCost.figuresText)) as { items: CashflowItem[] };
      expect(rowAt(parsedServicingCost.items, "Operating cash in", "Jan")?.amount).toBe(900);
      expect(rowAt(parsedServicingCost.items, "Operating cash out", "Jan")?.amount).toBe(500);
    }

    // `Sales tax collected`, `VAT payments received`, and reporting vs functional currency
    // declarations resolve cleanly in cash-flow parsing regardless of declaration order.
    const taxCollectedAndReportingCurrency = (await parse(
      "Functional currency: EUR\nReporting currency: USD\nSales tax collected (Jan): 300\nVAT payments received (Jan): 200\nGST payments collected (Jan): 150\nSales tax paid (Jan): 100\nVAT payments (Jan): 50",
    )) as { currency: string; items: CashflowItem[] };
    expect(taxCollectedAndReportingCurrency.currency).toBe("USD");
    expect(rowAt(taxCollectedAndReportingCurrency.items, "Operating cash in", "Jan")?.amount).toBe(650);
    expect(rowAt(taxCollectedAndReportingCurrency.items, "Operating cash out", "Jan")?.amount).toBe(150);

    const loneFunctionalCurrency = (await parse("Functional currency: EUR\nSales (Jan): 500\nRent (Jan): 100")) as {
      currency: string;
    };
    expect(loneFunctionalCurrency.currency).toBe("EUR");

    const pastedFunctionalSgdWithDollar = (await parse(
      "Functional currency: SGD\nSales (Jan): $500\nRent (Jan): $100",
    )) as { currency: string };
    expect(pastedFunctionalSgdWithDollar.currency).toBe("SGD");

    const pastedFunctionalEurWithDollar = (await parse(
      "Functional currency: EUR\nSales (Jan): $500\nRent (Jan): $100",
    )) as { currency: string };
    expect(pastedFunctionalEurWithDollar.currency).toBe("USD");

    const indonesianFunctionalDollar = (await parse(
      "Functional currency: $\nPenjualan (Jan): 500\nBiaya sewa (Jan): 100",
    )) as { currency: string };
    expect(indonesianFunctionalDollar.currency).toBe("USD");

    const functionalDollarReportingEur = (await parse(
      "Functional currency: $\nReporting currency: EUR\nPenjualan (Jan): 500\nBiaya sewa (Jan): 100",
    )) as { currency: string };
    expect(functionalDollarReportingEur.currency).toBe("EUR");

    const functionalSgdReportingUsdSheet: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Period", "Amount ($)"],
        ["Sales", "Jan", "500"],
        ["Functional currency: SGD"],
        ["Reporting currency: USD"],
      ],
    };
    const guardedFuncSgdRepUsd = guardFinanceInput({ sheet: functionalSgdReportingUsdSheet });
    const parsedFuncSgdRepUsd = (await parse(guardedFuncSgdRepUsd.figuresText)) as { currency: string };
    expect(parsedFuncSgdRepUsd.currency).toBe("USD");

    const signedReversalCancelsDebit = (await parse(
      "Consulting services (2026-01-05): +500\nRent (2026-01-08): -100\nRent (2026-01-09): +100",
    )) as { items: CashflowItem[] };
    expect(rowAt(signedReversalCancelsDebit.items, "Operating cash in", "2026-01")?.amount).toBe(500);
    expect(rowAt(signedReversalCancelsDebit.items, "Operating cash out", "2026-01")?.amount).toBe(0);

    // Under a combined `CASH IN AND OUT` parent, generic `Income` and `Expenses` subsections narrow
    // the direction on unsigned sheets.
    const combinedWithIncomeAndExpenses: FinanceSheet = {
      name: "Cash Flow",
      rows: [
        ["Item", "Jan", "Feb"],
        ["CASH IN AND OUT"],
        ["Income"],
        ["Shopify", "100", "120"],
        ["Expenses"],
        ["Rent", "80", "80"],
      ],
    };
    const guardedCombinedSub = guardFinanceInput({ sheet: combinedWithIncomeAndExpenses });
    const parsedCombinedSub = (await parse(guardedCombinedSub.figuresText)) as {
      items: CashflowItem[];
    };
    expect(rowAt(parsedCombinedSub.items, "Operating cash in", "Jan")?.amount).toBe(100);
    expect(rowAt(parsedCombinedSub.items, "Operating cash out", "Jan")?.amount).toBe(80);
    expect(rowAt(parsedCombinedSub.items, "Operating cash in", "Feb")?.amount).toBe(120);
    expect(rowAt(parsedCombinedSub.items, "Operating cash out", "Feb")?.amount).toBe(80);

    // Multi-sheet workbook combining a credits-only `Ledger:` tab with a separate unsigned
    // `CASH OUT` summary tab keeps ledger credits in cash in and unsigned costs in cash out, both
    // during initial parse and when refolding categories in the studio.
    const unsignedCostsTab: FinanceSheet = {
      name: "Costs",
      rows: [
        ["Item", "2024-01", "2024-02"],
        ["CASH OUT"],
        ["Rent", "500", "500"],
      ],
    };
    const guardedCosts = guardFinanceInput({ sheet: unsignedCostsTab });
    const combinedTabsText = `${guardedCredits.figuresText}\n\n${guardedCosts.figuresText}`;
    const parsedCombinedTabs = (await parse(combinedTabsText)) as {
      items: CashflowItem[];
      categories: readonly CashflowCategory[];
    };
    expect(rowAt(parsedCombinedTabs.items, "Operating cash in", "2024-01")?.amount).toBe(8_500);
    expect(rowAt(parsedCombinedTabs.items, "Operating cash out", "2024-01")?.amount).toBe(500);
    expect(rowAt(parsedCombinedTabs.items, "Operating cash in", "2024-02")?.amount).toBe(8_700);
    expect(rowAt(parsedCombinedTabs.items, "Operating cash out", "2024-02")?.amount).toBe(500);
    const refolded = foldCategories(parsedCombinedTabs.categories);
    expect(refolded.get("2024-01")?.cashIn).toBe(8_500);
    expect(refolded.get("2024-01")?.cashOut).toBe(500);
    expect(refolded.get("2024-02")?.cashIn).toBe(8_700);
    expect(refolded.get("2024-02")?.cashOut).toBe(500);

    // Continuity note about current reporting currency (`unchanged from last year`) supplies EUR
    // for bare amounts, while past-only comparative wording (`were reported in EUR last year`)
    // stays excluded so English bare amounts keep the USD default.
    const unchangedReportingCurrency = (await parse(
      "Sheet: Cash Flow\nReceipt (Jan): 1200\nNote: The reporting currency remains EUR, unchanged from last year.",
    )) as { currency: string; items: CashflowItem[] };
    expect(unchangedReportingCurrency.currency).toBe("EUR");

    const historicalComparativeNote = (await parse(
      "Sheet: Cash Flow\nReceipt (Jan): 1200\nNote: The comparative figures were reported in EUR last year.",
    )) as { currency: string; items: CashflowItem[] };
    expect(historicalComparativeNote.currency).toBe("USD");

    // Standalone USD sheet with Indonesian row labels and an `Amount ($)` header must report USD,
    // not fall back to IDR from Indonesian labels.
    const indonesianUsdDollarHeader: FinanceSheet = {
      name: "Summary",
      rows: [
        ["Item", "Period", "Amount ($)"],
        ["Kas masuk", "Jan", "1200"],
        ["Sewa", "Jan", "-300"],
      ],
    };
    const guardedUsd = guardFinanceInput({ sheet: indonesianUsdDollarHeader });
    const parsedUsd = (await parse(guardedUsd.figuresText)) as { currency: string; items: CashflowItem[] };
    expect(parsedUsd.currency).toBe("USD");
    expect(rowAt(parsedUsd.items, "Total kas masuk", "Jan")?.amount).toBe(1_200);
    expect(rowAt(parsedUsd.items, "Total kas keluar", "Jan")?.amount).toBe(300);

    // Explicit `Sheet: SGD` still beats bare `$` in pasted figures text, while bare `$` in amount
    // cells still beats a free-text `Note: Pending EUR conversion`.
    const pastedSgdWithDollar = (await parse("Sheet: SGD\nCash in (Jan): $ 1200\nRent (Jan): $ -300")) as {
      currency: string;
      items: CashflowItem[];
    };
    expect(pastedSgdWithDollar.currency).toBe("SGD");
    const pastedUsdWithEuroNote = (await parse(
      "Sheet: Summary\nCash in (Jan): $ 1200\nRent (Jan): $ -300\nNote: Pending EUR conversion",
    )) as { currency: string; items: CashflowItem[] };
    expect(pastedUsdWithEuroNote.currency).toBe("USD");
  });
});

describe("what it refuses", () => {
  it("asks for figures rather than guessing", async () => {
    await expect(parse("")).rejects.toThrowError(/figures text is required/);
    await expect(parse("nothing to read here")).rejects.toThrowError(/No cash-flow rows/);
  });
});
