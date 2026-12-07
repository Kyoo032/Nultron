import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { cashflowSectionDirection, rowContexts } from "../import-table/block-rows";
import {
  hasStrictBalanceSheetAccountModifier,
  isContraRevenueText,
  isTaxRefundText,
  stripCollateralClauses,
  stripCostOfActivityObject,
  stripDeductionClauses,
  stripFundingSourceSuffix,
  stripInclusionClauses,
  stripRevenueSourceSuffix,
} from "../section-heading";
import { classifyRatioRow } from "./classify";

const OPAQUE_ROW_LABEL = "Item Alpha";

type BalanceSheetRoot = {
  readonly heading: string;
  readonly expectedBucket:
    | "other-current-asset"
    | "other-noncurrent-asset"
    | "current-liability"
    | "other-noncurrent-liability";
};

const BALANCE_SHEET_ROOTS: readonly BalanceSheetRoot[] = [
  { heading: "CURRENT ASSETS", expectedBucket: "other-current-asset" },
  { heading: "NON-CURRENT ASSETS", expectedBucket: "other-noncurrent-asset" },
  { heading: "CURRENT LIABILITIES", expectedBucket: "current-liability" },
  { heading: "NON-CURRENT LIABILITIES", expectedBucket: "other-noncurrent-liability" },
  { heading: "ASET LANCAR", expectedBucket: "other-current-asset" },
  { heading: "LIABILITAS LANCAR", expectedBucket: "current-liability" },
];

const LIABILITY_ROOTS: readonly BalanceSheetRoot[] = BALANCE_SHEET_ROOTS.filter(
  (root) => root.expectedBucket === "current-liability" || root.expectedBucket === "other-noncurrent-liability",
);

const ASSET_ROOTS: readonly BalanceSheetRoot[] = BALANCE_SHEET_ROOTS.filter(
  (root) => root.expectedBucket === "other-current-asset" || root.expectedBucket === "other-noncurrent-asset",
);

function sectionForTable(root: string, subheading: string): string {
  const contexts = rowContexts(
    [
      [root, ""],
      [subheading, ""],
      [OPAQUE_ROW_LABEL, "100"],
    ],
    0,
  );
  return contexts[2]?.section ?? "";
}

