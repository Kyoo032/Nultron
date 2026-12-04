import { describe, expect, it } from "vitest";
import { bucketAmount, bucketAggregates, bucketsFeeding } from "./buckets";
import {
  classifyRatioRow,
  classifyRatioRows,
  normalizeRatioLabel,
  readImportedLabel,
  unplacedRatioRows,
} from "./classify";
import { manufakturRows, manufakturSubtotals } from "./__fixtures__/manufaktur";

/** Every label in the case, and the bucket a reader would put it in. Hand-checked, not generated. */
const EXPECTED: ReadonlyArray<readonly [string, string]> = [
  ["Kas dan Setara Kas", "cash"],
  ["Piutang Usaha", "receivables"],
  ["Persediaan", "inventory"],
  ["Biaya Dibayar di Muka", "other-current-asset"],
  ["Tanah dan Bangunan", "fixed-asset"],
  ["Mesin dan Peralatan", "fixed-asset"],
  ["Akumulasi Penyusutan", "contra-asset"],
  ["Aset Tak Berwujud", "other-noncurrent-asset"],
  ["Utang Usaha", "current-liability"],
  ["Utang Bank Jangka Pendek", "short-term-debt"],
  ["Beban yang Masih Harus Dibayar", "current-liability"],
  ["Utang Pajak", "current-liability"],
  ["Bagian Lancar Utang Jangka Panjang", "current-portion-ltd"],
  ["Utang Bank Jangka Panjang", "long-term-debt"],
  ["Liabilitas Imbalan Kerja", "other-noncurrent-liability"],
  ["Modal Saham", "equity"],
  ["Tambahan Modal Disetor", "equity"],
  ["Saldo Laba", "equity"],
  ["Penjualan Bersih", "revenue"],
  ["Harga Pokok Penjualan", "cogs"],
  ["Beban Penjualan", "opex"],
  ["Beban Umum dan Administrasi", "opex"],
  ["Beban Bunga", "interest"],
  ["Pendapatan (Beban) Lain-lain Neto", "other-income"],
  ["Beban Pajak Penghasilan (22%)", "tax"],
  ["Beban Penyusutan dan Amortisasi", "depreciation"],
  ["Pembayaran Pokok Pinjaman", "principal-repayment"],
];

describe("classifyRatioRow", () => {
  it.each(EXPECTED)("places %s in %s from the label alone", (label, bucket) => {
    const answer = classifyRatioRow({ label, amount: 1 });
    expect(answer.bucket).toBe(bucket);
    expect(answer.source).toBe("label");
    expect(answer.confidence).toBeGreaterThanOrEqual(0.8);
  });

  it("reads English labels from the same dictionary", () => {
    expect(classifyRatioRow({ label: "Accumulated depreciation", amount: -1 }).bucket).toBe("contra-asset");
    expect(classifyRatioRow({ label: "Cost of goods sold", amount: -1 }).bucket).toBe("cogs");
    expect(classifyRatioRow({ label: "Current portion of long-term debt", amount: 1 }).bucket).toBe(
      "current-portion-ltd",
    );
    expect(classifyRatioRow({ label: "Trade payables", amount: 1 }).bucket).toBe("current-liability");
    expect(classifyRatioRow({ label: "Interest expense", amount: -1 }).bucket).toBe("interest");
  });

  it("never lets a bank loan be read as cash", () => {
    expect(classifyRatioRow({ label: "Utang Bank Jangka Pendek", amount: 1 }).bucket).toBe("short-term-debt");
    expect(classifyRatioRow({ label: "Kas di Bank", amount: 1 }).bucket).toBe("cash");
  });

  it("excludes a row the importer tagged as a subtotal", () => {
    const answer = classifyRatioRow({ label: "JUMLAH ASET", amount: 24_647_000_000, derived: true });
    expect(answer).toMatchObject({ bucket: "excluded", source: "derived" });
  });

  it("falls back to the section heading, then to the category, then gives up", () => {
    expect(classifyRatioRow({ label: "Pos Khusus A", section: "ASET / Aset Lancar", amount: 1 })).toMatchObject({
      bucket: "other-current-asset",
      source: "section",
    });
    expect(classifyRatioRow({ label: "Pos Khusus B", category: "equity", amount: 1 })).toMatchObject({
      bucket: "equity",
      source: "category",
    });
    expect(classifyRatioRow({ label: "Pos Khusus C", amount: 1 })).toMatchObject({
      bucket: "excluded",
      source: "unknown",
    });
  });
});

describe("classifyRatioRows", () => {
  it("classifies both years of the case without a single leftover", () => {
    const rows = classifyRatioRows(manufakturRows());
    expect(rows).toHaveLength(54);
    expect(unplacedRatioRows(rows)).toHaveLength(0);
    expect(rows.every((row) => row.source === "label")).toBe(true);
  });

  it("takes the reader's bucket over its own, for every period of that label", () => {
    const rows = classifyRatioRows(manufakturRows(), [
      { label: "Aset Tak Berwujud", period: "", bucket: "excluded", source: "override" },
    ]);
    const chosen = rows.filter((row) => row.label === "Aset Tak Berwujud");
    expect(chosen).toHaveLength(2);
    expect(chosen.every((row) => row.bucket === "excluded" && row.source === "override")).toBe(true);
  });

  it("keeps a model's answer apart from a reader's, at a lower confidence", () => {
    const rows = classifyRatioRows([{ label: "Pos Khusus", amount: 1, period: "2024" }], [
      { label: "Pos Khusus", period: "2024", bucket: "inventory", source: "model", confidence: 0.5 },
    ]);
    expect(rows[0]).toMatchObject({ bucket: "inventory", source: "model", confidence: 0.5 });
  });

  it("leaves every tagged subtotal out of every bucket", () => {
    const rows = classifyRatioRows(manufakturSubtotals());
    expect(rows.every((row) => row.bucket === "excluded")).toBe(true);
  });
});

