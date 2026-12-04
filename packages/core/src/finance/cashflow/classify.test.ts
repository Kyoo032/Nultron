import { describe, expect, it } from "vitest";
import { classifyCashflowLabel, lowConfidenceCategories } from "./classify";
import { CASHFLOW_CONFIRM_BELOW } from "./types";

describe("the café's own rows", () => {
  const under = (label: string, section: string) => classifyCashflowLabel(label, { section });

  it("puts the goods and the packaging on the variable side", () => {
    expect(under("Pembelian bahan baku", "KAS KELUAR")).toMatchObject({ kind: "outflow", behaviour: "variable" });
    expect(under("Perlengkapan & kemasan", "KAS KELUAR")).toMatchObject({ kind: "outflow", behaviour: "variable" });
  });

  it("holds the overhaul out as a single event", () => {
    expect(under("Perawatan mesin (overhaul)", "KAS KELUAR")).toMatchObject({ behaviour: "oneOff" });
  });

  it("names the fixed rows and the slice each belongs to", () => {
    expect(under("Sewa tempat", "KAS KELUAR")).toMatchObject({ behaviour: "fixed", role: "rent" });
    expect(under("Gaji & upah", "KAS KELUAR")).toMatchObject({ behaviour: "fixed", role: "payroll" });
    expect(under("Pemasaran & promosi", "KAS KELUAR")).toMatchObject({ behaviour: "fixed", role: "marketing" });
    expect(under("Listrik & air", "KAS KELUAR")).toMatchObject({ behaviour: "fixed", role: "utilities" });
  });

  it("reads the section heading for the side", () => {
    expect(under("Penjualan tunai", "KAS MASUK").kind).toBe("inflow");
    expect(under("Pendapatan katering", "KAS MASUK").kind).toBe("inflow");
  });

  it("asks about a row no rule recognises rather than deciding quietly", () => {
    const row = under("Pajak & retribusi", "KAS KELUAR");
    expect(row.behaviour).toBe("fixed");
    expect(row.confidence).toBeLessThan(CASHFLOW_CONFIRM_BELOW);
    expect(lowConfidenceCategories([row], CASHFLOW_CONFIRM_BELOW)).toHaveLength(1);
  });
});

describe("a bank export with no sections", () => {
  it("reads the side from the sign, because that is the only evidence there is", () => {
    expect(classifyCashflowLabel("Professional services", { amount: 18_000 }).kind).toBe("inflow");
    expect(classifyCashflowLabel("Professional services", { amount: -18_000 }).kind).toBe("outflow");
  });

  it("keeps a funding round out of trade whatever the sign says", () => {
    expect(classifyCashflowLabel("Financing", { amount: 2_500_000 }).kind).toBe("financing");
  });

  it("defers to the amount sign when a section heading names both directions", () => {
    for (const section of [
      "Receipts and Disbursements",
      "RECEIPTS AND DISBURSEMENTS",
      "Cash In and Out",
      "Cash In / Cash Out",
      "Kas Masuk dan Keluar",
      "Pemasukan dan Pengeluaran",
    ]) {
      expect(classifyCashflowLabel("Office renovation", { section, amount: -1_200 })).toMatchObject({
        kind: "outflow",
        behaviour: "oneOff",
      });
      expect(classifyCashflowLabel("Sales", { section, amount: 2_000 })).toMatchObject({
        kind: "inflow",
      });
    }
    expect(
      classifyCashflowLabel("Office renovation", { section: "RECEIPTS AND DISBURSEMENTS / Cash Out", amount: 1_200 }),
    ).toMatchObject({
      kind: "outflow",
      behaviour: "oneOff",
    });
    expect(classifyCashflowLabel("Corporate tax", { section: "CASH OUT / Income Tax" })).toMatchObject({
      kind: "outflow",
    });
    expect(classifyCashflowLabel("Corporate tax", { section: "CASH IN/CASH OUT / Cash Out" })).toMatchObject({
      kind: "outflow",
    });
    expect(classifyCashflowLabel("Office renovation", { section: "CASH IN/CASH OUT", amount: -1_200 })).toMatchObject({
      kind: "outflow",
      behaviour: "oneOff",
    });
    expect(classifyCashflowLabel("Sales commissions", { section: "CASH OUT / Revenue Sharing", amount: -200 })).toMatchObject({
      kind: "outflow",
      behaviour: "variable",
    });
    expect(classifyCashflowLabel("Grants received")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("Client invoices collected")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("Sales invoices paid")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("Sales invoices paid by customers")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("Customer payments via Stripe")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("Customer payments net of fees")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("Customer payments net of processing fees")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("Customer payments after hours - processing fees")).toMatchObject({ kind: "outflow" });
    expect(classifyCashflowLabel("Sales invoice processing fees paid")).toMatchObject({ kind: "outflow" });
    expect(classifyCashflowLabel("Sales invoice processing fees")).toMatchObject({ kind: "outflow" });
    expect(classifyCashflowLabel("Service fees received")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("Service fees")).toMatchObject({ kind: "outflow" });
    expect(classifyCashflowLabel("Subscription fees received")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("Subscription fees")).toMatchObject({ kind: "outflow" });
    expect(classifyCashflowLabel("Supplier invoices paid")).toMatchObject({ kind: "outflow" });
    expect(classifyCashflowLabel("Sales tax collected")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("VAT collected")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("PPN collected")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("VAT payments received")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("GST payments collected")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("Tax payments received")).toMatchObject({ kind: "inflow" });
    expect(classifyCashflowLabel("VAT payments")).toMatchObject({ kind: "outflow" });
    expect(classifyCashflowLabel("VAT payments paid")).toMatchObject({ kind: "outflow" });
    expect(classifyCashflowLabel("Sales tax paid")).toMatchObject({ kind: "outflow" });
    expect(classifyCashflowLabel("Sales VAT paid")).toMatchObject({ kind: "outflow" });
    expect(classifyCashflowLabel("Sales tax")).toMatchObject({ kind: "outflow" });
    expect(classifyCashflowLabel("Customer refund", { section: "Cash Out / Revenue Refunds" })).toMatchObject({
      kind: "outflow",
    });
    expect(classifyCashflowLabel("Shopify", { section: "CASH IN AND OUT / Income" })).toMatchObject({ kind: "inflow" });
  });
});
