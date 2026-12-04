import { describe, expect, it } from "vitest";
import type { TenantContext } from "@agentforge/core";
import type { FinanceSheet } from "@agentforge/core/finance";
import { guardFinanceInput } from "../finance-privacy";
import { parseRatiosFigures } from "./parse-ratios";
import { parseRatiosInput } from "./parse-ratios";

const tenant: TenantContext = { tenantId: "local-tenant", organizationId: "org", workspaceId: "ws-1", userId: "local", role: "owner" };

/**
 * The figures text the spreadsheet importer writes for a two-sheet Indonesian statement — section
 * paths, `[subtotal]` tags, signed amounts and two period columns. Copied inline so this test says
 * what it is testing and never depends on the eval corpus.
 */
const NERACA = `Sheet: Neraca
Keterangan | 2023 | 2024
[ASET / Aset Lancar] Kas dan Setara Kas | 1850000000 | 2340000000
[ASET / Aset Lancar] Piutang Usaha | 4120000000 | 5180000000
[ASET / Aset Lancar] Persediaan | 3960000000 | 4725000000
[ASET / Aset Lancar] Biaya Dibayar di Muka | 285000000 | 362000000
[subtotal] [ASET / Aset Lancar] Jumlah Aset Lancar | Rp 10215000000 | Rp 12607000000
[ASET / Aset Tidak Lancar] Akumulasi Penyusutan | -3310000000 | -4025000000
[subtotal] [ASET / Aset Tidak Lancar] JUMLAH ASET | Rp 22065000000 | Rp 24647000000
[LIABILITAS DAN EKUITAS / Liabilitas Jangka Pendek] Utang Bank Jangka Pendek | 1500000000 | 1800000000
[LIABILITAS DAN EKUITAS / Liabilitas Jangka Pendek] Bagian Lancar Utang Jangka Panjang | 900000000 | 1100000000
[LIABILITAS DAN EKUITAS / Liabilitas Jangka Panjang] Utang Bank Jangka Panjang | 5400000000 | 5200000000
[LIABILITAS DAN EKUITAS / Ekuitas] Saldo Laba | 3240000000 | 4477000000
Note: Catatan: akumulasi penyusutan disajikan sebagai pengurang aset tetap.`;

const LABA_RUGI = `Sheet: Laba Rugi
Keterangan | 2023 | 2024
Penjualan Bersih | 28400000000 | 33750000000
Harga Pokok Penjualan | -20450000000 | -23960000000
[subtotal] LABA KOTOR | Rp 7950000000 | Rp 9790000000
[BEBAN USAHA] Beban Penjualan | 2180000000 | 2540000000
[PENDAPATAN (BEBAN) LAIN-LAIN] Beban Bunga | -742000000 | -816000000
[PENDAPATAN (BEBAN) LAIN-LAIN / DATA PENDUKUNG (bukan bagian laba rugi)] Pembayaran Pokok Pinjaman | 850000000 | 1050000000`;

const FIGURES = `${NERACA}\n\n${LABA_RUGI}`;

function row(parsed: Awaited<ReturnType<typeof parseRatiosFigures>>, label: string, period: string) {
  return parsed.buckets.find((entry) => entry.label === label && entry.period === period);
}