describe("label reading", () => {
  it("splits the importer's tags off the label", () => {
    expect(readImportedLabel("[subtotal] [ASET / Aset Lancar] Jumlah Aset Lancar")).toEqual({
      label: "Jumlah Aset Lancar",
      section: "ASET / Aset Lancar",
      derived: true,
    });
    expect(readImportedLabel("Penjualan Bersih")).toEqual({ label: "Penjualan Bersih", section: "", derived: false });
  });

  it("flattens punctuation so the dictionary never has to spell it", () => {
    expect(normalizeRatioLabel("Beban Pajak Penghasilan (22%)")).toBe("beban pajak penghasilan 22");
  });
});

describe("bucket membership", () => {
  it("counts the current portion of a term loan twice, in two different piles", () => {
    expect(bucketAggregates("current-portion-ltd")).toEqual(["currentLiabilities", "interestBearingDebt"]);
    expect(bucketsFeeding("interestBearingDebt")).toEqual(["short-term-debt", "current-portion-ltd", "long-term-debt"]);
  });

  it("reads a cost as a size and a contra-asset as a deduction, however the sheet wrote it", () => {
    expect(bucketAmount("cogs", -23_960_000_000)).toBe(23_960_000_000);
    expect(bucketAmount("cogs", 23_960_000_000)).toBe(23_960_000_000);
    expect(bucketAmount("contra-asset", -4_025_000_000)).toBe(-4_025_000_000);
    expect(bucketAmount("contra-asset", 4_025_000_000)).toBe(-4_025_000_000);
    expect(bucketAmount("other-income", -48_000_000)).toBe(-48_000_000);
  });
});