describe("finance section heading and ratio classification compositional invariants", () => {
  it("keeps all six section-heading clause strippers total and idempotent on arbitrary strings", () => {
    const strippers = [
      stripCollateralClauses,
      stripDeductionClauses,
      stripInclusionClauses,
      stripFundingSourceSuffix,
      stripRevenueSourceSuffix,
      stripCostOfActivityObject,
    ];
    const commaRunInput = "Revenue, , , Assets";
    const commaRunOnce = stripCollateralClauses(commaRunInput);
    expect(commaRunOnce).toBe("Revenue, Assets");
    expect(stripCollateralClauses(commaRunOnce)).toBe(commaRunOnce);

    const tokenArb = fc.oneof(
      fc.constantFrom(
        "(",
        ")",
        ",",
        "-",
        ":",
        "Revenue",
        "Net",
        "After",
        "Less",
        "Secured by",
        "Including",
        "from",
        "of",
        "Cost of",
        "Bank Loans",
        "Receivables",
        "Payables",
        "Deferred",
        "Assets",
        "Provisions",
        " ",
      ),
      fc.string({ maxLength: 16 }),
    );
    const headingArb = fc.array(tokenArb, { minLength: 0, maxLength: 10 }).map((parts) => parts.join(" "));
    const commaRunArb = fc.integer({ min: 2, max: 5 }).chain((commaCount) =>
      fc
        .array(fc.constantFrom("", " ", "  ", "\t", "\n"), {
          minLength: commaCount - 1,
          maxLength: commaCount - 1,
        })
        .map((gaps) => `${gaps.map((gap) => `,${gap}`).join("")},`),
    );
    const commaRunHeadingArb = fc
      .tuple(
        fc.constantFrom("Revenue", "Bank Loans", "Assets"),
        commaRunArb,
        fc.constantFrom("Assets", "Payables", "Receivables"),
      )
      .map(([prefix, commaRun, suffix]) => `${prefix}${commaRun} ${suffix}`);

    fc.assert(
      fc.property(fc.oneof(headingArb, commaRunHeadingArb), (raw) => {
        for (const strip of strippers) {
          const once = strip(raw);
          const twice = strip(once);
          expect(twice).toBe(once);
        }
      }),
      { numRuns: 200 },
    );
  });

  it("keeps balance-sheet-modified children nested in rowContexts AND on the balance-sheet side in classifyRatioRow", () => {
    const rootArb = fc.constantFrom(...BALANCE_SHEET_ROOTS);
    const childArb = fc.constantFrom(
      "Deferred Revenue",
      "Unearned Revenue",
      "Revenue Received in Advance",
      "Pendapatan Diterima di Muka",
      "Accrued Operating Expenses",
      "Prepaid Operating Expenses",
      "Operating Expenses Payable",
      "Provision for Sales Returns",
      "Allowance for Sales Returns",
      "Net Revenue (After Fees for Receivables Management Payable)",
      "Net Revenue (After Fees for Receivable Management Deferred)",
      "Net Revenue (After Deductions for Customer Refund Payables)",
      "Net Revenue (After Fees on Rent Paid Monthly in Advance)",
      "Net Revenue (After Fees on Balance of Liabilities)",
      "Closing Warranty Provisions at Year-End",
      "Opening Balance of Provisions (2025)",
    );

    fc.assert(
      fc.property(rootArb, childArb, (root, child) => {
        const tableSection = sectionForTable(root.heading, child);
        expect(tableSection).toBe(`${root.heading} / ${child}`);

        const direct = classifyRatioRow({
          label: OPAQUE_ROW_LABEL,
          amount: 100,
          section: `${root.heading} / ${child}`,
        });
        const viaTable = classifyRatioRow({ label: OPAQUE_ROW_LABEL, amount: 100, section: tableSection });
        expect(direct.bucket).toBe(root.expectedBucket);
        expect(viaTable.bucket).toBe(root.expectedBucket);
      }),
      { numRuns: 100 },
    );

    // Capitalized cost-of-asset subheadings stay nested under asset parents and never leak to COGS/P&L.
    const assetCostArb = fc.constantFrom(
      "Cost of Fixed Assets",
      "Cost of Assets Under Construction",
      "Cost of Intangible Assets",
    );
    fc.assert(
      fc.property(fc.constantFrom(...ASSET_ROOTS), assetCostArb, (root, child) => {
        const tableSection = sectionForTable(root.heading, child);
        expect(tableSection).toBe(`${root.heading} / ${child}`);
        const bucket = classifyRatioRow({ label: OPAQUE_ROW_LABEL, amount: 100, section: tableSection }).bucket;
        expect(["other-current-asset", "other-noncurrent-asset"]).toContain(bucket);
      }),
      { numRuns: 30 },
    );
  });

  it("breaks standalone P&L, operating-activity, and net-revenue deduction headings out of balance-sheet parents consistently across rowContexts and classifyRatioRow", () => {
    const rootArb = fc.constantFrom(...BALANCE_SHEET_ROOTS);
    const pnlHeadingArb = fc.constantFrom(
      { heading: "Revenue", bucket: "revenue" as const },
      { heading: "Revenue from Asset Management Fees", bucket: "revenue" as const },
      { heading: "Revenue from Servicing Receivables", bucket: "revenue" as const },
      { heading: "Revenue from Service Provision", bucket: "revenue" as const },
      { heading: "Revenue from Advances to Customers", bucket: "revenue" as const },
      { heading: "Net Revenue (After Fees for Accounts Receivable Management)", bucket: "revenue" as const },
      { heading: "Net Revenue (After Fees for Accounts Payable Processing)", bucket: "revenue" as const },
      { heading: "Net Revenue (After Fees for Collection of Receivables)", bucket: "revenue" as const },
      { heading: "Net Revenue (After Fees for Acquiring Receivables)", bucket: "revenue" as const },
      { heading: "Operating Expenses", bucket: "opex" as const },
      { heading: "Operating Expenses (Warranty Provisions (US))", bucket: "opex" as const },
      { heading: "Operating Expenses (Provision Movement)", bucket: "opex" as const },
    );

    fc.assert(
      fc.property(rootArb, pnlHeadingArb, (root, pnl) => {
        const tableSection = sectionForTable(root.heading, pnl.heading);
        expect(tableSection).toBe(pnl.heading);

        const direct = classifyRatioRow({
          label: OPAQUE_ROW_LABEL,
          amount: 100,
          section: `${root.heading} / ${pnl.heading}`,
        });
        const viaTable = classifyRatioRow({ label: OPAQUE_ROW_LABEL, amount: 100, section: tableSection });
        expect(direct.bucket).toBe(pnl.bucket);
        expect(viaTable.bucket).toBe(pnl.bucket);
      }),
      { numRuns: 100 },
    );

    // Cost-of-sales headings also break out of balance-sheet parents in rowContexts so rows do not inherit asset/liability buckets.
    const cogsHeadingArb = fc.constantFrom("Cost of Goods Sold", "Cost of Sales", "Cost of Services");
    fc.assert(
      fc.property(rootArb, cogsHeadingArb, (root, heading) => {
        const tableSection = sectionForTable(root.heading, heading);
        expect(tableSection).toBe(heading);
        expect(classifyRatioRow({ label: OPAQUE_ROW_LABEL, amount: 100, section: tableSection }).bucket).not.toBe(
          root.expectedBucket,
        );
      }),
      { numRuns: 30 },
    );
  });

  it("isolates tax refunds from contra-revenue and keeps tax refunds nested under asset parents", () => {
    const assetRootArb = fc.constantFrom(...ASSET_ROOTS);
    const taxRefundArb = fc.constantFrom(
      "VAT Refunds on Revenue",
      "Tax Refunds on Sales",
      "Refunds of Revenue Tax Paid at Source",
      "Restitusi PPN atas Penjualan",
    );
    const contraRevenueArb = fc.constantFrom(
      "Sales Returns and Allowances",
      "Sales Returns, Discounts, and Allowances",
      "Revenue Refunds",
      "Retur Penjualan",
    );

    fc.assert(
      fc.property(assetRootArb, taxRefundArb, (root, heading) => {
        expect(isTaxRefundText(heading)).toBe(true);
        expect(isContraRevenueText(heading)).toBe(false);
        expect(sectionForTable(root.heading, heading)).toBe(`${root.heading} / ${heading}`);
        expect(
          classifyRatioRow({ label: OPAQUE_ROW_LABEL, amount: 100, section: `${root.heading} / ${heading}` }).bucket,
        ).toBe(root.expectedBucket);
      }),
      { numRuns: 40 },
    );

    fc.assert(
      fc.property(fc.constantFrom(...BALANCE_SHEET_ROOTS), contraRevenueArb, (root, heading) => {
        expect(isContraRevenueText(heading)).toBe(true);
        expect(isTaxRefundText(heading)).toBe(false);
        expect(sectionForTable(root.heading, heading)).toBe(heading);
        expect(
          classifyRatioRow({ label: OPAQUE_ROW_LABEL, amount: 100, section: `${root.heading} / ${heading}` }).bucket,
        ).not.toBe("revenue");
      }),
      { numRuns: 40 },
    );
  });

  it("preserves debt maturity buckets under collateral, deduction, and institutional funding-source perturbations", () => {
    const debtStemArb = fc.constantFrom(
      { stem: "Short-Term Debt", bucket: "short-term-debt" as const },
      { stem: "Short-Term Borrowings", bucket: "short-term-debt" as const },
      { stem: "Current Portion of Long-Term Debt", bucket: "current-portion-ltd" as const },
      { stem: "Long-Term Debt", bucket: "long-term-debt" as const },
      { stem: "Non-Current Borrowings", bucket: "long-term-debt" as const },
    );
    const modifierArb = fc.constantFrom(
      "",
      " (Secured by Property and Equipment)",
      " (Secured by Receivables)",
      " (Net of Unamortized Debt Issuance Costs)",
      " (Less: Current Portion)",
      " from Investment Bank",
      " from Asset Management Bank",
    );

    fc.assert(
      fc.property(debtStemArb, modifierArb, (debt, modifier) => {
        // "Less: Current Portion" only applies to long-term debt.
        fc.pre(!(debt.bucket !== "long-term-debt" && modifier.includes("Current Portion")));
        const heading = `${debt.stem}${modifier}`;
        const classified = classifyRatioRow({ label: OPAQUE_ROW_LABEL, amount: 100, section: heading });
        expect(classified.bucket).toBe(debt.bucket);
      }),
      { numRuns: 80 },
    );
  });

  it("never classifies lender-side loans or held-to-maturity investments as debt, and keeps asset inclusions in asset buckets", () => {
    const assetRootArb = fc.constantFrom(...ASSET_ROOTS);
    const lenderOrInvestmentArb = fc.constantFrom(
      "Loans Extended to Customers",
      "Loans Granted by the Group",
      "Pinjaman Bank Kepada Nasabah",
      "Debt Securities Held to Maturity",
      "Debt Securities Issued by Third Parties",
      "Other Assets (Including Loans to Affiliates)",
      "Receivables (Including Loans Receivable)",
    );

    fc.assert(
      fc.property(assetRootArb, lenderOrInvestmentArb, (root, heading) => {
        const direct = classifyRatioRow({
          label: OPAQUE_ROW_LABEL,
          amount: 100,
          section: `${root.heading} / ${heading}`,
        });
        expect(direct.bucket).not.toBe("short-term-debt");
        expect(direct.bucket).not.toBe("long-term-debt");
        expect(direct.bucket).not.toBe("current-portion-ltd");
      }),
      { numRuns: 60 },
    );
  });

  it("closes pure liability roots on standalone equity peers while keeping combined Liabilities and Equity wrappers intact", () => {
    const liabilityRootArb = fc.constantFrom(...LIABILITY_ROOTS);
    const combinedWrapperArb = fc.constantFrom(
      "LIABILITIES AND EQUITY",
      "LIABILITIES & SHAREHOLDERS' EQUITY",
      "LIABILITAS DAN EKUITAS",
    );
    const equityPeerArb = fc.constantFrom("Equity", "Equity Capital", "Shareholders' Equity", "Ekuitas");

    fc.assert(
      fc.property(liabilityRootArb, equityPeerArb, (root, equityPeer) => {
        const tableSection = sectionForTable(root.heading, equityPeer);
        expect(tableSection).toBe(equityPeer);
        expect(classifyRatioRow({ label: OPAQUE_ROW_LABEL, amount: 100, section: tableSection }).bucket).toBe("equity");
      }),
      { numRuns: 40 },
    );

    fc.assert(
      fc.property(combinedWrapperArb, equityPeerArb, (wrapper, equityPeer) => {
        const tableSection = sectionForTable(wrapper, equityPeer);
        expect(tableSection).toBe(`${wrapper} / ${equityPeer}`);
        expect(classifyRatioRow({ label: OPAQUE_ROW_LABEL, amount: 100, section: tableSection }).bucket).toBe("equity");
      }),
      { numRuns: 40 },
    );
  });

  it("closes cash-flow direction on broad balance-sheet divisions while retaining debt subheadings under Cash In/Out", () => {
    const cfRootArb = fc.constantFrom(
      { heading: "Cash In", dir: "inflow" as const },
      { heading: "Cash Out", dir: "outflow" as const },
    );
    const broadDivisionArb = fc.constantFrom("Current Assets", "Non-Current Assets", "Equity", "Current Liabilities");
    const debtSubheadingArb = fc.constantFrom(
      "Long-Term Borrowings",
      "Current Portion of Long-Term Debt",
      "Current Debt Securities Issued",
    );

    fc.assert(
      fc.property(cfRootArb, broadDivisionArb, (cf, division) => {
        const section = sectionForTable(cf.heading, division);
        expect(section).toBe(division);
        expect(cashflowSectionDirection(section)).toBeNull();
      }),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(cfRootArb, debtSubheadingArb, (cf, debt) => {
        const section = sectionForTable(cf.heading, debt);
        expect(section).toBe(`${cf.heading} / ${debt}`);
        expect(cashflowSectionDirection(section)).toBe(cf.dir);
      }),
      { numRuns: 30 },
    );
  });

  it("recognizes strict balance-sheet modifiers on closing/opening provision balances without triggering on P&L movement or revenue-source phrases", () => {
    const balanceArb = fc.constantFrom(
      "Closing Warranty Provisions at Year-End",
      "Opening Balance of Provisions (2025)",
      "Warranty Provisions (Closing Balance)",
      "Provision for Sales Returns",
    );
    const movementOrRevenueArb = fc.constantFrom(
      "Operating Expenses (Warranty Provisions (US))",
      "Operating Expenses (Provision Movement)",
      "Revenue from Service Provision",
    );

    fc.assert(
      fc.property(balanceArb, (text) => {
        expect(hasStrictBalanceSheetAccountModifier(stripRevenueSourceSuffix(text))).toBe(true);
      }),
      { numRuns: 20 },
    );
    fc.assert(
      fc.property(movementOrRevenueArb, (text) => {
        expect(hasStrictBalanceSheetAccountModifier(stripRevenueSourceSuffix(text))).toBe(false);
      }),
      { numRuns: 20 },
    );
  });
});