describe("parseRatiosFigures", () => {
  it("is the parser the endpoint dispatches for this task", () => {
    expect(parseRatiosInput).toBeTypeOf("function");
  });

  it("refuses a body with no figures text", async () => {
    await expect(parseRatiosFigures(tenant, {})).rejects.toThrowError(/figures text is required/);
    await expect(parseRatiosFigures(tenant, { figures: "   " })).rejects.toThrowError(/figures text is required/);
  });

  it("reads both sheets, both years, without asking a model anything", async () => {
    const parsed = await parseRatiosFigures(tenant, { figures: FIGURES });
    expect(parsed.modelAssist).toBeNull();
    expect(parsed.needsConfirmation).toBe(true);
    expect(parsed.periods).toEqual(["2023", "2024"]);
    expect(parsed.items).toHaveLength(28);
    expect(row(parsed, "Kas dan Setara Kas", "2024")?.amount).toBe(2_340_000_000);
    expect(row(parsed, "Penjualan Bersih", "2023")?.amount).toBe(28_400_000_000);
  });

  it("leaves every tagged subtotal out of the rows and counts it instead", async () => {
    const parsed = await parseRatiosFigures(tenant, { figures: FIGURES });
    expect(parsed.subtotalsIgnored).toBe(6);
    expect(parsed.items.some((item) => /jumlah|laba kotor/i.test(item.label))).toBe(false);
  });

  it("forwards those subtotals as `stated`, with their own periods and signs", async () => {
    const parsed = await parseRatiosFigures(tenant, { figures: FIGURES });
    expect(parsed.stated).toHaveLength(6);
    expect(parsed.stated).toContainEqual({ label: "LABA KOTOR", period: "2024", amount: 9_790_000_000 });
    expect(parsed.stated).toContainEqual({ label: "Jumlah Aset Lancar", period: "2023", amount: 10_215_000_000 });
    // The section path is stripped the same way it is on a leaf: a bucket name is not part of a label.
    expect(parsed.stated.every((row) => !row.label.includes("["))).toBe(true);
  });

  it("still forwards a subtotal when the cell beside it was redacted", async () => {
    // The privacy guard rewrites the accounting negative `(23.960.000.000)` as `[phone])`; the
    // printed LABA KOTOR is then the only record of the cost of sales, so it must survive the parse.
    const redacted = FIGURES.replace("| -23960000000", "| [phone])");
    const parsed = await parseRatiosFigures(tenant, { figures: redacted });
    expect(parsed.buckets.some((entry) => entry.label === "Harga Pokok Penjualan" && entry.period === "2024")).toBe(
      false,
    );
    expect(parsed.stated).toContainEqual({ label: "LABA KOTOR", period: "2024", amount: 9_790_000_000 });
  });

  it("keeps the sheet's own signs rather than tidying them", async () => {
    const parsed = await parseRatiosFigures(tenant, { figures: FIGURES });
    expect(row(parsed, "Harga Pokok Penjualan", "2024")?.amount).toBe(-23_960_000_000);
    expect(row(parsed, "Akumulasi Penyusutan", "2024")?.amount).toBe(-4_025_000_000);
    expect(row(parsed, "Beban Bunga", "2024")?.amount).toBe(-816_000_000);
  });

  it("puts the current portion of the term loan in its own bucket, not with the bank loan", async () => {
    const parsed = await parseRatiosFigures(tenant, { figures: FIGURES });
    expect(row(parsed, "Bagian Lancar Utang Jangka Panjang", "2024")?.bucket).toBe("current-portion-ltd");
    expect(row(parsed, "Utang Bank Jangka Pendek", "2024")?.bucket).toBe("short-term-debt");
    expect(row(parsed, "Utang Bank Jangka Panjang", "2024")?.bucket).toBe("long-term-debt");
  });

  it("shows the evidence behind every bucket so the owner can disagree with it by name", async () => {
    const parsed = await parseRatiosFigures(tenant, { figures: FIGURES });
    const inventory = row(parsed, "Persediaan", "2024");
    expect(inventory).toMatchObject({ bucket: "inventory", source: "label", reason: "inventory" });
    expect(inventory?.confidence ?? 0).toBeGreaterThan(0.9);
    expect(inventory?.section).toBe("ASET / Aset Lancar");
    expect(parsed.buckets.every((entry) => entry.source === "label")).toBe(true);
  });

  it("maps each bucket onto the line-item category the studio's row table speaks", async () => {
    const parsed = await parseRatiosFigures(tenant, { figures: FIGURES });
    const byLabel = new Map(parsed.items.map((item) => [`${item.label}|${item.period}`, item]));
    expect(byLabel.get("Kas dan Setara Kas|2024")?.category).toBe("asset");
    expect(byLabel.get("Akumulasi Penyusutan|2024")?.category).toBe("other");
    expect(byLabel.get("Utang Bank Jangka Pendek|2024")?.category).toBe("liability");
    expect(byLabel.get("Utang Bank Jangka Panjang|2024")?.category).toBe("debt");
    expect(byLabel.get("Saldo Laba|2024")?.category).toBe("equity");
    expect(byLabel.get("Harga Pokok Penjualan|2024")?.category).toBe("cogs");
    expect(byLabel.get("Beban Penjualan|2024")?.category).toBe("opex");
    expect(byLabel.get("Pembayaran Pokok Pinjaman|2024")?.category).toBe("other");
    expect(byLabel.get("Kas dan Setara Kas|2024")?.currency).toBe("IDR");
  });

  it("reads the narrow, pasted shape as well as the imported one", async () => {
    const parsed = await parseRatiosFigures(tenant, {
      figures: "Kas dan Setara Kas (2024): 2340000000\nUtang Usaha (2024): 3960000000\nModal Saham (2024): 5000000000",
    });
    expect(parsed.items).toHaveLength(3);
    expect(parsed.periods).toEqual(["2024"]);
    expect(row(parsed, "Modal Saham", "2024")?.bucket).toBe("equity");
  });

  it("says so rather than throwing when nothing in the text is a statement row", async () => {
    await expect(parseRatiosFigures(tenant, { figures: "there are no figures here at all" })).rejects.toMatchObject({
      status: 422,
    });
  });

  it("records the model assist it could not make instead of failing the parse", async () => {
    const parsed = await parseRatiosFigures(tenant, { figures: "Pos Rahasia Khusus (2024): 125000000" });
    expect(parsed.items).toHaveLength(1);
    expect(parsed.buckets[0]).toMatchObject({ bucket: "excluded", source: "unknown" });
    // No gateway in a unit run, so the assist is reported as attempted and failed, never as a placement.
    expect(parsed.modelAssist).toMatchObject({ asked: 1, placed: 0 });
    expect(parsed.modelAssist?.error).toBeTruthy();
  });

  it("keeps consecutive mixed-case balance-sheet headings separate while nesting subheadings under their parent", async () => {
    const sheet: FinanceSheet = {
      name: "Balance Sheet",
      rows: [
        ["Account", "2024"],
        ["Current Assets", ""],
        ["Other balances", ""],
        ["Escrow balance", "200"],
        ["Current Liabilities", ""],
        ["Accrued Expenses", ""],
        ["Vendor Accruals", "120"],
        ["Equity", ""],
        ["Other reserves", ""],
        ["Statutory reserve", "500"],
      ],
    };
    const guarded = guardFinanceInput({ sheet });
    expect(guarded.figuresText).toContain("[Current Assets / Other balances] Escrow balance");
    expect(guarded.figuresText).toContain("[Current Liabilities / Accrued Expenses] Vendor Accruals");
    expect(guarded.figuresText).toContain("[Equity / Other reserves] Statutory reserve");
    expect(guarded.figuresText).not.toContain("[Current Assets / Current Liabilities]");
    const parsed = await parseRatiosFigures(tenant, { figures: guarded.figuresText });
    expect(parsed.buckets.find((row) => row.label === "Escrow balance")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Other balances",
    });
    expect(parsed.buckets.find((row) => row.label === "Vendor Accruals")).toMatchObject({
      bucket: "current-liability",
      section: "Current Liabilities / Accrued Expenses",
    });
    expect(parsed.buckets.find((row) => row.label === "Statutory reserve")).toMatchObject({
      bucket: "equity",
      section: "Equity / Other reserves",
    });
  });

  it("never nests expense sections such as Cost of Services beneath a preceding Revenue heading", async () => {
    const sheet: FinanceSheet = {
      name: "Income Statement",
      rows: [
        ["Item", "2024"],
        ["Revenue", ""],
        ["Product Sales", "500"],
        ["Cost of Services", ""],
        ["Hosting", "100"],
      ],
    };
    const guarded = guardFinanceInput({ sheet });
    expect(guarded.figuresText).toContain("[Cost of Services] Hosting");
    expect(guarded.figuresText).not.toContain("[Revenue / Cost of Services]");
    const parsed = await parseRatiosFigures(tenant, { figures: guarded.figuresText });
    const hosting = parsed.buckets.find((row) => row.label === "Hosting");
    expect(hosting?.section).toBe("Cost of Services");
    expect(hosting?.bucket).not.toBe("revenue");
  });

  it("classifies Current Borrowings, Current Portion of Long-Term Debt, and Long-Term Debt with maturity-aware buckets", async () => {
    const sheet: FinanceSheet = {
      name: "Balance Sheet",
      rows: [
        ["Account", "2024"],
        ["Current Assets", ""],
        ["Current Portion of Long-Term Notes Receivable", ""],
        ["Customer A", "150"],
        ["Current Portion – Loans to Related Parties", ""],
        ["Company A", "100"],
        ["Long-Term Assets", ""],
        ["Security Deposits", "100"],
        ["Current Liabilities", ""],
        ["Accrued Charges", "120"],
        ["Short-Term Obligations", ""],
        ["Vendor A", "250"],
        ["Current Borrowings", ""],
        ["Facility A", "200"],
        ["Current Portion of Long-Term Debt", ""],
        ["Facility B", "150"],
        ["Current Portion – Long-Term Debt", ""],
        ["Facility B2", "75"],
        ["Current Portion of Non-Current Borrowings", ""],
        ["Facility B3", "90"],
        ["Non-Current Portion of Non-Current Borrowings", ""],
        ["Facility C2", "220"],
        ["Non-Current Portion of Long-Term Debt", ""],
        ["Facility C", "300"],
        ["Long-Term Borrowings", ""],
        ["Current Portion", ""],
        ["Facility B4", "80"],
        ["Long-Term Debt", ""],
        ["Term Note A", "500"],
        ["Non-Current Portion – Bank Loans", ""],
        ["Facility D", "110"],
      ],
    };
    const guarded = guardFinanceInput({ sheet });
    expect(guarded.figuresText).toContain("[Current Assets / Current Portion of Long-Term Notes Receivable] Customer A");
    expect(guarded.figuresText).toContain("[Current Assets / Current Portion – Loans to Related Parties] Company A");
    expect(guarded.figuresText).toContain("[Long-Term Assets] Security Deposits");
    expect(guarded.figuresText).not.toContain("[Current Assets / Long-Term Assets]");
    expect(guarded.figuresText).toContain("[Current Liabilities / Short-Term Obligations] Vendor A");
    expect(guarded.figuresText).toContain("[Current Borrowings] Facility A");
    expect(guarded.figuresText).toContain("[Current Portion of Long-Term Debt] Facility B");
    expect(guarded.figuresText).toContain("[Current Portion – Long-Term Debt] Facility B2");
    expect(guarded.figuresText).toContain("[Current Portion of Non-Current Borrowings] Facility B3");
    expect(guarded.figuresText).toContain("[Non-Current Portion of Non-Current Borrowings] Facility C2");
    expect(guarded.figuresText).toContain("[Non-Current Portion of Long-Term Debt] Facility C");
    expect(guarded.figuresText).toContain("[Long-Term Borrowings / Current Portion] Facility B4");
    expect(guarded.figuresText).toContain("[Long-Term Debt] Term Note A");
    expect(guarded.figuresText).not.toContain("[Current Liabilities / Long-Term Debt]");
    const parsed = await parseRatiosFigures(tenant, { figures: guarded.figuresText });
    expect(parsed.buckets.find((row) => row.label === "Customer A")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Current Portion of Long-Term Notes Receivable",
    });
    expect(parsed.buckets.find((row) => row.label === "Company A")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Current Portion – Loans to Related Parties",
    });
    expect(parsed.buckets.find((row) => row.label === "Security Deposits")).toMatchObject({
      bucket: "other-noncurrent-asset",
      section: "Long-Term Assets",
    });
    expect(parsed.buckets.find((row) => row.label === "Vendor A")).toMatchObject({
      bucket: "current-liability",
      section: "Current Liabilities / Short-Term Obligations",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility A")).toMatchObject({
      bucket: "short-term-debt",
      section: "Current Borrowings",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility B")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Current Portion of Long-Term Debt",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility B2")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Current Portion – Long-Term Debt",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility B3")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Current Portion of Non-Current Borrowings",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility C2")).toMatchObject({
      bucket: "long-term-debt",
      section: "Non-Current Portion of Non-Current Borrowings",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility C")).toMatchObject({
      bucket: "long-term-debt",
      section: "Non-Current Portion of Long-Term Debt",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility B4")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Long-Term Borrowings / Current Portion",
    });
    expect(parsed.buckets.find((row) => row.label === "Term Note A")).toMatchObject({
      bucket: "long-term-debt",
      section: "Long-Term Debt",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility D")).toMatchObject({
      bucket: "long-term-debt",
      section: "Non-Current Portion – Bank Loans",
    });
    expect(parsed.buckets.find((row) => row.label === "Accrued Charges")).toMatchObject({
      bucket: "current-liability",
      section: "Current Liabilities",
    });
  });

  it("resolves nested section buckets innermost-first when mixed-case current headings sit under all-caps non-current parents", async () => {
    const sheet: FinanceSheet = {
      name: "Balance Sheet",
      rows: [
        ["Account", "2024"],
        ["NON-CURRENT ASSETS", ""],
        ["Non-Current Portion – Employee Loans", ""],
        ["Employee Loan Counterparty", "100"],
        ["CURRENT FINANCIAL ASSETS", ""],
        ["Current Portion of Employee Loans", ""],
        ["Staff Loan Counterparty", "95"],
        ["Current Portion of Long-Term Debt", ""],
        ["Facility PeerAfterAsset", "145"],
        ["CURRENT FINANCIAL ASSETS", ""],
        ["Current Maturities of Debt Securities Issued", ""],
        ["Series Issued Peer", "125"],
        ["CURRENT FINANCIAL ASSETS", ""],
        ["Current Borrowings (Secured by Receivables)", ""],
        ["Facility RecSecured", "135"],
        ["Current Financial Assets", ""],
        ["Current Portion of Employee Loans", ""],
        ["Staff Loan Mixed", "85"],
        ["Current Portion of Long-Term Debt", ""],
        ["Facility MixedDebt", "155"],
        ["Current Assets", ""],
        ["Escrow balance", "150"],
        ["Other Assets", ""],
        ["Vendor deposits", "125"],
        ["Non-Current Assets", ""],
        ["Long deposit", "140"],
        ["Assets Held for Sale", ""],
        ["Disposal Group A", "125"],
        ["Current Portion of Employee Loans", ""],
        ["Staff HfsLoan", "125"],
        ["Current Portion of Long-Term Borrowings from Citi", ""],
        ["Facility CitiHfs", "125"],
        ["Disposal Groups Held for Sale", ""],
        ["Current Portion of Long-Term Borrowings from Citi", ""],
        ["Facility CitiDisp", "125"],
        ["Aset Lancar", ""],
        ["Bagian Lancar Pinjaman Kepada Karyawan", ""],
        ["Pinjaman Staf", "80"],
        ["Bagian Lancar Pinjaman Jangka Panjang yang Diberikan", ""],
        ["Fasilitas BareDib", "125"],
        ["Bagian Lancar Pinjaman Bank yang Diberikan (kepada Nasabah)", ""],
        ["Fasilitas ParenKep", "125"],
        ["Bagian Lancar Pinjaman Bank kepada Nasabah", ""],
        ["Fasilitas Nasabah", "125"],
        ["Bagian Lancar Pinjaman Bank yang Diberikan kepada Nasabah", ""],
        ["Fasilitas Nasabah2", "125"],
        ["Bagian Lancar Pinjaman Bank yang Diberikan oleh BCA", ""],
        ["Fasilitas BankBCA", "125"],
        ["Aset Lancar", ""],
        ["Bagian Lancar Pinjaman dari Bank", ""],
        ["Fasilitas A", "125"],
        ["Current Assets", ""],
        ["Current Maturities of Long-Term Bonds, Net of Discount", ""],
        ["Series Alpha", "125"],
        ["Current Maturities of Bonds Payable, Net of Discount", ""],
        ["Series Beta", "125"],
        ["Current Assets", ""],
        ["Current Portion of Bank Loans Granted by the Group", ""],
        ["Facility GroupLend", "125"],
        ["Current Portion of Loans Extended to Employees", ""],
        ["Facility StaffExt", "125"],
        ["Current Portion of Bank Loans Granted by Citi", ""],
        ["Facility CitiGrant", "125"],
        ["Current Assets", ""],
        ["Long-Term Debt Secured by Stock, Current Portion", ""],
        ["Facility CommaPeer", "125"],
        ["CURRENT ASSETS", ""],
        ["Current Portion of Debt Secured by Land; Held to Maturity", ""],
        ["Series Htm", "125"],
        ["Long-Term Debt, Net of Discount, Held to Maturity", ""],
        ["Series NetDiscHtm", "125"],
        ["Long-Term Debt (Secured by Securities, Held to Maturity)", ""],
        ["Facility HtmCollat", "125"],
        ["CURRENT ASSETS", ""],
        ["Long-Term Debt Secured by Stock; Current Portion", ""],
        ["Facility SemiPeer", "125"],
        ["Current Financial Assets (Pledged for Borrowings)", ""],
        ["Restricted balances", "100"],
        ["Current Borrowings Secured by Long-Term Debt Securities", ""],
        ["Facility CrossMat", "125"],
        ["CURRENT LIABILITIES", ""],
        ["Current Portion of Loans Extended under Credit Agreement", ""],
        ["Facility CreditAgr", "125"],
        ["Current Borrowings (Secured Against Trade Receivables)", ""],
        ["Facility SecAgainst", "125"],
        ["Current Borrowings (Secured by Stock; Receivables)", ""],
        ["Facility SemiCollat", "125"],
        ["Long-Term Debt Secured by Receivables — Current Portion", ""],
        ["Facility SecThenCur", "125"],
        ["Long-Term Debt (Current Portion, Secured by Receivables)", ""],
        ["Facility CurInParen", "125"],
        ["NON-CURRENT LIABILITIES", ""],
        ["Long-Term Debt, Net of Current Portion", ""],
        ["Facility NetOfCur", "125"],
        ["Long-Term Debt (Net-of Current Portion)", ""],
        ["Facility HyphenNetOf", "125"],
        ["Long-Term Debt, Less Fees, Current Portion, Secured by Land", ""],
        ["Facility NetFeesCur", "125"],
        ["Long-Term Debt, Less Current Portion and Current Maturities", ""],
        ["Facility CoordDeduct", "125"],
        ["Long-Term Debt, Less Discount, Current Portion, & Fees", ""],
        ["Facility AmpLess", "125"],
        ["Long-Term Debt, Less: Discount, Current Portion, Fees", ""],
        ["Facility ColonLess", "125"],
        ["Non-Current Maturities of Long-Term Debt", ""],
        ["Facility NonCurNamed", "125"],
        ["LONG-TERM DEBT", ""],
        ["Non-Current Maturities", ""],
        ["Facility NonCurMat", "125"],
        ["Current Portion, Less Current Portion of Leases", ""],
        ["Facility NetCurDebt", "125"],
        ["NON-CURRENT LIABILITIES", ""],
        ["Current Liabilities", ""],
        ["Vendor Accruals", "120"],
        ["ASSET FINANCING", ""],
        ["Current Portion of Long-Term Debt", ""],
        ["Facility Y", "140"],
        ["LONG-TERM DEBT (FIXED ASSET FINANCING)", ""],
        ["Current Portion of Long-Term Debt", ""],
        ["Facility Y2", "130"],
        ["CURRENT MATURITIES OF ASSET-BACKED BOND HOLDINGS", ""],
        ["Series A Holding", "105"],
        ["CURRENT MATURITIES OF ASSET-BACKED BONDS", ""],
        ["Series B Issuance", "115"],
        ["LONG-TERM DEBT", ""],
        ["Short-Term Debt", ""],
        ["Facility Z", "200"],
        ["Non-Current Borrowings (Asset-Based Lending)", ""],
        ["Facility ABL", "180"],
      ],
    };
    const guarded = guardFinanceInput({ sheet });
    const parsed = await parseRatiosFigures(tenant, { figures: guarded.figuresText });
    expect(parsed.buckets.find((row) => row.label === "Employee Loan Counterparty")?.bucket).toBe(
      "other-noncurrent-asset",
    );
    expect(parsed.buckets.find((row) => row.label === "Staff Loan Counterparty")?.bucket).toBe("other-current-asset");
    expect(parsed.buckets.find((row) => row.label === "Facility PeerAfterAsset")?.bucket).toBe("current-portion-ltd");
    expect(parsed.buckets.find((row) => row.label === "Series Issued Peer")?.bucket).toBe("current-portion-ltd");
    expect(parsed.buckets.find((row) => row.label === "Facility RecSecured")?.bucket).toBe("short-term-debt");
    expect(parsed.buckets.find((row) => row.label === "Staff Loan Mixed")?.bucket).toBe("other-current-asset");
    expect(parsed.buckets.find((row) => row.label === "Facility MixedDebt")?.bucket).toBe("current-portion-ltd");
    expect(parsed.buckets.find((row) => row.label === "Escrow balance")?.bucket).toBe("other-current-asset");
    expect(parsed.buckets.find((row) => row.label === "Vendor deposits")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Other Assets",
    });
    expect(parsed.buckets.find((row) => row.label === "Long deposit")).toMatchObject({
      bucket: "other-noncurrent-asset",
      section: "Non-Current Assets",
    });
    expect(parsed.buckets.find((row) => row.label === "Disposal Group A")).toMatchObject({
      bucket: "excluded",
      section: "Assets Held for Sale",
    });
    expect(parsed.buckets.find((row) => row.label === "Staff HfsLoan")).toMatchObject({
      bucket: "excluded",
      section: "Assets Held for Sale / Current Portion of Employee Loans",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility CitiHfs")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Current Portion of Long-Term Borrowings from Citi",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility CitiDisp")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Current Portion of Long-Term Borrowings from Citi",
    });
    expect(parsed.buckets.find((row) => row.label === "Pinjaman Staf")).toMatchObject({
      bucket: "other-current-asset",
      section: "Aset Lancar / Bagian Lancar Pinjaman Kepada Karyawan",
    });
    expect(parsed.buckets.find((row) => row.label === "Fasilitas BareDib")).toMatchObject({
      bucket: "other-current-asset",
      section: "Aset Lancar / Bagian Lancar Pinjaman Jangka Panjang yang Diberikan",
    });
    expect(parsed.buckets.find((row) => row.label === "Fasilitas ParenKep")).toMatchObject({
      bucket: "other-current-asset",
      section: "Aset Lancar / Bagian Lancar Pinjaman Bank yang Diberikan (kepada Nasabah)",
    });
    expect(parsed.buckets.find((row) => row.label === "Fasilitas Nasabah")).toMatchObject({
      bucket: "other-current-asset",
      section: "Aset Lancar / Bagian Lancar Pinjaman Bank kepada Nasabah",
    });
    expect(parsed.buckets.find((row) => row.label === "Fasilitas Nasabah2")).toMatchObject({
      bucket: "other-current-asset",
      section: "Aset Lancar / Bagian Lancar Pinjaman Bank yang Diberikan kepada Nasabah",
    });
    expect(parsed.buckets.find((row) => row.label === "Fasilitas BankBCA")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Bagian Lancar Pinjaman Bank yang Diberikan oleh BCA",
    });
    expect(parsed.buckets.find((row) => row.label === "Fasilitas A")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Bagian Lancar Pinjaman dari Bank",
    });
    expect(parsed.buckets.find((row) => row.label === "Series Alpha")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Current Maturities of Long-Term Bonds, Net of Discount",
    });
    expect(parsed.buckets.find((row) => row.label === "Series Beta")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Current Maturities of Bonds Payable, Net of Discount",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility CommaPeer")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Long-Term Debt Secured by Stock, Current Portion",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility GroupLend")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Current Portion of Bank Loans Granted by the Group",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility StaffExt")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Current Portion of Loans Extended to Employees",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility CitiGrant")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Current Portion of Bank Loans Granted by Citi",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility CreditAgr")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "CURRENT LIABILITIES / Current Portion of Loans Extended under Credit Agreement",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility SemiPeer")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Long-Term Debt Secured by Stock; Current Portion",
    });
    expect(parsed.buckets.find((row) => row.label === "Series Htm")).toMatchObject({
      bucket: "other-current-asset",
      section: "CURRENT ASSETS / Current Portion of Debt Secured by Land; Held to Maturity",
    });
    expect(parsed.buckets.find((row) => row.label === "Series NetDiscHtm")).toMatchObject({
      bucket: "other-current-asset",
      section: "CURRENT ASSETS / Long-Term Debt, Net of Discount, Held to Maturity",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility HtmCollat")).toMatchObject({
      bucket: "long-term-debt",
      section: "Long-Term Debt (Secured by Securities, Held to Maturity)",
    });
    expect(parsed.buckets.find((row) => row.label === "Restricted balances")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Financial Assets (Pledged for Borrowings)",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility CrossMat")).toMatchObject({
      bucket: "short-term-debt",
      section: "Current Borrowings Secured by Long-Term Debt Securities",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility SecAgainst")).toMatchObject({
      bucket: "short-term-debt",
      section: "CURRENT LIABILITIES / Current Borrowings (Secured Against Trade Receivables)",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility SemiCollat")).toMatchObject({
      bucket: "short-term-debt",
      section: "CURRENT LIABILITIES / Current Borrowings (Secured by Stock; Receivables)",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility SecThenCur")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "CURRENT LIABILITIES / Long-Term Debt Secured by Receivables — Current Portion",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility CurInParen")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "CURRENT LIABILITIES / Long-Term Debt (Current Portion, Secured by Receivables)",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility NetOfCur")).toMatchObject({
      bucket: "long-term-debt",
      section: "NON-CURRENT LIABILITIES / Long-Term Debt, Net of Current Portion",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility HyphenNetOf")).toMatchObject({
      bucket: "long-term-debt",
      section: "NON-CURRENT LIABILITIES / Long-Term Debt (Net-of Current Portion)",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility NetFeesCur")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "NON-CURRENT LIABILITIES / Long-Term Debt, Less Fees, Current Portion, Secured by Land",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility CoordDeduct")).toMatchObject({
      bucket: "long-term-debt",
      section: "NON-CURRENT LIABILITIES / Long-Term Debt, Less Current Portion and Current Maturities",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility AmpLess")).toMatchObject({
      bucket: "long-term-debt",
      section: "NON-CURRENT LIABILITIES / Long-Term Debt, Less Discount, Current Portion, & Fees",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility ColonLess")).toMatchObject({
      bucket: "long-term-debt",
      section: "NON-CURRENT LIABILITIES / Long-Term Debt, Less: Discount, Current Portion, Fees",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility NonCurNamed")).toMatchObject({
      bucket: "long-term-debt",
      section: "NON-CURRENT LIABILITIES / Non-Current Maturities of Long-Term Debt",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility NonCurMat")).toMatchObject({
      bucket: "long-term-debt",
      section: "LONG-TERM DEBT / Non-Current Maturities",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility NetCurDebt")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "LONG-TERM DEBT / Current Portion, Less Current Portion of Leases",
    });
    expect(parsed.buckets.find((row) => row.label === "Vendor Accruals")?.bucket).toBe("current-liability");
    expect(parsed.buckets.find((row) => row.label === "Facility Y")?.bucket).toBe("current-portion-ltd");
    expect(parsed.buckets.find((row) => row.label === "Facility Y2")?.bucket).toBe("current-portion-ltd");
    expect(parsed.buckets.find((row) => row.label === "Series A Holding")?.bucket).not.toBe("current-portion-ltd");
    expect(parsed.buckets.find((row) => row.label === "Series B Issuance")?.bucket).toBe("current-portion-ltd");
    expect(parsed.buckets.find((row) => row.label === "Facility Z")?.bucket).toBe("short-term-debt");
    expect(parsed.buckets.find((row) => row.label === "Facility ABL")?.bucket).toBe("long-term-debt");
  });

  it("keeps parent-company borrowings in current-portion-ltd while keeping reporting-group loans under assets", async () => {
    const sheet: FinanceSheet = {
      name: "Balance Sheet",
      rows: [
        ["Account", "2024"],
        ["Current Assets", ""],
        ["Current Portion of Bank Loans Granted by the Group", ""],
        ["Facility GroupLend", "125"],
        ["Current Portion of Bank Loans Granted by the Entity", ""],
        ["Facility EntityLend", "125"],
        ["CURRENT LIABILITIES", ""],
        ["Current Portion of Loans Granted by the Parent Company", ""],
        ["Facility ParentCo", "125"],
        ["Bagian Lancar Pinjaman yang Diberikan oleh entitas induk", ""],
        ["Fasilitas Induk", "125"],
      ],
    };
    const guarded = guardFinanceInput({ sheet });
    const parsed = await parseRatiosFigures(tenant, { figures: guarded.figuresText });
    expect(parsed.buckets.find((row) => row.label === "Facility GroupLend")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Current Portion of Bank Loans Granted by the Group",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility EntityLend")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Current Portion of Bank Loans Granted by the Entity",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility ParentCo")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "CURRENT LIABILITIES / Current Portion of Loans Granted by the Parent Company",
    });
    expect(parsed.buckets.find((row) => row.label === "Fasilitas Induk")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "CURRENT LIABILITIES / Bagian Lancar Pinjaman yang Diberikan oleh entitas induk",
    });
  });

  it("handles asset equity/prepaid subsections, combined equity headers, parenthesized deductions, asset inclusions, and lender names in workbooks", async () => {
    const sheet: FinanceSheet = {
      name: "Balance Sheet",
      rows: [
        ["Account", "2024"],
        ["Current Assets", ""],
        ["Equity Investments", ""],
        ["Fund A", "125"],
        ["Prepaid Operating Expenses", ""],
        ["Policy A", "75"],
        ["Current Portion of Bond Holdings from EIB", ""],
        ["Series Hold", "60"],
        ["Current Assets (Including Employee Loans)", ""],
        ["Component Incl", "150"],
        ["Non-Current Assets", ""],
        ["Current Assets", ""],
        ["Asset MaturityOverride", "50"],
        ["Liabilities and Shareholders’ Equity", ""],
        ["Capital and Reserves", ""],
        ["Component A", "200"],
        ["Aset Lancar", ""],
        ["Liabilitas dan Ekuitas", ""],
        ["Modal dan Cadangan", ""],
        ["Komponen B", "300"],
        ["Current Assets", ""],
        ["Long-Term Borrowings from the European Investment Bank", ""],
        ["Facility EIB", "400"],
        ["NON-CURRENT LIABILITIES", ""],
        ["Long-Term Debt, Less: (Current Portion)", ""],
        ["Facility ParenDeduct", "125"],
        ["Long-Term Debt, Net of Discount (Current Portion)", ""],
        ["Facility ParenPos", "80"],
      ],
    };
    const guarded = guardFinanceInput({ sheet });
    const parsed = await parseRatiosFigures(tenant, { figures: guarded.figuresText });
    expect(parsed.buckets.find((row) => row.label === "Fund A")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Equity Investments",
    });
    expect(parsed.buckets.find((row) => row.label === "Policy A")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Prepaid Operating Expenses",
    });
    expect(parsed.buckets.find((row) => row.label === "Series Hold")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Current Portion of Bond Holdings from EIB",
    });
    expect(parsed.buckets.find((row) => row.label === "Component Incl")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets (Including Employee Loans)",
    });
    expect(parsed.buckets.find((row) => row.label === "Asset MaturityOverride")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets",
    });
    expect(parsed.buckets.find((row) => row.label === "Component A")).toMatchObject({
      bucket: "equity",
      section: "Liabilities and Shareholders’ Equity / Capital and Reserves",
    });
    expect(parsed.buckets.find((row) => row.label === "Komponen B")).toMatchObject({
      bucket: "equity",
      section: "Liabilitas dan Ekuitas / Modal dan Cadangan",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility EIB")).toMatchObject({
      bucket: "long-term-debt",
      section: "Long-Term Borrowings from the European Investment Bank",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility ParenDeduct")).toMatchObject({
      bucket: "long-term-debt",
      section: "NON-CURRENT LIABILITIES / Long-Term Debt, Less: (Current Portion)",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility ParenPos")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "NON-CURRENT LIABILITIES / Long-Term Debt, Net of Discount (Current Portion)",
    });
  });

  it("classifies colon/unpunctuated maturity debt, equity capital, revenue sources, and contra-revenue boundaries in workbooks", async () => {
    const sheet: FinanceSheet = {
      name: "Statements",
      rows: [
        ["Account", "2024"],
        ["Current Assets", ""],
        ["Revenue Receivables", ""],
        ["Item RevRec", "45"],
        ["Long-Term Borrowings from Banks Held for Trading", ""],
        ["Series HFT", "95"],
        ["Long-Term Borrowings from Banks: Current Portion", ""],
        ["Facility ColonBank", "100"],
        ["Long-Term Borrowings from Banks Current Portion", ""],
        ["Facility UnpunctBank", "105"],
        ["Long-Term Debt Payable to Asset Holdings: Current Portion", ""],
        ["Tranche ColonPay", "110"],
        ["LONG-TERM BORROWINGS", ""],
        ["Equity Capital", ""],
        ["Component B", "200"],
        ["NON-CURRENT LIABILITIES", ""],
        ["Equity Attributable to Owners of the Parent", ""],
        ["Component ParentEq", "220"],
        ["Operating Expenses (Selling and Administrative)", ""],
        ["Component SGNA", "150"],
        ["Net Revenue (After Returns and Allowances)", ""],
        ["Product A", "500"],
        ["Revenue from Asset Management Fees", ""],
        ["Product Fee", "350"],
        ["NON-CURRENT LIABILITIES", ""],
        ["Revenue Returns", ""],
        ["Contra Item", "25"],
        ["Current Liabilities", ""],
        ["Deferred Revenue", ""],
        ["Item DefRev", "65"],
        ["Revenue Refunds Payable", ""],
        ["European Region", "100"],
        ["Refund Liabilities for Sales Returns", ""],
        ["Americas Region", "85"],
        ["CURRENT LIABILITIES", ""],
        ["Revenue from Services (Contract Liability)", ""],
        ["APAC Region", "120"],
        ["LIABILITAS LANCAR", ""],
        ["Pendapatan (Tangguhan)", ""],
        ["Wilayah A", "75"],
        ["Asset Management Revenue", ""],
        ["Fee Line A", "300"],
        ["Refunds of Asset Management Revenue", ""],
        ["Refund Line B", "40"],
        ["Net Revenue (Adjusted for Refunds on Online Sales)", ""],
        ["NetAdj Line", "500"],
        ["Refunds on Online Sales", ""],
        ["OnlineRef Line", "30"],
        ["INCOME STATEMENT", ""],
        ["Deposit Account Fee Revenue", ""],
        ["DepFee Line", "450"],
        ["Current Liabilities", ""],
        ["Customer Deposits", ""],
        ["CustDep Line", "600"],
        ["CURRENT ASSETS", ""],
        ["VAT Refunds on Export Sales", ""],
        ["VatRef Line", "500"],
        ["Export VAT Refunds on Sales", ""],
        ["ExportVat Line", "300"],
        ["Customer Refunds on Export Sales", ""],
        ["ExportRef Line", "90"],
        ["CURRENT ASSETS", ""],
        ["Refunds and Rebates on Online Sales", ""],
        ["Region West", "500"],
        ["CURRENT ASSETS", ""],
        ["Online Store Refunds on Sales", ""],
        ["Region East", "200"],
        ["CURRENT ASSETS", ""],
        ["Refunds, Allowances and Discounts on Revenue", ""],
        ["Region Comma", "500"],
        ["CURRENT ASSETS", ""],
        ["Refunds and Rebates on Sales Tax", ""],
        ["Region SalesTax", "500"],
        ["Refunds of Income Tax on Revenue", ""],
        ["Region IncTaxAsset", "250"],
        ["INCOME STATEMENT", ""],
        ["Net Revenue (After Returns and Allowances)", ""],
        ["Product TaxCheck", "800"],
        ["Refunds of Income Tax on Revenue", ""],
        ["Region IncTaxStandalone", "500"],
        ["Refunds of Gross Revenue Tax Filing Penalties", ""],
        ["Region South", "500"],
        ["Returns on Tax Filing Software Licenses (Royalty Revenue)", ""],
        ["Region North", "500"],
        ["Refunds of Sales Tax Collected on Retail Revenue", ""],
        ["Region RetailTaxRef", "500"],
        ["Tax Creditability Consulting Revenue", ""],
        ["Region Creditability", "400"],
        ["CURRENT ASSETS", ""],
        ["Refunds on Tax Filing Service Revenue", ""],
        ["Region FilingSvc", "225"],
        ["CURRENT ASSETS", ""],
        ["Refunds on Retail/Wholesale Revenue", ""],
        ["Region Slash", "500"],
        ["CURRENT ASSETS", ""],
        ["Customer’s Refunds on Revenue", ""],
        ["Region Curly", "400"],
        ["CURRENT ASSETS", ""],
        ["Refunds on Tax Preparation Revenue", ""],
        ["Region TaxPrep", "350"],
        ["CURRENT ASSETS", ""],
        ["Refunds on Tax Advisory Sales", ""],
        ["Region TaxAdv", "325"],
        ["CURRENT LIABILITIES", ""],
        ["Cost of Services Payable", ""],
        ["Region CostPay", "500"],
        ["Cost of Servicing Receivables Payable", ""],
        ["Region SvcPay", "400"],
        ["Revenue - Advance Fees", ""],
        ["Region Adv", "500"],
        ["Provision for Sales Returns", ""],
        ["Region ProvRet", "500"],
        ["Sales Returns", ""],
        ["Region PlainRet", "250"],
        ["LIABILITAS LANCAR", ""],
        ["Pendapatan dari Jasa Diterima di Muka", ""],
        ["Wilayah Utara", "500"],
        ["Pendapatan dari Jasa Pengelolaan Aset", ""],
        ["Wilayah Jasa", "500"],
        ["CURRENT ASSETS", ""],
        ["VAT Refunds on Revenue", ""],
        ["Export Region", "500"],
        ["Refunds of VAT Collected on Revenue", ""],
        ["Export VatCol", "300"],
        ["Sales Returns and Allowances", ""],
        ["Region RetAllow", "200"],
        ["NON-CURRENT ASSETS", ""],
        ["Cost of Fixed Assets", ""],
        ["Region CapCost", "600"],
        ["Cost of Acquisition of Assets", ""],
        ["Region AcqAsset", "500"],
        ["Cost of Acquiring Fixed Assets", ""],
        ["Region AcqFixed", "450"],
        ["Cost of Assets Under Construction", ""],
        ["Region AucAsset", "500"],
        ["CURRENT ASSETS", ""],
        ["Sales Returns and Allowances for Damaged Goods", ""],
        ["Region DamagedAllow", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Allowance for Sales Returns", ""],
        ["Region AllowRetLiab", "300"],
        ["CURRENT ASSETS", ""],
        ["Revenue from Collection of Receivables", ""],
        ["Region CollRec", "500"],
        ["INCOME STATEMENT", ""],
        ["Interest Revenue from Advances to Customers", ""],
        ["Region AdvCustRev", "500"],
        ["Revenue from Service Provision", ""],
        ["Region SvcProvRev", "400"],
        ["Refunds of Revenue Tax Paid at Source", ""],
        ["Region PaidAtSource", "500"],
        ["Operating Expenses (Change in Warranty Provision Balance)", ""],
        ["Region ChangeProvOpex", "500"],
        ["Operating Expenses (Warranty Provisions (US))", ""],
        ["Region NestedParenOpex", "500"],
        ["Revenue - Sales Allowances for Damaged Goods", ""],
        ["Region RevSalesAllow", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Revenue from Services Onerous Contract Provision Balance", ""],
        ["Region OnerousProvBal", "500"],
        ["Cost of Services Provision Balance", ""],
        ["Region CostProvBal", "500"],
        ["Operating Expenses (Closing Allowance for Claims)", ""],
        ["Region ClosingAllowClaims", "500"],
        ["Operating Expenses (Changes to Opening Provision Balance)", ""],
        ["Region OpeningProvAdj", "500"],
        ["CURRENT ASSETS", ""],
        ["Net Revenue (After Sales Allowances for Returns)", ""],
        ["Region NetRevAfterAllow", "500"],
        ["CURRENT ASSETS", ""],
        ["Sales Returns, Refunds, and Allowances for Damaged Goods", ""],
        ["Region OxfordAllow", "500"],
        ["INCOME STATEMENT", ""],
        ["Revenue from Insurance Provision to Policyholders", ""],
        ["Region InsProvRev", "500"],
        ["Revenue from Water Provision", ""],
        ["Region WaterProvRev", "350"],
        ["CURRENT LIABILITIES", ""],
        ["Revenue from Long-Service Leave Provision", ""],
        ["Region LeaveProvLiab", "500"],
        ["Net Revenue (After Sales Discounts; Received in Advance)", ""],
        ["Region NetRevMixedAdv", "500"],
        ["Net Revenue (To Be Earned After Advance Billing)", ""],
        ["Region NetRevAdvBilling", "500"],
        ["CURRENT ASSETS", ""],
        ["Net Revenue (After Sales Discounts, Returns and Allowances)", ""],
        ["Region NetRevCommaDed", "450"],
        ["INCOME STATEMENT", ""],
        ["Revenue from School Holiday Provision to Families", ""],
        ["Region HolidayProvRev", "400"],
        ["Net Revenue (Retail Sales After Advance Payment Discounts)", ""],
        ["Region NetRevRetailAdvDisc", "500"],
        ["CURRENT ASSETS", ""],
        ["Net Revenue (After Advance Payment Discounts)", ""],
        ["Region NetRevAdvDisc", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Revenue from Sales Warranty Provision to Be Paid", ""],
        ["Region WarrantyToBePaid", "500"],
        ["Revenue from Services Pension Benefit Provision", ""],
        ["Region PensionBenProv", "500"],
        ["Net Revenue (Adjusted for Deferred Revenue and Refunds)", ""],
        ["Region NetRevMixedDef", "500"],
        ["Net Revenue (After Discounts and Fees Payable)", ""],
        ["Region NetRevFeeMix", "450"],
        ["Net Revenue (After Discounts and Customer Advances)", ""],
        ["Region NetRevCustAdv", "420"],
        ["Net Revenue (After Discounts on Sales and Provisions)", ""],
        ["Region NetRevSalesProv", "410"],
        ["Net Revenue (After Discounts on Sales and Deposits)", ""],
        ["Region NetRevSalesDep", "405"],
        ["CURRENT ASSETS", ""],
        ["Net Revenue (After Fees on Prepaid Card Sales)", ""],
        ["Region NetRevCardFee", "500"],
        ["CURRENT ASSETS", ""],
        ["Net Revenue (After Discounts on Gift and Prepaid Cards)", ""],
        ["Region NetRevGiftCard", "500"],
        ["CURRENT ASSETS", ""],
        ["Net Revenue (After Discounts for Advance Bookings)", ""],
        ["Region NetRevBookDisc", "500"],
        ["CURRENT ASSETS", ""],
        ["Net Revenue (After Prepaid and Gift Card Discounts)", ""],
        ["Region NetRevCardPair", "500"],
        ["CURRENT ASSETS", ""],
        ["Net Revenue (After Discounts for Advance Payments)", ""],
        ["Region NetRevEarlyPay", "500"],
        ["CURRENT ASSETS", ""],
        ["Net Revenue (After Discounts on Sales and Prepaid Rent)", ""],
        ["Region NetRevSpaceMix", "500"],
        ["CURRENT ASSETS", ""],
        ["Net Revenue (After Custody Fees on Assets Under Management)", ""],
        ["Region NetRevFeeAum", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Net Revenue (After Fees on Deposit Withdrawals)", ""],
        ["Region NetRevFeeWdr", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Net Revenue (After Fees Payable on Deposit Withdrawals)", ""],
        ["Region NetRevFeeLiab", "500"],
        ["Net Revenue (After Fees for Services Deferred)", ""],
        ["Region NetRevSvcDef", "480"],
        ["Net Revenue (After Fees for Services Unearned)", ""],
        ["Region NetRevSvcUnrn", "470"],
        ["Net Revenue (After Fees for Services Payable Next Month)", ""],
        ["Region NetRevSvcDue", "460"],
        ["Net Revenue (After Fees for Services Received in Advance)", ""],
        ["Region NetRevSvcRcv", "455"],
        ["Net Revenue (After Fees for Servicing Receivables Payable)", ""],
        ["Region NetRevSrvDue", "450"],
        ["CURRENT LIABILITIES", ""],
        ["Net Revenue (After Fees for Servicing Receivables)", ""],
        ["Region NetRevSrvRec", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Net Revenue (After Discounts on Orders Placed in Advance)", ""],
        ["Region NetRevOrdAdv", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Net Revenue (After Fees for Collection of Receivables)", ""],
        ["Region NetRevColRec", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Net Revenue (After Fees for Accounts Receivable Management)", ""],
        ["Region NetRevArMgmt", "500"],
        ["INCOME STATEMENT", ""],
        ["Net Revenue (After Fees for Accounts Receivable Management)", ""],
        ["Region NetRevArPnl", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Net Revenue (After Fees for Accounts Payable Processing)", ""],
        ["Region NetRevApProc", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Net Revenue (After Fees for Acquiring Receivables)", ""],
        ["Region NetRevAcqRec", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Net Revenue (After Fees for Receivables Management Payable)", ""],
        ["Region NetRevArDue", "448"],
        ["Net Revenue (After Fees for Receivable Management Deferred)", ""],
        ["Region NetRevArDef", "447"],
        ["CURRENT LIABILITIES", ""],
        ["Net Revenue (After Fees on Rent Paid Monthly in Advance)", ""],
        ["Region NetRevMoAdv", "445"],
        ["Net Revenue (After Fees on Rent Paid a Month in Advance)", ""],
        ["Region NetRevLeadAdv", "440"],
        ["Net Revenue (After Deductions for Customer Refund Payables)", ""],
        ["Region NetRevRefBkt", "435"],
        ["Net Revenue (Setelah Potongan atas Utang Usaha)", ""],
        ["Region NetRevIdUtg", "430"],
        ["Net Revenue (After Fees on Balance of Liabilities)", ""],
        ["Region NetRevBalA", "425"],
        ["CURRENT ASSETS", ""],
        ["Net Revenue (After Deductions for Tax Receivables)", ""],
        ["Region NetRevDuesBkt", "420"],
        ["Net Revenue (Setelah Potongan atas Piutang Usaha)", ""],
        ["Region NetRevIdPiu", "415"],
        ["Net Revenue (After Fees on Balance of Receivables)", ""],
        ["Region NetRevBalB", "410"],
        ["CURRENT LIABILITIES", ""],
        ["Revenue from Collection of Receivables Payable", ""],
        ["Region CollPay", "450"],
        ["Operating Expenses (Warranty Provisions)", ""],
        ["Region WarOpex", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Operating Expenses (Warranty Provisions, Year Ending Jun)", ""],
        ["Region WarPeriod", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Operating Expenses (Closing Provision Balance)", ""],
        ["Region ClosingProvBal", "500"],
        ["NON-CURRENT LIABILITIES", ""],
        ["Operating Expenses (Closing Long-Term Warranty Provisions)", ""],
        ["Region ClosingLtProv", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Operating Expenses (Prior Year Closing Warranty Provisions)", ""],
        ["Region PriorYrClosingProv", "500"],
        ["Operating Expenses (Closing 30-Day Return Provisions)", ""],
        ["Region Closing30DayProv", "500"],
        ["Operating Expenses (Closing Cost Overrun Provisions)", ""],
        ["Region ClosingCostOverrun", "500"],
        ["Operating Expenses (Closing 31-Dec-2025 Provisions)", ""],
        ["Region ClosingDateProv", "500"],
        ["Operating Expenses (Closing at Year-End Provisions)", ""],
        ["Region ClosingAtYearEnd", "500"],
        ["Operating Expenses (Closing Costs and Warranty Provisions)", ""],
        ["Region ClosingCostsOpex", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Operating Expenses (Store Closing Costs with Provisions)", ""],
        ["Region StoreClosingOpex", "500"],
        ["INCOME STATEMENT", ""],
        ["Operating Expenses (Year Ending 31-Dec-2025 Provisions)", ""],
        ["Region DayFirstDateOpex", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Operating Expenses (Year Closing 31-Dec-2025 Provisions)", ""],
        ["Region YearClosingOpex", "500"],
        ["CURRENT LIABILITIES", ""],
        ["Cost of Custody of Assets Payable", ""],
        ["Region CustPay", "350"],
        ["Operating Expenses (Accrued)", ""],
        ["Region AccOpex", "320"],
        ["Operating Expense Provisions", ""],
        ["Region ProvOpexHead", "280"],
        ["INCOME STATEMENT", ""],
        ["Refunds of Gross Revenue Tax 2025", ""],
        ["Region TaxYearBare", "500"],
        ["Refunds of Gross Revenue Tax (2025)", ""],
        ["Region TaxYearParen", "400"],
      ],
    };
    const guarded = guardFinanceInput({ sheet });
    const parsed = await parseRatiosFigures(tenant, { figures: guarded.figuresText });
    expect(parsed.buckets.find((row) => row.label === "Item RevRec")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Revenue Receivables",
    });
    expect(parsed.buckets.find((row) => row.label === "Series HFT")).toMatchObject({
      bucket: "other-current-asset",
      section: "Current Assets / Long-Term Borrowings from Banks Held for Trading",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility ColonBank")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Long-Term Borrowings from Banks: Current Portion",
    });
    expect(parsed.buckets.find((row) => row.label === "Facility UnpunctBank")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Long-Term Borrowings from Banks Current Portion",
    });
    expect(parsed.buckets.find((row) => row.label === "Tranche ColonPay")).toMatchObject({
      bucket: "current-portion-ltd",
      section: "Long-Term Debt Payable to Asset Holdings: Current Portion",
    });
    expect(parsed.buckets.find((row) => row.label === "Component B")).toMatchObject({
      bucket: "equity",
      section: "Equity Capital",
    });
    expect(parsed.buckets.find((row) => row.label === "Component ParentEq")).toMatchObject({
      bucket: "equity",
      section: "Equity Attributable to Owners of the Parent",
    });
    expect(parsed.buckets.find((row) => row.label === "Component SGNA")).toMatchObject({
      bucket: "opex",
      section: "Operating Expenses (Selling and Administrative)",
    });
    expect(parsed.buckets.find((row) => row.label === "Product A")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Returns and Allowances)",
    });
    expect(parsed.buckets.find((row) => row.label === "Product Fee")).toMatchObject({
      bucket: "revenue",
      section: "Revenue from Asset Management Fees",
    });
    expect(parsed.buckets.find((row) => row.label === "Contra Item")).toMatchObject({
      bucket: "excluded",
      section: "Revenue Returns",
    });
    expect(parsed.buckets.find((row) => row.label === "Item DefRev")).toMatchObject({
      bucket: "current-liability",
      section: "Current Liabilities / Deferred Revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "European Region")).toMatchObject({
      bucket: "current-liability",
      section: "Current Liabilities / Revenue Refunds Payable",
    });
    expect(parsed.buckets.find((row) => row.label === "Americas Region")).toMatchObject({
      bucket: "current-liability",
      section: "Current Liabilities / Refund Liabilities for Sales Returns",
    });
    expect(parsed.buckets.find((row) => row.label === "APAC Region")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Revenue from Services (Contract Liability)",
    });
    expect(parsed.buckets.find((row) => row.label === "Wilayah A")).toMatchObject({
      bucket: "current-liability",
      section: "LIABILITAS LANCAR / Pendapatan (Tangguhan)",
    });
    expect(parsed.buckets.find((row) => row.label === "Fee Line A")).toMatchObject({
      bucket: "revenue",
      section: "Asset Management Revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Refund Line B")).toMatchObject({
      bucket: "excluded",
      section: "Refunds of Asset Management Revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "NetAdj Line")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (Adjusted for Refunds on Online Sales)",
    });
    expect(parsed.buckets.find((row) => row.label === "OnlineRef Line")).toMatchObject({
      bucket: "excluded",
      section: "Refunds on Online Sales",
    });
    expect(parsed.buckets.find((row) => row.label === "DepFee Line")).toMatchObject({
      bucket: "revenue",
      section: "INCOME STATEMENT / Deposit Account Fee Revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "CustDep Line")).toMatchObject({
      bucket: "current-liability",
      section: "Current Liabilities / Customer Deposits",
    });
    expect(parsed.buckets.find((row) => row.label === "VatRef Line")).toMatchObject({
      bucket: "other-current-asset",
      section: "CURRENT ASSETS / VAT Refunds on Export Sales",
    });
    expect(parsed.buckets.find((row) => row.label === "ExportVat Line")).toMatchObject({
      bucket: "other-current-asset",
      section: "CURRENT ASSETS / Export VAT Refunds on Sales",
    });
    expect(parsed.buckets.find((row) => row.label === "ExportRef Line")).toMatchObject({
      bucket: "excluded",
      section: "Customer Refunds on Export Sales",
    });
    expect(parsed.buckets.find((row) => row.label === "Region West")).toMatchObject({
      bucket: "excluded",
      section: "Refunds and Rebates on Online Sales",
    });
    expect(parsed.buckets.find((row) => row.label === "Region East")).toMatchObject({
      bucket: "excluded",
      section: "Online Store Refunds on Sales",
    });
    expect(parsed.buckets.find((row) => row.label === "Region Comma")).toMatchObject({
      bucket: "excluded",
      section: "Refunds, Allowances and Discounts on Revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region SalesTax")).toMatchObject({
      bucket: "other-current-asset",
      section: "CURRENT ASSETS / Refunds and Rebates on Sales Tax",
    });
    expect(parsed.buckets.find((row) => row.label === "Region IncTaxAsset")).toMatchObject({
      bucket: "other-current-asset",
      section: "CURRENT ASSETS / Refunds of Income Tax on Revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region IncTaxStandalone")).toMatchObject({
      bucket: "excluded",
    });
    expect(parsed.buckets.find((row) => row.label === "Region South")).toMatchObject({
      bucket: "excluded",
    });
    expect(parsed.buckets.find((row) => row.label === "Region North")).toMatchObject({
      bucket: "revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region RetailTaxRef")).toMatchObject({
      bucket: "excluded",
    });
    expect(parsed.buckets.find((row) => row.label === "Region Creditability")).toMatchObject({
      bucket: "revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region FilingSvc")).toMatchObject({
      bucket: "excluded",
      section: "Refunds on Tax Filing Service Revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region Slash")).toMatchObject({
      bucket: "excluded",
      section: "Refunds on Retail/Wholesale Revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region Curly")).toMatchObject({
      bucket: "excluded",
      section: "Customer’s Refunds on Revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region TaxPrep")).toMatchObject({
      bucket: "excluded",
      section: "Refunds on Tax Preparation Revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region TaxAdv")).toMatchObject({
      bucket: "excluded",
      section: "Refunds on Tax Advisory Sales",
    });
    expect(parsed.buckets.find((row) => row.label === "Region CostPay")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Cost of Services Payable",
    });
    expect(parsed.buckets.find((row) => row.label === "Region SvcPay")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Cost of Servicing Receivables Payable",
    });
    expect(parsed.buckets.find((row) => row.label === "Region Adv")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Revenue - Advance Fees",
    });
    expect(parsed.buckets.find((row) => row.label === "Region ProvRet")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Provision for Sales Returns",
    });
    expect(parsed.buckets.find((row) => row.label === "Region PlainRet")).toMatchObject({
      bucket: "excluded",
      section: "Sales Returns",
    });
    expect(parsed.buckets.find((row) => row.label === "Wilayah Utara")).toMatchObject({
      bucket: "current-liability",
      section: "LIABILITAS LANCAR / Pendapatan dari Jasa Diterima di Muka",
    });
    expect(parsed.buckets.find((row) => row.label === "Wilayah Jasa")).toMatchObject({
      bucket: "revenue",
      section: "Pendapatan dari Jasa Pengelolaan Aset",
    });
    expect(parsed.buckets.find((row) => row.label === "Export Region")).toMatchObject({
      bucket: "other-current-asset",
      section: "CURRENT ASSETS / VAT Refunds on Revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Export VatCol")).toMatchObject({
      bucket: "other-current-asset",
      section: "CURRENT ASSETS / Refunds of VAT Collected on Revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region RetAllow")).toMatchObject({
      bucket: "excluded",
      section: "Sales Returns and Allowances",
    });
    expect(parsed.buckets.find((row) => row.label === "Region CapCost")).toMatchObject({
      bucket: "other-noncurrent-asset",
      section: "NON-CURRENT ASSETS / Cost of Fixed Assets",
    });
    expect(parsed.buckets.find((row) => row.label === "Region AcqAsset")).toMatchObject({
      bucket: "other-noncurrent-asset",
      section: "NON-CURRENT ASSETS / Cost of Acquisition of Assets",
    });
    expect(parsed.buckets.find((row) => row.label === "Region AcqFixed")).toMatchObject({
      bucket: "other-noncurrent-asset",
      section: "NON-CURRENT ASSETS / Cost of Acquiring Fixed Assets",
    });
    expect(parsed.buckets.find((row) => row.label === "Region AucAsset")).toMatchObject({
      bucket: "other-noncurrent-asset",
      section: "NON-CURRENT ASSETS / Cost of Assets Under Construction",
    });
    expect(parsed.buckets.find((row) => row.label === "Region DamagedAllow")).toMatchObject({
      bucket: "excluded",
      section: "Sales Returns and Allowances for Damaged Goods",
    });
    expect(parsed.buckets.find((row) => row.label === "Region AllowRetLiab")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Allowance for Sales Returns",
    });
    expect(parsed.buckets.find((row) => row.label === "Region CollRec")).toMatchObject({
      bucket: "revenue",
      section: "Revenue from Collection of Receivables",
    });
    expect(parsed.buckets.find((row) => row.label === "Region AdvCustRev")).toMatchObject({
      bucket: "revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region SvcProvRev")).toMatchObject({
      bucket: "revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region PaidAtSource")).toMatchObject({
      bucket: "excluded",
    });
    expect(parsed.buckets.find((row) => row.label === "Region ChangeProvOpex")).toMatchObject({
      bucket: "opex",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NestedParenOpex")).toMatchObject({
      bucket: "opex",
    });
    expect(parsed.buckets.find((row) => row.label === "Region RevSalesAllow")).toMatchObject({
      bucket: "excluded",
    });
    expect(parsed.buckets.find((row) => row.label === "Region OnerousProvBal")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Revenue from Services Onerous Contract Provision Balance",
    });
    expect(parsed.buckets.find((row) => row.label === "Region CostProvBal")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Cost of Services Provision Balance",
    });
    expect(parsed.buckets.find((row) => row.label === "Region ClosingAllowClaims")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Operating Expenses (Closing Allowance for Claims)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region OpeningProvAdj")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Operating Expenses (Changes to Opening Provision Balance)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevAfterAllow")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Sales Allowances for Returns)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region OxfordAllow")).toMatchObject({
      bucket: "excluded",
      section: "Sales Returns, Refunds, and Allowances for Damaged Goods",
    });
    expect(parsed.buckets.find((row) => row.label === "Region InsProvRev")).toMatchObject({
      bucket: "revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region WaterProvRev")).toMatchObject({
      bucket: "revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region LeaveProvLiab")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Revenue from Long-Service Leave Provision",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevMixedAdv")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Sales Discounts; Received in Advance)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevAdvBilling")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (To Be Earned After Advance Billing)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevCommaDed")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Sales Discounts, Returns and Allowances)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region HolidayProvRev")).toMatchObject({
      bucket: "revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevRetailAdvDisc")).toMatchObject({
      bucket: "revenue",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevAdvDisc")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Advance Payment Discounts)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region WarrantyToBePaid")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Revenue from Sales Warranty Provision to Be Paid",
    });
    expect(parsed.buckets.find((row) => row.label === "Region PensionBenProv")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Revenue from Services Pension Benefit Provision",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevMixedDef")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (Adjusted for Deferred Revenue and Refunds)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevFeeMix")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Discounts and Fees Payable)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevCustAdv")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Discounts and Customer Advances)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevSalesProv")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Discounts on Sales and Provisions)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevSalesDep")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Discounts on Sales and Deposits)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevCardFee")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Fees on Prepaid Card Sales)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevGiftCard")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Discounts on Gift and Prepaid Cards)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevBookDisc")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Discounts for Advance Bookings)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevCardPair")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Prepaid and Gift Card Discounts)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevEarlyPay")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Discounts for Advance Payments)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevSpaceMix")).toMatchObject({
      bucket: "other-current-asset",
      section: "CURRENT ASSETS / Net Revenue (After Discounts on Sales and Prepaid Rent)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevFeeAum")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Custody Fees on Assets Under Management)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevFeeWdr")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Fees on Deposit Withdrawals)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevFeeLiab")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Fees Payable on Deposit Withdrawals)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevSvcDef")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Fees for Services Deferred)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevSvcUnrn")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Fees for Services Unearned)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevSvcDue")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Fees for Services Payable Next Month)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevSvcRcv")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Fees for Services Received in Advance)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevSrvDue")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Fees for Servicing Receivables Payable)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevSrvRec")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Fees for Servicing Receivables)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevOrdAdv")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Discounts on Orders Placed in Advance)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevColRec")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Fees for Collection of Receivables)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevArMgmt")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Fees for Accounts Receivable Management)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevArPnl")).toMatchObject({
      bucket: "revenue",
      section: "INCOME STATEMENT / Net Revenue (After Fees for Accounts Receivable Management)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevApProc")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Fees for Accounts Payable Processing)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevAcqRec")).toMatchObject({
      bucket: "revenue",
      section: "Net Revenue (After Fees for Acquiring Receivables)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevArDue")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Fees for Receivables Management Payable)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevArDef")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Fees for Receivable Management Deferred)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevMoAdv")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Fees on Rent Paid Monthly in Advance)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevLeadAdv")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Fees on Rent Paid a Month in Advance)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevRefBkt")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Deductions for Customer Refund Payables)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevIdUtg")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (Setelah Potongan atas Utang Usaha)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevBalA")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Net Revenue (After Fees on Balance of Liabilities)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevDuesBkt")).toMatchObject({
      bucket: "other-current-asset",
      section: "CURRENT ASSETS / Net Revenue (After Deductions for Tax Receivables)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevIdPiu")).toMatchObject({
      bucket: "other-current-asset",
      section: "CURRENT ASSETS / Net Revenue (Setelah Potongan atas Piutang Usaha)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region NetRevBalB")).toMatchObject({
      bucket: "other-current-asset",
      section: "CURRENT ASSETS / Net Revenue (After Fees on Balance of Receivables)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region CollPay")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Revenue from Collection of Receivables Payable",
    });
    expect(parsed.buckets.find((row) => row.label === "Region WarOpex")).toMatchObject({
      bucket: "opex",
      section: "Operating Expenses (Warranty Provisions)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region WarPeriod")).toMatchObject({
      bucket: "opex",
      section: "Operating Expenses (Warranty Provisions, Year Ending Jun)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region ClosingProvBal")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Operating Expenses (Closing Provision Balance)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region ClosingLtProv")).toMatchObject({
      bucket: "other-noncurrent-liability",
      section: "NON-CURRENT LIABILITIES / Operating Expenses (Closing Long-Term Warranty Provisions)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region PriorYrClosingProv")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Operating Expenses (Prior Year Closing Warranty Provisions)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region Closing30DayProv")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Operating Expenses (Closing 30-Day Return Provisions)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region ClosingCostOverrun")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Operating Expenses (Closing Cost Overrun Provisions)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region ClosingDateProv")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Operating Expenses (Closing 31-Dec-2025 Provisions)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region ClosingAtYearEnd")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Operating Expenses (Closing at Year-End Provisions)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region ClosingCostsOpex")).toMatchObject({
      bucket: "opex",
      section: "Operating Expenses (Closing Costs and Warranty Provisions)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region StoreClosingOpex")).toMatchObject({
      bucket: "opex",
      section: "Operating Expenses (Store Closing Costs with Provisions)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region DayFirstDateOpex")).toMatchObject({
      bucket: "opex",
    });
    expect(parsed.buckets.find((row) => row.label === "Region YearClosingOpex")).toMatchObject({
      bucket: "opex",
      section: "Operating Expenses (Year Closing 31-Dec-2025 Provisions)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region CustPay")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Cost of Custody of Assets Payable",
    });
    expect(parsed.buckets.find((row) => row.label === "Region AccOpex")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Operating Expenses (Accrued)",
    });
    expect(parsed.buckets.find((row) => row.label === "Region ProvOpexHead")).toMatchObject({
      bucket: "current-liability",
      section: "CURRENT LIABILITIES / Operating Expense Provisions",
    });
    expect(parsed.buckets.find((row) => row.label === "Region TaxYearBare")).toMatchObject({
      bucket: "excluded",
    });
    expect(parsed.buckets.find((row) => row.label === "Region TaxYearParen")).toMatchObject({
      bucket: "excluded",
    });
  });

  it("reads Reporting currency declarations on bare ratio figures and prefers reporting over functional currency", async () => {
    const parsed = await parseRatiosFigures(tenant, {
      figures: "Reporting currency: EUR\nCurrent assets (Jan): 300\nCurrent liabilities (Jan): 100",
    });
    expect(parsed.items.every((item) => item.currency === "EUR")).toBe(true);

    const functionalBeforeReporting = await parseRatiosFigures(tenant, {
      figures:
        "Functional currency: EUR\nReporting currency: USD\nCurrent assets (Jan): 300\nCurrent liabilities (Jan): 100",
    });
    expect(functionalBeforeReporting.items.every((item) => item.currency === "USD")).toBe(true);

    const loneFunctional = await parseRatiosFigures(tenant, {
      figures: "Functional currency: EUR\nCurrent assets (Jan): 300\nCurrent liabilities (Jan): 100",
    });
    expect(loneFunctional.items.every((item) => item.currency === "EUR")).toBe(true);

    const parsedId = await parseRatiosFigures(tenant, {
      figures: "Mata uang pelaporan: IDR\nAset lancar (2024): 300\nLiabilitas lancar (2024): 100",
    });
    expect(parsedId.items.every((item) => item.currency === "IDR")).toBe(true);
  });
});