describe("section classification edge cases", () => {
  it("separates debt financing with asset collateral from asset and holdings sections", () => {
    expect(
      classifyRatioRow({
        label: "Facility Y2",
        amount: 130,
        section: "LONG-TERM DEBT (FIXED ASSET FINANCING) / Current Portion of Long-Term Debt",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility Y3",
        amount: 120,
        section: "LONG-TERM DEBT (FIXED ASSET FINANCING) / Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Staff Loan Counterparty",
        amount: 95,
        section: "CURRENT FINANCIAL ASSETS / Current Portion of Employee Loans",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Staff Loan Counterparty",
        amount: 95,
        section: "CURRENT LOAN ASSETS / Current Portion of Employee Loans",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Staff Loan Counterparty",
        amount: 95,
        section: "ASSETS (CURRENT) / Current Portion of Employee Loans",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Series A Holding",
        amount: 105,
        section: "CURRENT MATURITIES OF ASSET-BACKED BOND HOLDINGS",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Series B Issuance",
        amount: 115,
        section: "CURRENT MATURITIES OF ASSET-BACKED BONDS",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Treasury Note Holding",
        amount: 80,
        section: "CURRENT DEBT SECURITIES",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Series Issued",
        amount: 115,
        section: "CURRENT MATURITIES OF DEBT SECURITIES ISSUED",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "ABS Issued",
        amount: 115,
        section: "CURRENT MATURITIES OF ASSET-BACKED SECURITIES ISSUED",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Sovereign Holding",
        amount: 115,
        section: "CURRENT MATURITIES OF DEBT SECURITIES ISSUED BY GOVERNMENT",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Commercial Paper Issued",
        amount: 110,
        section: "CURRENT DEBT SECURITIES ISSUED",
      }).bucket,
    ).toBe("short-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Rec",
        amount: 125,
        section: "CURRENT BORROWINGS (SECURED BY RECEIVABLES)",
      }).bucket,
    ).toBe("short-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Rec Trailing",
        amount: 125,
        section: "CURRENT BORROWINGS SECURED BY ACCOUNTS RECEIVABLE",
      }).bucket,
    ).toBe("short-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Cross Maturity",
        amount: 125,
        section: "CURRENT BORROWINGS SECURED BY LONG-TERM DEBT SECURITIES",
      }).bucket,
    ).toBe("short-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Secured Against",
        amount: 125,
        section: "CURRENT LIABILITIES / Current Borrowings (Secured Against Trade Receivables)",
      }).bucket,
    ).toBe("short-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Secured Colon",
        amount: 125,
        section: "CURRENT LIABILITIES / Current Borrowings (Secured: Trade Receivables)",
      }).bucket,
    ).toBe("short-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Comma Collateral",
        amount: 125,
        section: "Current Borrowings (Secured by Inventory, Trade Receivables, and Equipment)",
      }).bucket,
    ).toBe("short-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Dash CP",
        amount: 125,
        section: "Long-Term Borrowings Secured by Receivables — Current Portion of Long-Term Debt",
      }),
    ).toMatchObject({ bucket: "current-portion-ltd", source: "section" });
    expect(
      classifyRatioRow({
        label: "Facility Paren Before Collateral",
        amount: 125,
        section: "Long-Term Borrowings (Current Portion, Secured by Receivables)",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility Paren After Collateral",
        amount: 125,
        section: "Long-Term Borrowings (Secured by Receivables, Current Portion)",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility Trailing Paren Current",
        amount: 125,
        section: "Long-Term Borrowings Secured by Receivables (Current Portion)",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility Paren NonCurrent",
        amount: 125,
        section: "Long-Term Borrowings (Non-Current Portion, Secured by Receivables)",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Net of Current",
        amount: 125,
        section: "NON-CURRENT LIABILITIES / Long-Term Debt, Net of Current Portion",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Less Current",
        amount: 125,
        section: "Long-Term Debt, Less Current Maturities",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Excl Current",
        amount: 125,
        section: "Long-Term Debt (Excluding Current Portion)",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Ancestor Net of Current",
        amount: 125,
        section: "LONG-TERM DEBT / Net of Current Portion",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Net of Discount Current",
        amount: 125,
        section: "Long-Term Debt, Net of Discount – Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility Semi Collateral",
        amount: 125,
        section: "CURRENT LIABILITIES / Current Borrowings (Secured by Stock; Receivables)",
      }).bucket,
    ).toBe("short-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Semi Maturity",
        amount: 125,
        section: "Long-Term Borrowings (Secured by Receivables; Current Portion)",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility Semi Net of Current",
        amount: 125,
        section: "Long-Term Debt Secured by Stock; Net of Current Portion",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility NC1",
        amount: 125,
        section: "Non-Current Maturities of Long-Term Debt",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility NC2",
        amount: 125,
        section: "LONG-TERM DEBT / Non-Current Maturities",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility CN1",
        amount: 125,
        section: "LONG-TERM DEBT / Current Portion, Less Current Portion of Leases",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility CN2",
        amount: 125,
        section: "Current Portion of Long-Term Debt, Less Current Portion of Leases",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Series HTM Standalone",
        amount: 125,
        section: "Current Portion of Debt Secured by Land; Held to Maturity",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Series HTM Asset",
        amount: 125,
        section: "CURRENT ASSETS / Current Portion of Debt Secured by Land; Held to Maturity",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Series HTM Paren Outside",
        amount: 125,
        section: "CURRENT ASSETS / Current Portion of Debt (Secured by Land); Held to Maturity",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Facility HTM Collateral",
        amount: 125,
        section: "Long-Term Debt (Secured by Securities, Held to Maturity)",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Coord Deductions",
        amount: 125,
        section: "Long-Term Debt, Less Current Portion and Current Maturities",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility List Deductions",
        amount: 125,
        section: "Long-Term Debt, Less Current Portion, Current Maturities, and Unamortized Fees",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Discount Comma Current",
        amount: 125,
        section: "Long-Term Debt, Net of Discount, Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Series Net Discount HTM",
        amount: 125,
        section: "CURRENT ASSETS / Long-Term Debt, Net of Discount, Held to Maturity",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Facility Net Discount Current Secured",
        amount: 125,
        section: "NON-CURRENT LIABILITIES / Long-Term Debt, Net of Discount, Current Portion, Secured by Land",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility Less Discount List",
        amount: 125,
        section: "Long-Term Debt, Less Discount, Current Portion, and Unamortized Fees",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Hyphen NetOf",
        amount: 125,
        section: "Long-Term Debt (Net-of Current Portion)",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Hyphen AfterDeduct",
        amount: 125,
        section: "Long-Term Debt (After-Deducting Current Portion)",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Colon Less",
        amount: 125,
        section: "Long-Term Debt, Less: Current Portion",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Ampersand Less",
        amount: 125,
        section: "Long-Term Debt, Less Discount, Current Portion, & Fees",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Colon List Less",
        amount: 125,
        section: "Long-Term Debt, Less: Discount, Current Portion, Fees",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility Colon Two-Item Less",
        amount: 125,
        section: "Long-Term Debt, Less: Discount, Current Portion",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Staff HFS Loan",
        amount: 125,
        section: "Assets Held for Sale / Current Portion of Employee Loans",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Staff Disposal Loan",
        amount: 125,
        section: "Disposal Groups Held for Sale / Current Portion of Employee Loans",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Fasilitas Mandiri",
        amount: 125,
        section: "Bagian Lancar Pinjaman Bank yang Diberikan oleh Bank Mandiri",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Fasilitas Nasabah Diberikan",
        amount: 125,
        section: "Aset Lancar / Bagian Lancar Pinjaman Bank yang Diberikan kepada Nasabah",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Facility Granted By Citi",
        amount: 125,
        section: "Current Portion of Bank Loans Granted by Citi",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility Granted By Group",
        amount: 125,
        section: "Current Assets / Current Portion of Bank Loans Granted by the Group",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Facility Parent Lender",
        amount: 125,
        section: "Current Liabilities / Current Portion of Loans Granted by the Parent Company",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Fasilitas Entitas Induk",
        amount: 125,
        section: "Liabilitas Lancar / Bagian Lancar Pinjaman yang Diberikan oleh Entitas Induk",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility Extended Under Agreement",
        amount: 125,
        section: "Current Liabilities / Current Portion of Loans Extended under Credit Agreement",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility Extended To Staff",
        amount: 125,
        section: "Current Assets / Current Portion of Loans Extended to Employees",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Fasilitas Bare Diberikan",
        amount: 125,
        section: "Aset Lancar / Bagian Lancar Pinjaman Jangka Panjang yang Diberikan",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Fasilitas Paren Kepada",
        amount: 125,
        section: "Aset Lancar / Bagian Lancar Pinjaman Bank yang Diberikan (kepada Nasabah)",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Facility NonCurrent Cross",
        amount: 210,
        section: "NON-CURRENT BORROWINGS SECURED BY CURRENT DEBT SECURITIES",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility AssetCollateral Maturity",
        amount: 75,
        section: "LONG-TERM BORROWINGS SECURED BY CURRENT ASSETS / Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Restricted Deposit",
        amount: 100,
        section: "CURRENT FINANCIAL ASSETS (PLEDGED AS COLLATERAL FOR BORROWINGS)",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Restricted Deposit Plain",
        amount: 100,
        section: "CURRENT FINANCIAL ASSETS PLEDGED AS COLLATERAL FOR BORROWINGS",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Staff Loan Pledged",
        amount: 85,
        section: "CURRENT ASSETS PLEDGED AS COLLATERAL FOR LONG-TERM DEBT / Current Portion of Employee Loans",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Term Facility Collateralized",
        amount: 250,
        section: "LONG-TERM DEBT (COLLATERALIZED BY INVESTMENT PORTFOLIO)",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Counterparty M",
        amount: 90,
        section: "CURRENT PORTION OF LOAN RECEIVABLES (SECURED BY REAL ESTATE)",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Facility Rec Maturity",
        amount: 60,
        section: "LONG-TERM BORROWINGS (SECURED BY RECEIVABLES) / Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Note Issuance Maturity",
        amount: 65,
        section: "LONG-TERM DEBT SECURITIES ISSUED / Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Series C Holding",
        amount: 90,
        section: "BOND HOLDINGS / Current Portion",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Staff Counterparty",
        amount: 70,
        section: "LOANS TO EMPLOYEES / Current Portion",
      }).bucket,
    ).toBe("excluded");
  });

  it("handles equity/opex asset subsections, parenthesized deductions, asset inclusions, and institutional lender names", () => {
    // Asset and liability subsections must not leak into equity or P&L buckets while explicit
    // maturity overrides and standalone side changes keep working.
    expect(
      classifyRatioRow({ label: "Fund A", amount: 125, section: "Current Assets / Equity Investments" }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({ label: "Instrument A", amount: 125, section: "Current Assets / Equity Instruments" }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({ label: "Associate A", amount: 250, section: "Non-Current Assets / Equity Method Investments" })
        .bucket,
    ).toBe("other-noncurrent-asset");
    expect(
      classifyRatioRow({ label: "Policy A", amount: 75, section: "Current Assets / Prepaid Operating Expenses" })
        .bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({ label: "Project A", amount: 80, section: "Current Assets / Unbilled Revenue" }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({ label: "Customer A", amount: 90, section: "Current Liabilities / Deferred Revenue" }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({ label: "Vendor A", amount: 40, section: "Current Liabilities / Accrued Operating Expenses" })
        .bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({ label: "Asset Override", amount: 50, section: "NON-CURRENT ASSETS / Current Assets" }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({ label: "NonCurrent Override", amount: 50, section: "CURRENT ASSETS / Non-Current Assets" })
        .bucket,
    ).toBe("other-noncurrent-asset");
    expect(
      classifyRatioRow({
        label: "Component A",
        amount: 200,
        section: "Liabilities and Shareholders' Equity / Capital and Reserves",
      }).bucket,
    ).toBe("equity");
    expect(
      classifyRatioRow({
        label: "Komponen A",
        amount: 200,
        section: "Liabilitas dan Ekuitas / Modal dan Cadangan",
      }).bucket,
    ).toBe("equity");
    expect(
      classifyRatioRow({
        label: "Vendor Unknown",
        amount: 100,
        section: "Liabilities and Shareholders' Equity / Other Liabilities",
      }).bucket,
    ).toBe("excluded");

    // Directly parenthesized deduction operands are stripped while separate positive qualifiers stay.
    expect(
      classifyRatioRow({ label: "Facility A", amount: 125, section: "LONG-TERM DEBT, LESS: (CURRENT PORTION)" }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({ label: "Facility B", amount: 125, section: "LONG-TERM DEBT, LESS (CURRENT PORTION)" }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility C",
        amount: 125,
        section: "LONG-TERM DEBT, LESS: DISCOUNT, (CURRENT PORTION)",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility D",
        amount: 125,
        section: "LONG-TERM DEBT, LESS DISCOUNT AND (CURRENT PORTION)",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility E",
        amount: 125,
        section: "LONG-TERM DEBT, LESS (DISCOUNT, CURRENT PORTION)",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Fasilitas F",
        amount: 125,
        section: "UTANG JANGKA PANJANG, DIKURANGI: (BAGIAN LANCAR)",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility PosParen",
        amount: 125,
        section: "LONG-TERM DEBT, NET OF DISCOUNT (CURRENT PORTION)",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility PosCommaParen",
        amount: 125,
        section: "LONG-TERM DEBT, NET OF DISCOUNT, (CURRENT PORTION)",
      }).bucket,
    ).toBe("current-portion-ltd");

    // Asset inclusion phrases do not trigger the debt veto, while debt/financing headings mentioning
    // assets still fail the asset rules.
    expect(
      classifyRatioRow({
        label: "Component A",
        amount: 150,
        section: "CURRENT ASSETS (INCLUDING EMPLOYEE LOANS)",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Component B",
        amount: 150,
        section: "Current Assets, Including Employee Loans",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Komponen C",
        amount: 150,
        section: "ASET LANCAR (TERMASUK PINJAMAN KARYAWAN)",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Component D",
        amount: 150,
        section: "CURRENT ASSETS (INCLUDING EMPLOYEE LOANS) / Current Portion of Employee Loans",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Facility Fin",
        amount: 200,
        section: "CURRENT ASSET FINANCING",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Facility FixLoan",
        amount: 200,
        section: "FIXED ASSET LOAN",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Component Dual",
        amount: 200,
        section: "CURRENT ASSETS AND LIABILITIES",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Series HTM",
        amount: 200,
        section: "CURRENT MATURITIES OF LONG-TERM BONDS (INCLUDING HELD-TO-MATURITY BONDS)",
      }).bucket,
    ).toBe("excluded");

    // Institutional lender names in funding-source suffixes do not trigger investment/asset vetoes,
    // while real investment holdings and lender-side loans remain vetoed.
    expect(
      classifyRatioRow({
        label: "Facility EIB",
        amount: 400,
        section: "LONG-TERM BORROWINGS FROM THE EUROPEAN INVESTMENT BANK",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility EIB Cur",
        amount: 100,
        section: "LONG-TERM BORROWINGS FROM THE EUROPEAN INVESTMENT BANK / Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility EIB InlineCur",
        amount: 100,
        section: "LONG-TERM BORROWINGS FROM THE EUROPEAN INVESTMENT BANK, CURRENT PORTION",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility GSAM",
        amount: 150,
        section: "SHORT-TERM BORROWINGS FROM GOLDMAN SACHS ASSET MANAGEMENT",
      }).bucket,
    ).toBe("short-term-debt");
    expect(
      classifyRatioRow({
        label: "Facility GrantedEIB",
        amount: 120,
        section: "CURRENT PORTION OF BANK LOANS GRANTED BY THE EUROPEAN INVESTMENT BANK",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Series IssuedToEIB",
        amount: 130,
        section: "CURRENT PORTION OF DEBT SECURITIES ISSUED TO THE EUROPEAN INVESTMENT BANK",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Tranche GlobalA",
        amount: 140,
        section: "CURRENT PORTION OF NOTES PAYABLE TO GLOBAL ASSET HOLDINGS",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Fasilitas BIE",
        amount: 200,
        section: "PINJAMAN JANGKA PANJANG DARI BANK INVESTASI EROPA",
      }).bucket,
    ).toBe("long-term-debt");
    expect(
      classifyRatioRow({
        label: "Fasilitas BIE Lancar",
        amount: 80,
        section: "BAGIAN LANCAR PINJAMAN BANK YANG DIBERIKAN OLEH BANK INVESTASI EROPA",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Series IssuedByEIB",
        amount: 90,
        section: "CURRENT PORTION OF DEBT SECURITIES ISSUED BY THE EUROPEAN INVESTMENT BANK",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Series HoldingsEIB",
        amount: 90,
        section: "CURRENT PORTION OF BOND HOLDINGS FROM THE EUROPEAN INVESTMENT BANK",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Counterparty RecEIB",
        amount: 90,
        section: "CURRENT PORTION OF LOAN RECEIVABLES FROM THE EUROPEAN INVESTMENT BANK",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Counterparty DueFromEIB",
        amount: 90,
        section: "CURRENT PORTION OF LOANS DUE FROM THE EUROPEAN INVESTMENT BANK",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Counterparty ToEIB",
        amount: 90,
        section: "CURRENT PORTION OF LOANS EXTENDED TO THE EUROPEAN INVESTMENT BANK",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Counterparty Group",
        amount: 90,
        section: "CURRENT PORTION OF BANK LOANS GRANTED BY THE GROUP",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Series DebtInvEIB",
        amount: 90,
        section: "LONG-TERM DEBT INVESTMENTS FROM THE EUROPEAN INVESTMENT BANK",
      }).bucket,
    ).toBe("excluded");

    // Colon-delimited maturity qualifiers after funding-source suffixes stay current-portion-ltd.
    expect(
      classifyRatioRow({
        label: "Facility ColonBank",
        amount: 100,
        section: "Long-Term Borrowings from Banks: Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility ColonEIB",
        amount: 100,
        section: "Long-Term Borrowings from the European Investment Bank: Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Tranche ColonG",
        amount: 100,
        section: "Long-Term Debt Payable to Global Asset Holdings: Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");

    // Qualified statement headings override all-caps balance-sheet parents while asset/liability
    // subsections remain on their parent side.
    expect(
      classifyRatioRow({
        label: "Component ParentEq",
        amount: 200,
        section: "NON-CURRENT LIABILITIES / Equity Attributable to Owners of the Parent",
      }).bucket,
    ).toBe("equity");
    expect(
      classifyRatioRow({
        label: "Komponen IndukEq",
        amount: 200,
        section: "LIABILITAS TIDAK LANCAR / Ekuitas yang Dapat Diatribusikan kepada Pemilik Entitas Induk",
      }).bucket,
    ).toBe("equity");
    expect(
      classifyRatioRow({
        label: "Item SGNA",
        amount: 150,
        section: "NON-CURRENT LIABILITIES / Operating Expenses (Selling and Administrative)",
      }).bucket,
    ).toBe("opex");
    expect(
      classifyRatioRow({
        label: "Item OpexPre",
        amount: 75,
        section: "CURRENT ASSETS / Operating Expenses (Prepaid)",
      }).bucket,
    ).toBe("other-current-asset");

    // Explicit net-revenue qualifiers keep revenue classification while contra-revenue and
    // deferred-revenue accounts remain vetoed.
    expect(
      classifyRatioRow({
        label: "Product A",
        amount: 100,
        section: "Net Revenue (After Returns and Allowances)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Product B",
        amount: 100,
        section: "Net Revenue (After Discounts and Sales Returns)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Produk C",
        amount: 100,
        section: "Penjualan Bersih (Setelah Retur Penjualan)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Contra A",
        amount: 100,
        section: "Revenue Returns",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Contra B",
        amount: 100,
        section: "Sales Returns and Allowances",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Item DefRev",
        amount: 100,
        section: "Deferred Revenue (After Returns)",
      }).bucket,
    ).toBe("excluded");

    // Unpunctuated maturity and investment qualifiers after funding-source suffixes stay intact.
    expect(
      classifyRatioRow({
        label: "Facility UnpunctBank",
        amount: 100,
        section: "Long-Term Borrowings from Banks Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Facility UnpunctEIB",
        amount: 100,
        section: "Long-Term Borrowings from the European Investment Bank Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Tranche UnpunctPay",
        amount: 100,
        section: "Long-Term Debt Payable to Global Asset Holdings Current Portion",
      }).bucket,
    ).toBe("current-portion-ltd");
    expect(
      classifyRatioRow({
        label: "Series UnpunctHFT",
        amount: 100,
        section: "Long-Term Borrowings from Banks Held for Trading",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Series UnpunctHTM",
        amount: 100,
        section: "Long-Term Debt Payable to Global Asset Holdings Held to Maturity",
      }).bucket,
    ).toBe("excluded");

    // Equity Capital overrides debt/liability ancestors while Equity Investments stays an asset.
    expect(
      classifyRatioRow({
        label: "Component B",
        amount: 200,
        section: "LONG-TERM BORROWINGS / Equity Capital",
      }).bucket,
    ).toBe("equity");

    // Revenue from activity/fee sources stays revenue while balance-sheet revenue accounts stay
    // vetoed, and contra-revenue never inherits a balance-sheet ancestor.
    expect(
      classifyRatioRow({
        label: "Product Fee",
        amount: 500,
        section: "Revenue from Asset Management Fees",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Product Mgmt",
        amount: 500,
        section: "Asset Management Revenue",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Produk Aset",
        amount: 500,
        section: "Pendapatan dari Jasa Pengelolaan Aset",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Item DefFee",
        amount: 100,
        section: "Deferred Revenue from Asset Management Fees",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Item FeeDef",
        amount: 100,
        section: "Revenue from Asset Management Fees (Deferred)",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Item RevRec",
        amount: 100,
        section: "Revenue Receivables",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Contra Direct",
        amount: 25,
        section: "NON-CURRENT LIABILITIES / Revenue Returns",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Contra Asset",
        amount: 25,
        section: "CURRENT ASSETS / Sales Returns and Allowances",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region RefundPay",
        amount: 100,
        section: "Current Liabilities / Revenue Refunds Payable",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region RefundLiab",
        amount: 100,
        section: "Current Liabilities / Refund Liabilities for Sales Returns",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region ContractLiab",
        amount: 100,
        section: "CURRENT LIABILITIES / Revenue from Services (Contract Liability)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Wilayah Tangguh",
        amount: 100,
        section: "LIABILITAS LANCAR / Pendapatan (Tangguhan)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region RefundAM",
        amount: 100,
        section: "Refunds of Asset Management Revenue",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region NetAM",
        amount: 100,
        section: "Asset Management Revenue (After Returns and Allowances)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetAdj",
        amount: 500,
        section: "Net Revenue (Adjusted for Refunds on Online Sales)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region OnlineRef",
        amount: 100,
        section: "Refunds on Online Sales",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region DepFee",
        amount: 500,
        section: "INCOME STATEMENT / Deposit Account Fee Revenue",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region CustDep",
        amount: 500,
        section: "Current Liabilities / Customer Deposits",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region VatRef",
        amount: 500,
        section: "CURRENT ASSETS / VAT Refunds on Export Sales",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Wilayah PPN",
        amount: 500,
        section: "ASET LANCAR / Pengembalian PPN atas Penjualan Ekspor",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Region ExportRef",
        amount: 500,
        section: "CURRENT ASSETS / Customer Refunds on Export Sales",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region CoordRef",
        amount: 500,
        section: "CURRENT ASSETS / Refunds and Rebates on Online Sales",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region StoreRef",
        amount: 200,
        section: "CURRENT ASSETS / Online Store Refunds on Sales",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region ExportVat",
        amount: 300,
        section: "CURRENT ASSETS / Export VAT Refunds on Sales",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Region AdvFee",
        amount: 500,
        section: "CURRENT LIABILITIES / Revenue - Advance Fees",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region CommaRef",
        amount: 500,
        section: "CURRENT ASSETS / Refunds, Allowances and Discounts on Revenue",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region OxfordRef",
        amount: 500,
        section: "Refunds, Allowances, and Discounts on Revenue",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region SalesTaxRef",
        amount: 500,
        section: "CURRENT ASSETS / Refunds and Rebates on Sales Tax",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Region RevTaxRef",
        amount: 500,
        section: "Refunds on Revenue Tax",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region SlashRef",
        amount: 500,
        section: "CURRENT ASSETS / Refunds on Retail/Wholesale Revenue",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region CurlyRef",
        amount: 500,
        section: "CURRENT ASSETS / Customer’s Refunds on Revenue",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region TaxPrepRef",
        amount: 500,
        section: "CURRENT ASSETS / Refunds on Tax Preparation Revenue",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region TaxAdvRef",
        amount: 500,
        section: "CURRENT ASSETS / Refunds on Tax Advisory Sales",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region CostPay",
        amount: 500,
        section: "CURRENT LIABILITIES / Cost of Services Payable",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region IncTaxRef",
        amount: 500,
        section: "Refunds of Income Tax on Revenue",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region IncTaxAsset",
        amount: 500,
        section: "CURRENT ASSETS / Refunds of Income Tax on Revenue",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Region VatRevRef",
        amount: 500,
        section: "Refunds of VAT on Export Revenue",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region TaxPenaltyRef",
        amount: 500,
        section: "Refunds of Gross Revenue Tax Filing Penalties",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region TaxPenaltyAsset",
        amount: 500,
        section: "CURRENT ASSETS / Refunds of Gross Revenue Tax Filing Penalties",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Region TaxFilingSvcRef",
        amount: 500,
        section: "CURRENT ASSETS / Refunds on Tax Filing Service Revenue",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region North",
        amount: 500,
        section: "Returns on Tax Filing Software Licenses (Royalty Revenue)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region RetailTaxRef",
        amount: 500,
        section: "INCOME STATEMENT / Refunds of Sales Tax Collected on Retail Revenue",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region ForeignTaxRef",
        amount: 500,
        section: "Refunds of Income Tax Paid on Foreign Revenue",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region Creditability",
        amount: 500,
        section: "Tax Creditability Consulting Revenue",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region TaxCreditSvc",
        amount: 500,
        section: "Tax Credit Consulting Revenue",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Wilayah Utara",
        amount: 500,
        section: "LIABILITAS LANCAR / Pendapatan dari Jasa Diterima di Muka",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Wilayah Jasa",
        amount: 500,
        section: "LIABILITAS LANCAR / Pendapatan dari Jasa Pengelolaan Aset",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region AdvRev",
        amount: 500,
        section: "CURRENT LIABILITIES / Revenue from Services Received in Advance",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region PayRev",
        amount: 500,
        section: "CURRENT LIABILITIES / Revenue from Services Payable",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region SvcRecRev",
        amount: 500,
        section: "INCOME STATEMENT / Revenue from Servicing Receivables",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region ProvSvcRev",
        amount: 500,
        section: "INCOME STATEMENT / Revenue from Provision of Services",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Export Region",
        amount: 500,
        section: "CURRENT ASSETS / VAT Refunds on Revenue",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Export VatCred",
        amount: 500,
        section: "CURRENT ASSETS / VAT Refunds and Credits on Revenue",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Export VatCol",
        amount: 500,
        section: "CURRENT ASSETS / Refunds of VAT Collected on Revenue",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Wilayah PpnSolo",
        amount: 500,
        section: "INCOME STATEMENT / Pengembalian PPN atas Penjualan Ekspor",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region ProvRet",
        amount: 500,
        section: "CURRENT LIABILITIES / Provision for Sales Returns",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region ResRet",
        amount: 500,
        section: "CURRENT LIABILITIES / Reserve for Sales Returns",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region AllowRet",
        amount: 500,
        section: "CURRENT LIABILITIES / Allowance for Sales Returns",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region PlainRet",
        amount: 500,
        section: "CURRENT LIABILITIES / Sales Returns",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region RetAllow",
        amount: 500,
        section: "CURRENT ASSETS / Sales Returns and Allowances",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Wilayah ProvId",
        amount: 500,
        section: "LIABILITAS LANCAR / Provisi Retur Penjualan",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Wilayah Komisi",
        amount: 500,
        section: "INCOME STATEMENT / Pendapatan Provisi dan Komisi",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region CollRec",
        amount: 500,
        section: "CURRENT ASSETS / Revenue from Collection of Receivables",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region CollPay",
        amount: 500,
        section: "CURRENT LIABILITIES / Revenue from Collection of Receivables Payable",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region TaxYearBare",
        amount: 500,
        section: "INCOME STATEMENT / Refunds of Gross Revenue Tax 2025",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region TaxYearParen",
        amount: 500,
        section: "INCOME STATEMENT / Refunds of Gross Revenue Tax (2025)",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region TaxYearAsset",
        amount: 500,
        section: "CURRENT ASSETS / Refunds of Gross Revenue Tax 2025",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Region TaxFy",
        amount: 500,
        section: "INCOME STATEMENT / Refunds of Gross Revenue Tax FY2025",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region WarOpex",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Warranty Provisions)",
      }).bucket,
    ).toBe("opex");
    expect(
      classifyRatioRow({
        label: "Region WarOpexPnl",
        amount: 500,
        section: "INCOME STATEMENT / Operating Expenses (Warranty Provisions)",
      }).bucket,
    ).toBe("opex");
    expect(
      classifyRatioRow({
        label: "Region ResOpex",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses: Credit Loss Reserves",
      }).bucket,
    ).toBe("opex");
    expect(
      classifyRatioRow({
        label: "Region AccOpex",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Accrued)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region ProvOpexHead",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expense Provisions",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region ProvForOpex",
        amount: 500,
        section: "CURRENT LIABILITIES / Provision for Operating Expenses",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region ClosingProvBal",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Closing Provision Balance)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region ClosingLtProv",
        amount: 500,
        section: "NON-CURRENT LIABILITIES / Operating Expenses (Closing Long-Term Warranty Provisions)",
      }).bucket,
    ).toBe("other-noncurrent-liability");
    expect(
      classifyRatioRow({
        label: "Region PriorYrClosingProv",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Prior Year Closing Warranty Provisions)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region Closing30DayProv",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Closing 30-Day Return Provisions)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region ClosingCostOverrun",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Closing Cost Overrun Provisions)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region ClosingDateProv",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Closing 31-Dec-2025 Provisions)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region ClosingAtYearEnd",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Closing at Year-End Provisions)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region ClosingCostsOpex",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Closing Costs and Warranty Provisions)",
      }).bucket,
    ).toBe("opex");
    expect(
      classifyRatioRow({
        label: "Region StoreClosingOpex",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Store Closing Costs with Provisions)",
      }).bucket,
    ).toBe("opex");
    expect(
      classifyRatioRow({
        label: "Region DayFirstDateOpex",
        amount: 500,
        section: "INCOME STATEMENT / Operating Expenses (Year Ending 31-Dec-2025 Provisions)",
      }).bucket,
    ).toBe("opex");
    expect(
      classifyRatioRow({
        label: "Region YearClosingOpex",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Year Closing 31-Dec-2025 Provisions)",
      }).bucket,
    ).toBe("opex");
    expect(
      classifyRatioRow({
        label: "Region WarPeriod",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Warranty Provisions, Year Ending Jun)",
      }).bucket,
    ).toBe("opex");
    expect(
      classifyRatioRow({
        label: "Region AcqAsset",
        amount: 500,
        section: "NON-CURRENT ASSETS / Cost of Acquisition of Assets",
      }).bucket,
    ).toBe("other-noncurrent-asset");
    expect(
      classifyRatioRow({
        label: "Region PaidAtSource",
        amount: 500,
        section: "INCOME STATEMENT / Refunds of Revenue Tax Paid at Source",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region DamagedAllow",
        amount: 500,
        section: "CURRENT ASSETS / Sales Returns and Allowances for Damaged Goods",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region AucAsset",
        amount: 500,
        section: "NON-CURRENT ASSETS / Cost of Assets Under Construction",
      }).bucket,
    ).toBe("other-noncurrent-asset");
    expect(
      classifyRatioRow({
        label: "Region AdvCustRev",
        amount: 500,
        section: "INCOME STATEMENT / Interest Revenue from Advances to Customers",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region SvcProvRev",
        amount: 500,
        section: "INCOME STATEMENT / Revenue from Service Provision",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region ChangeProvOpex",
        amount: 500,
        section: "INCOME STATEMENT / Operating Expenses (Change in Warranty Provision Balance)",
      }).bucket,
    ).toBe("opex");
    expect(
      classifyRatioRow({
        label: "Region NestedParenOpex",
        amount: 500,
        section: "INCOME STATEMENT / Operating Expenses (Warranty Provisions (US))",
      }).bucket,
    ).toBe("opex");
    expect(
      classifyRatioRow({
        label: "Region OnerousProvBal",
        amount: 500,
        section: "CURRENT LIABILITIES / Revenue from Services Onerous Contract Provision Balance",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region CostProvBal",
        amount: 500,
        section: "CURRENT LIABILITIES / Cost of Services Provision Balance",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region RevSalesAllow",
        amount: 500,
        section: "Revenue - Sales Allowances for Damaged Goods",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region ClosingAllowClaims",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Closing Allowance for Claims)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region OpeningProvAdj",
        amount: 500,
        section: "CURRENT LIABILITIES / Operating Expenses (Changes to Opening Provision Balance)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevAfterAllow",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (After Sales Allowances for Returns)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region OxfordAllow",
        amount: 500,
        section: "CURRENT ASSETS / Sales Returns, Refunds, and Allowances for Damaged Goods",
      }).bucket,
    ).toBe("excluded");
    expect(
      classifyRatioRow({
        label: "Region InsProvRev",
        amount: 500,
        section: "INCOME STATEMENT / Revenue from Insurance Provision to Policyholders",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region WaterProvRev",
        amount: 500,
        section: "INCOME STATEMENT / Revenue from Water Provision",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region LeaveProvLiab",
        amount: 500,
        section: "CURRENT LIABILITIES / Revenue from Long-Service Leave Provision",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region SelfInsProvLiab",
        amount: 500,
        section: "CURRENT LIABILITIES / Revenue from Self-Insurance Provision",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevMixedAdv",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Sales Discounts; Received in Advance)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevCommaDed",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (After Sales Discounts, Returns and Allowances)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevAdvBilling",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (To Be Earned After Advance Billing)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region HolidayProvRev",
        amount: 500,
        section: "INCOME STATEMENT / Revenue from School Holiday Provision to Families",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevAdvDisc",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (After Advance Payment Discounts)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevRetailAdvDisc",
        amount: 500,
        section: "INCOME STATEMENT / Net Revenue (Retail Sales After Advance Payment Discounts)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region WarrantyToBePaid",
        amount: 500,
        section: "CURRENT LIABILITIES / Revenue from Sales Warranty Provision to Be Paid",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region PensionBenProv",
        amount: 500,
        section: "CURRENT LIABILITIES / Revenue from Services Pension Benefit Provision",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevMixedDef",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (Adjusted for Deferred Revenue and Refunds)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevCardFee",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (After Fees on Prepaid Card Sales)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevFeeMix",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Discounts and Fees Payable)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevGiftCard",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (After Discounts on Gift and Prepaid Cards)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevBookDisc",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (After Discounts for Advance Bookings)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevCustAdv",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Discounts and Customer Advances)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevCardPair",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (After Prepaid and Gift Card Discounts)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevEarlyPay",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (After Discounts for Advance Payments)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevSalesProv",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Discounts on Sales and Warranty Provisions)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevSalesDep",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Discounts on Sales and Customer Deposits)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevSpaceMix",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (After Discounts on Sales and Prepaid Rent)",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Region NetRevDepFee",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees on Deposit Withdrawals)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevAumFee",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (After Custody Fees on Assets Under Management)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevChkDepFee",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees on Checking and Deposit Withdrawals)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevDepFeeLiab",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees Payable on Deposit Withdrawals)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevSvcDef",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees for Services Deferred)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevSvcUnrn",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees for Services Unearned)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevSvcDue",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees for Services Payable Next Month)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevSrvRec",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees for Servicing Receivables)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevOrdAdv",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Discounts on Orders Placed in Advance)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevSvcRcv",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees for Services Received in Advance)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevSrvDue",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees for Servicing Receivables Payable)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevMoAdv",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees on Rent Paid Monthly in Advance)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevLeadAdv",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees on Rent Paid a Month in Advance)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevRefBkt",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Deductions for Customer Refund Payables)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevDuesBkt",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (After Deductions for Tax Receivables)",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Region NetRevIdUtg",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (Setelah Potongan atas Utang Usaha)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevIdPiu",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (Setelah Potongan atas Piutang Usaha)",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Region NetRevBalA",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees on Balance of Liabilities)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevBalB",
        amount: 500,
        section: "CURRENT ASSETS / Net Revenue (After Fees on Balance of Receivables)",
      }).bucket,
    ).toBe("other-current-asset");
    expect(
      classifyRatioRow({
        label: "Region NetRevColRec",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees for Collection of Receivables)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevArMgmt",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees for Accounts Receivable Management)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevArPnl",
        amount: 500,
        section: "INCOME STATEMENT / Net Revenue (After Fees for Accounts Receivable Management)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevApProc",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees for Accounts Payable Processing)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevAcqRec",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees for Acquiring Receivables)",
      }).bucket,
    ).toBe("revenue");
    expect(
      classifyRatioRow({
        label: "Region NetRevArDue",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees for Receivables Management Payable)",
      }).bucket,
    ).toBe("current-liability");
    expect(
      classifyRatioRow({
        label: "Region NetRevArDef",
        amount: 500,
        section: "CURRENT LIABILITIES / Net Revenue (After Fees for Receivable Management Deferred)",
      }).bucket,
    ).toBe("current-liability");
  });
});
