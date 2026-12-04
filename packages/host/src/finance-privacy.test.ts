import { describe, expect, it, vi } from "vitest";
import {
  computeFinance,
  lineItemsFromRows,
  readFiguresText,
  readRatioRows,
  readRegister,
  registerTable,
  type FinanceSheet,
  type LineItem,
} from "@agentforge/core/finance";
import { financePromptBlock } from "./finance-brief-build";
import {
  EMPTY_FINANCE_PII,
  FINANCE_PII_SAMPLE_MAX,
  guardFinanceInput,
  mergeFinancePii,
  redactFinanceRows,
  redactFinanceSheets,
  restoreFinanceAmounts,
} from "./finance-privacy";

/**
 * A deliberately over-eager masker, off unless a test turns it on. It eats an accounting negative
 * exactly the way the phone pattern used to — `(23.960.000.000)` out, `[phone])` in, and a hit
 * claimed for the figure it just destroyed — so the guard's safety net is tested against the real
 * failure rather than against a description of it.
 */
const overEager = vi.hoisted(() => ({ on: false }));

vi.mock("@agentforge/core/finance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@agentforge/core/finance")>();
  return {
    ...actual,
    scanFinanceTablePii: (input: { rows: string[][] }) => {
      const scanned = actual.scanFinanceTablePii(input);
      if (!overEager.on || !("rows" in input)) {
        return scanned;
      }
      const eaten: Array<{ row: number; column: number }> = [];
      const redacted = scanned.redacted.map((row, rowIndex) =>
        row.map((cell, column) => {
          if (!cell.startsWith("(")) {
            return cell;
          }
          eaten.push({ row: rowIndex, column });
          return "[phone])";
        }),
      );
      const hits = eaten.map(({ row, column }) => ({
        kind: "phone" as const,
        cell: { row, column, header: "" },
        preview: "[phone])",
      }));
      return { hits: [...scanned.hits, ...hits], redacted };
    },
  };
});

/** Invented people, invented numbers. `99` is the province code the scanner reserves for fixtures. */
const PAYROLL: FinanceSheet = {
  name: "Gaji Januari",
  rows: [
    ["Nama Karyawan", "NIK", "No. Rekening", "No. HP", "Email", "Gaji Pokok", "Total Gaji"],
    [
      "Budi Santoso",
      "3273010101900001",
      "1234567890",
      "081234567890",
      "budi@contoh.co.id",
      "8500000",
      "10000000",
    ],
    [
      "Siti Aminah",
      "9901011505880042",
      "0987654321",
      "0812-9876-5432",
      "siti@contoh.co.id",
      "12000000",
      "14000000",
    ],
  ],
};

const RAW = [
  "Budi Santoso",
  "Siti Aminah",
  "3273010101900001",
  "9901011505880042",
  "1234567890",
  "0987654321",
  "081234567890",
  "budi@contoh.co.id",
  "siti@contoh.co.id",
];

function leaked(value: string): string[] {
  return RAW.filter((secret) => value.includes(secret));
}

describe("guardFinanceInput(sheet)", () => {
  it("answers figures text written from the redacted rows, not the originals", () => {
    const guarded = guardFinanceInput({ sheet: PAYROLL });
    expect(leaked(guarded.figuresText)).toEqual([]);
    expect(guarded.figuresText).toContain("Karyawan 1");
    expect(guarded.figuresText).toContain("Karyawan 2");
  });

  it("keeps every salary figure exactly as the sheet wrote it", () => {
    const { figuresText, sheet } = guardFinanceInput({ sheet: PAYROLL });
    expect(sheet.rows[1]?.slice(5)).toEqual(["8500000", "10000000"]);
    expect(sheet.rows[2]?.slice(5)).toEqual(["12000000", "14000000"]);
    expect(sheet.name).toBe("Gaji Januari");
    // Redaction also fixes which column reads as the amount: before it, the NIK, the account number
    // and the phone were all "numeric" columns competing with the salary for the value slot.
    expect(figuresText).toBe(["Sheet: Gaji Januari", "Karyawan 1: 10000000", "Karyawan 2: 14000000"].join("\n"));
  });

  it("summarises what it hid without repeating any of it", () => {
    const { pii } = guardFinanceInput({ sheet: PAYROLL });
    expect(pii.count).toBe(10);
    expect([...pii.kinds].sort()).toEqual(["account", "email", "name", "nik", "phone"]);
    expect(pii.samples.length).toBeLessThanOrEqual(FINANCE_PII_SAMPLE_MAX);
    expect(leaked(pii.samples.join(" "))).toEqual([]);
  });

  it("does not mutate the sheet it was given", () => {
    const before = JSON.stringify(PAYROLL);
    guardFinanceInput({ sheet: PAYROLL });
    expect(JSON.stringify(PAYROLL)).toBe(before);
  });
});

/**
 * The shape a real payroll file has: a reimbursement list under the payroll run, with its own header
 * and its own columns. Column 3 is the tax number above and the reimbursement amount below, which is
 * exactly the cell the old first-row-only classifier masked as `[npwp]`.
 */
const TWO_BLOCKS: FinanceSheet = {
  name: "Gaji Oktober",
  rows: [
    ["No", "Nama Karyawan", "NPWP", "Gaji Pokok", "Gaji Bersih"],
    ["1", "Dewi Anggraini", "09.999.888.7-999.001", "8500000", "9775000"],
    ["2", "Andi Kurniawan", "09.999.888.7-999.004", "9250000", "10637500"],
    ["", "TOTAL GAJI", "", "17750000", "20412500"],
    ["Reimbursement Oktober", "", "", "", ""],
    ["No", "Nama Karyawan", "Keterangan", "Jumlah", ""],
    ["1", "Dewi Anggraini", "Perjalanan dinas", "1250000", ""],
    ["2", "Andi Kurniawan", "Perlengkapan gudang", "2480000", ""],
    ["", "TOTAL REIMBURSEMENT", "", "3730000", ""],
  ],
};

describe("guardFinanceInput(sheet) reads each block on its own header", () => {
  it("keeps the second block's amounts instead of masking them as the first block's tax column", () => {
    const { figuresText, sheet } = guardFinanceInput({ sheet: TWO_BLOCKS });
    expect(sheet.rows[6]).toEqual(["1", "Karyawan 1", "Perjalanan dinas", "1250000", ""]);
    expect(sheet.rows[7]?.[3]).toBe("2480000");
    // Both blocks are about the same two people, so the reimbursement is a payment ON their row
    // rather than two more rows: `+` says it adds to what each of them was actually paid.
    expect(figuresText).toContain("+Reimbursement Oktober=1250000");
    expect(figuresText).toContain("+Reimbursement Oktober=2480000");
  });

  it("leaves both header rows and every total label as written", () => {
    const { sheet, figuresText } = guardFinanceInput({ sheet: TWO_BLOCKS });
    expect(sheet.rows[0]).toEqual(TWO_BLOCKS.rows[0]);
    expect(sheet.rows[5]).toEqual(TWO_BLOCKS.rows[5]);
    expect(figuresText).toContain("TOTAL GAJI: 20412500");
    expect(figuresText).toContain("TOTAL REIMBURSEMENT: 3730000");
  });

  it("gives a person who reappears further down the sheet the same pseudonym", () => {
    const { sheet, pii } = guardFinanceInput({ sheet: TWO_BLOCKS });
    expect(sheet.rows.map((row) => row[1])).toEqual([
      "Nama Karyawan",
      "Karyawan 1",
      "Karyawan 2",
      "TOTAL GAJI",
      "",
      "Nama Karyawan",
      "Karyawan 1",
      "Karyawan 2",
      "TOTAL REIMBURSEMENT",
    ]);
    expect([...pii.kinds].sort()).toEqual(["name", "npwp"]);
    for (const secret of ["Dewi Anggraini", "Andi Kurniawan", "09.999.888.7-999.001", "09.999.888.7-999.004"]) {
      expect({ secret, leaked: JSON.stringify(sheet.rows).includes(secret) }).toEqual({ secret, leaked: false });
    }
  });

  it("drops no column of a register, so there is nothing left to warn about", () => {
    const { warnings, figuresText } = guardFinanceInput({ sheet: TWO_BLOCKS });
    // `Gaji Pokok` used to be dropped on the floor beside `Gaji Bersih`; both are on the row now.
    expect(warnings).toEqual([]);
    expect(figuresText).toContain("Gaji Pokok=8500000");
    expect(figuresText).toContain("Gaji Bersih=9775000");
    // The tax number is still redacted rather than carried out as one of the row's figures.
    expect(figuresText).not.toContain("NPWP=");
  });

  it("reports no warnings for a sheet the reader kept whole", () => {
    const { warnings } = guardFinanceInput({
      sheet: { name: "Ringkas", rows: [["Label", "2024"], ["Pendapatan", "1250000000"], ["HPP", "730000000"]] },
    });
    expect(warnings).toEqual([]);
  });
});

describe("guardFinanceInput(figuresText)", () => {
  it("redacts a pasted payroll block and leaves the amounts", () => {
    const guarded = guardFinanceInput({
      figuresText: "Nama: Budi Santoso\nNIK: 3273010101900001\nGaji Januari: 8500000",
    });
    expect(guarded.figuresText).toBe("Nama: [name]\nNIK: [nik]\nGaji Januari: 8500000");
    expect(guarded.pii.count).toBe(2);
  });

  it("reports nothing for a clean block of figures", () => {
    const guarded = guardFinanceInput({ figuresText: "Pendapatan 2024: 1.250.000.000\nCOGS 2024: 730.000.000" });
    expect(guarded.pii).toEqual(EMPTY_FINANCE_PII);
    expect(guarded.figuresText).toContain("1.250.000.000");
  });
});

describe("guardFinanceInput(lineItems)", () => {
  const items: LineItem[] = [
    { label: "Gaji (081234567890)", period: "Jan 2025", amount: 8500000, currency: "IDR", category: "opex" },
    { label: "Pendapatan", period: "2025", amount: 1250000000, currency: "IDR", category: "revenue" },
  ];

  it("redacts labels and never an amount", () => {
    const guarded = guardFinanceInput({ lineItems: items });
    expect(guarded.lineItems[0]?.label).toBe("Gaji ([phone])");
    expect(guarded.lineItems.map((item) => item.amount)).toEqual([8500000, 1250000000]);
    expect(guarded.pii.kinds).toEqual(["phone"]);
  });
});

describe("summaries and previews", () => {
  it("merges two guarded inputs into one count", () => {
    const left = { count: 2, kinds: ["nik" as const], samples: ["[nik]"] };
    const right = { count: 3, kinds: ["name" as const], samples: ["Karyawan 1"] };
    expect(mergeFinancePii(left, right)).toEqual({
      count: 5,
      kinds: ["nik", "name"],
      samples: ["[nik]", "Karyawan 1"],
    });
    expect(mergeFinancePii(left, EMPTY_FINANCE_PII)).toBe(left);
    expect(mergeFinancePii(EMPTY_FINANCE_PII, right)).toBe(right);
  });

  it("redacts preview rows and every sheet in the picker", () => {
    expect(leaked(JSON.stringify(redactFinanceRows(PAYROLL.rows)))).toEqual([]);
    expect(leaked(JSON.stringify(redactFinanceSheets([PAYROLL])))).toEqual([]);
    expect(redactFinanceSheets([PAYROLL])[0]?.name).toBe("Gaji Januari");
  });
});

/**
 * The safety net. F: 2024 cost of sales, written `(23.960.000.000)` under a column headed `2024`,
 * reached the parser as `[phone])` and every ratio built on it was wrong. The pattern that did it is
 * fixed; this is the rule that makes the next one survivable — a figure that goes missing between
 * the sheet and its redacted copy is put back, in any column nobody named as an identifier.
 */
const RATIOS: FinanceSheet = {
  name: "Laba Rugi",
  rows: [
    ["Keterangan", "2024", "2023"],
    ["Pendapatan", "31.240.000.000", "26.180.000.000"],
    ["Harga Pokok Penjualan", "(23.960.000.000)", "(4.025.000.000)"],
  ],
};

describe("restoreFinanceAmounts", () => {
  it("puts back every cell whose figure did not survive redaction", () => {
    const eaten = RATIOS.rows.map((row) => row.map((cell) => (cell.startsWith("(") ? "[phone])" : cell)));
    const healed = restoreFinanceAmounts(RATIOS.rows, eaten);
    expect(healed.rows[2]).toEqual(["Harga Pokok Penjualan", "(23.960.000.000)", "(4.025.000.000)"]);
    expect(healed.restored).toEqual([
      { row: 2, column: 1 },
      { row: 2, column: 2 },
    ]);
  });

  it("leaves an identifying column redacted, whether or not its cells read as figures", () => {
    const rows = [
      ["Nama", "NIK", "No. Rekening", "2024"],
      ["Budi Santoso", "3273010101900001", "1234567890", "1250000000"],
    ];
    const redacted = [
      ["Nama", "NIK", "No. Rekening", "2024"],
      ["Karyawan 1", "[nik]", "[account]", "1250000000"],
    ];
    const healed = restoreFinanceAmounts(rows, redacted);
    expect(healed.rows).toEqual(redacted);
    expect(healed.restored).toEqual([]);
  });

  it("restores nothing when the figure is the same number written another way", () => {
    const rows = [
      ["Label", "2024"],
      ["Kas", "Rp 1.250.000"],
    ];
    const healed = restoreFinanceAmounts(rows, [
      ["Label", "2024"],
      ["Kas", "1250000"],
    ]);
    expect(healed.restored).toEqual([]);
  });
});

describe("guardFinanceInput heals a masker that eats figures", () => {
  it("restores the figures, warns with a count, and never repeats the value", () => {
    overEager.on = true;
    try {
      const guarded = guardFinanceInput({ sheet: RATIOS });
      expect(guarded.sheet.rows[2]).toEqual(["Harga Pokok Penjualan", "(23.960.000.000)", "(4.025.000.000)"]);
      expect(guarded.figuresText).toContain("23960000000");
      expect(guarded.figuresText).not.toContain("[phone]");
      const restored = guarded.warnings.filter((warning) => warning.code === "pii_amount_restored");
      expect(restored).toHaveLength(1);
      expect(restored[0]?.detail).toEqual(["2 cells"]);
      expect(JSON.stringify(restored)).not.toContain("23.960");
      // The scanner claimed two identifiers it did not get to keep, so neither is counted.
      expect(guarded.pii).toEqual(EMPTY_FINANCE_PII);
    } finally {
      overEager.on = false;
    }
  });

  it("warns about nothing when redaction kept every figure", () => {
    const guarded = guardFinanceInput({ sheet: RATIOS });
    expect(guarded.warnings.map((warning) => warning.code)).not.toContain("pii_amount_restored");
    expect(guarded.figuresText).toContain("23960000000");
  });
});

describe("there is no way to turn the guard off", () => {
  it("takes no options at all", () => {
    // The signature is the proof: no flag, no settings read, no `injectionGuardBypass` path.
    expect(guardFinanceInput.length).toBe(1);
    expect(guardFinanceInput({ figuresText: "NIK: 3273010101900001" }).figuresText).toBe("NIK: [nik]");
  });
});

describe("restoreFinanceAmounts PII safety", () => {
  it("never restores a masked identifier while still restoring a genuine bracketed figure", () => {
    const nikRows = [["Employee A", "3273011508950001"]];
    const nikMasked = [["Employee A", "[nik]"]];
    const nikRestored = restoreFinanceAmounts(nikRows, nikMasked);
    expect(nikRestored.rows).toEqual(nikMasked);
    expect(nikRestored.restored).toEqual([]);

    const figureRows = [["Revenue", "(23.960.000.000)"]];
    const figureMasked = [["Revenue", "[phone])"]];
    const figureRestored = restoreFinanceAmounts(figureRows, figureMasked);
    expect(figureRestored.rows).toEqual(figureRows);
    expect(figureRestored.restored).toEqual([{ row: 0, column: 1 }]);
  });

  it("preserves and restores signed space-grouped amounts under Actual/Budget columns while never restoring real phones or cards", () => {
    const actualSheet: FinanceSheet = {
      name: "Actuals",
      rows: [
        ["Item", "Actual"],
        ["Sales", "+23 960 123 456"],
        ["COGS", "+12 345 678 901"],
      ],
    };
    const guarded = guardFinanceInput({ sheet: actualSheet });
    expect(guarded.sheet.rows).toEqual(actualSheet.rows);
    expect(guarded.figuresText).toContain("23960123456");
    expect(guarded.figuresText).toContain("12345678901");
    expect(guarded.figuresText).not.toContain("[phone]");
    expect(guarded.pii).toEqual(EMPTY_FINANCE_PII);

    const budgetActualSheet: FinanceSheet = {
      name: "Budget vs Actual",
      rows: [
        ["Item", "Budget", "Actual"],
        ["Sales", "+20 000 000 000", "+23 960 123 456"],
      ],
    };
    const guardedWide = guardFinanceInput({ sheet: budgetActualSheet });
    expect(guardedWide.sheet.rows).toEqual(budgetActualSheet.rows);
    expect(guardedWide.figuresText).toContain("23960123456");
    expect(guardedWide.pii).toEqual(EMPTY_FINANCE_PII);

    // If an over-eager phone masker eats a signed amount under Actual, restoreFinanceAmounts puts it back,
    // while leaving a phone under Notes or an identifier row/card permanently masked.
    const mixedBefore = [
      ["Item", "Actual", "Notes"],
      ["Sales", "+23 960 123 456", "+62 812 345 678"],
      ["Balance inquiry phone", "+1 234 567 890", "+1 234 567 890"],
      ["Card", "378 282 246 310 005", "378 282 246 310 005"],
    ];
    const mixedMasked = [
      ["Item", "Actual", "Notes"],
      ["Sales", "[phone]", "[phone]"],
      ["Balance inquiry phone", "[phone]", "[phone]"],
      ["Card", "[card]", "[card]"],
    ];
    const healed = restoreFinanceAmounts(mixedBefore, mixedMasked);
    expect(healed.rows).toEqual([
      ["Item", "Actual", "Notes"],
      ["Sales", "+23 960 123 456", "[phone]"],
      ["Balance inquiry phone", "[phone]", "[phone]"],
      ["Card", "[card]", "[card]"],
    ]);
    expect(healed.restored).toEqual([{ row: 1, column: 1 }]);
  });

  it("preserves Beban Telepon & Expense Name while masking Payroll Employee and non-financial phones before narrowLines", () => {
    const phoneExpenseSheet: FinanceSheet = {
      name: "P&L",
      rows: [
        ["Keterangan", "2024", "2023"],
        ["Beban Telepon", "+1 234 567 890", "+1 345 678 901"],
        ["Balance inquiry phone", "+1 234 567 890", "+1 345 678 901"],
      ],
    };
    const guardedPnl = guardFinanceInput({ sheet: phoneExpenseSheet });
    expect(guardedPnl.sheet.rows[1]).toEqual(["Beban Telepon", "+1 234 567 890", "+1 345 678 901"]);
    expect(guardedPnl.sheet.rows[2]).toEqual(["Balance inquiry phone", "[phone]", "[phone]"]);
    expect(guardedPnl.figuresText).toContain("Beban Telepon");
    expect(guardedPnl.figuresText).toContain("1234567890");
    expect(guardedPnl.figuresText).toContain("1345678901");

    const expenseNameSheet: FinanceSheet = {
      name: "Opex",
      rows: [
        ["Expense Name", "Amount"],
        ["Rent", "5000000"],
      ],
    };
    const guardedExpense = guardFinanceInput({ sheet: expenseNameSheet });
    expect(guardedExpense.figuresText).toContain("Rent: 5000000");
    expect(guardedExpense.figuresText).not.toContain("Karyawan");

    const payrollEmployeeSheet: FinanceSheet = {
      name: "Payroll",
      rows: [
        ["Payroll Employee", "Actual"],
        ["Budi Santoso", "8500000"],
      ],
    };
    const guardedPayroll = guardFinanceInput({ sheet: payrollEmployeeSheet });
    expect(guardedPayroll.figuresText).toContain("Karyawan 1: 8500000");
    expect(guardedPayroll.figuresText).not.toContain("Budi Santoso");

    const vendorPhoneSheet: FinanceSheet = {
      name: "Contacts",
      rows: [
        ["Item", "Actual"],
        ["Operating Expenses", ""],
        ["Vendor A", "+62 812 345 678"],
      ],
    };
    const guardedVendor = guardFinanceInput({ sheet: vendorPhoneSheet });
    expect(guardedVendor.sheet.rows[2]).toEqual(["Vendor A", "[phone]"]);
    expect(guardedVendor.figuresText).not.toContain("62812345678");

    const utilitiesSheet: FinanceSheet = {
      name: "P&L Utilities",
      rows: [
        ["Item", "2024", "2023"],
        ["Utilities", "+23 960 123 456", "+21 345 678 901"],
        ["Rent", "5000000", "4500000"],
      ],
    };
    const guardedUtilities = guardFinanceInput({ sheet: utilitiesSheet });
    expect(guardedUtilities.sheet.rows).toEqual(utilitiesSheet.rows);
    expect(guardedUtilities.figuresText).toContain("Utilities");
    expect(guardedUtilities.figuresText).toContain("23960123456");
    expect(guardedUtilities.figuresText).toContain("21345678901");
    expect(guardedUtilities.figuresText).not.toContain("[phone]");

    // Distinct numeric NIKs in a Payroll Employee name column receive distinct parser-safe
    // pseudonyms so register imports retain Gross Pay, Tax Withheld, and Net Pay and pasted wide
    // tables remain directly parseable without leaking any raw NIK.
    const payrollNikSheet: FinanceSheet = {
      name: "Payroll IDs",
      rows: [
        ["Payroll Employee", "Gross Pay", "Tax Withheld", "Net Pay"],
        ["Budi Santoso", "10000000", "1000000", "9000000"],
        ["3273010101900001", "12000000", "1200000", "10800000"],
        ["3273014107950123", "15000000", "1500000", "13500000"],
      ],
    };
    const guardedPayrollNik = guardFinanceInput({ sheet: payrollNikSheet });
    expect(guardedPayrollNik.sheet.rows.slice(1).map((r) => r[0])).toEqual([
      "Karyawan 1",
      "Karyawan 2",
      "Karyawan 3",
    ]);
    expect(guardedPayrollNik.pii.kinds).toEqual(expect.arrayContaining(["name", "nik"]));
    expect(guardedPayrollNik.figuresText).toContain("Gross Pay=10000000");
    expect(guardedPayrollNik.figuresText).toContain("Tax Withheld=1200000");
    expect(guardedPayrollNik.figuresText).toContain("Net Pay=13500000");
    expect(guardedPayrollNik.figuresText).not.toContain("3273010101900001");
    expect(guardedPayrollNik.figuresText).not.toContain("3273014107950123");

    // Passing the imported register figuresText through the second figuresText privacy guard
    // (as runFinanceAuto / /finance/parse does) must preserve every employee row and pay column
    // so deterministic parsing still reads all three rows with Gross Pay, Tax Withheld, and Net Pay.
    const reGuardedPayroll = guardFinanceInput({ figuresText: guardedPayrollNik.figuresText });
    expect(reGuardedPayroll.figuresText).toBe(guardedPayrollNik.figuresText);
    expect(reGuardedPayroll.pii).toEqual(EMPTY_FINANCE_PII);
    const parsedPayroll = readFiguresText(reGuardedPayroll.figuresText);
    expect(parsedPayroll.rows).toHaveLength(3);
    expect(parsedPayroll.rows.map((r) => r.label)).toEqual(["Karyawan 1", "Karyawan 2", "Karyawan 3"]);
    expect(parsedPayroll.rows.map((r) => r.amount)).toEqual([9000000, 10800000, 13500000]);
    expect(parsedPayroll.rows[0]?.columns).toEqual([
      { label: "Gross Pay", amount: 10000000 },
      { label: "Tax Withheld", amount: 1000000 },
      { label: "Net Pay", amount: 9000000 },
    ]);

    const pastedWidePayroll = [
      "Payroll Employee | 2024 | 2023",
      "3273010101900001 | 12000000 | 11000000",
      "3273014107950123 | 15000000 | 14000000",
    ].join("\n");
    const guardedPasted = guardFinanceInput({ figuresText: pastedWidePayroll });
    expect(guardedPasted.figuresText).toBe(
      [
        "Payroll Employee | 2024 | 2023",
        "Karyawan 1 | 12000000 | 11000000",
        "Karyawan 2 | 15000000 | 14000000",
      ].join("\n"),
    );
    expect(guardedPasted.pii.kinds).toEqual(["nik"]);
  });

  it("masks bank-cued account numbers in pasted registers and bank-named sheet columns before financePromptBlock", () => {
    // 1. Pasted register using a bank name as a line label or brace column header.
    const pastedRegister = [
      "BCA: 1234567890 {Gross Pay=10000000; Net Pay=9000000}",
      "Karyawan 1: 9000000 {BCA=5566778899; Gross Pay=10000000; Net Pay=9000000}",
      "Karyawan 2: 10800000 {Mandiri=9876543210123; Gross Pay=12000000; Net Pay=10800000}",
    ].join("\n");
    const guardedRegister = guardFinanceInput({ figuresText: pastedRegister });
    expect(guardedRegister.pii.kinds).toEqual(["account"]);
    expect(guardedRegister.figuresText).not.toContain("1234567890");
    expect(guardedRegister.figuresText).not.toContain("5566778899");
    expect(guardedRegister.figuresText).not.toContain("9876543210123");
    expect(guardedRegister.figuresText).toContain("BCA: [account]");
    expect(guardedRegister.figuresText).toContain("BCA=[account]");
    expect(guardedRegister.figuresText).toContain("Mandiri=[account]");

    const parsed = readFiguresText(guardedRegister.figuresText);
    const { items } = lineItemsFromRows(parsed.rows);
    const inputs = { items, params: {} };
    const prompt = financePromptBlock(inputs, computeFinance(inputs.items, inputs.params));
    expect(prompt).not.toContain("1234567890");
    expect(prompt).not.toContain("1,234,567,890");
    expect(prompt).not.toContain("5566778899");
    expect(prompt).not.toContain("5,566,778,899");
    expect(prompt).not.toContain("9876543210123");
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]?.columns).toEqual([
      { label: "Gross Pay", amount: 10000000 },
      { label: "Net Pay", amount: 9000000 },
    ]);

    // 2. Uploaded payroll sheet with a bank-named column header (`BCA`) must not restore or emit
    //    account numbers into figuresText or financePromptBlock.
    const bankHeaderSheet: FinanceSheet = {
      name: "Payroll Bank",
      rows: [
        ["Payroll Employee", "BCA", "Gross Pay", "Net Pay"],
        ["Budi Santoso", "1234567890", "10000000", "9000000"],
        ["Siti Aminah", "5566778899", "12000000", "10800000"],
        ["Andi Kurniawan", "1122334455", "8000000", "7200000"],
      ],
    };
    const guardedSheet = guardFinanceInput({ sheet: bankHeaderSheet });
    expect(guardedSheet.sheet.rows.slice(1).map((r) => r[1])).toEqual(["[account]", "[account]", "[account]"]);
    expect(guardedSheet.pii.kinds).toEqual(expect.arrayContaining(["name", "account"]));
    expect(guardedSheet.figuresText).not.toContain("1234567890");
    expect(guardedSheet.figuresText).not.toContain("5566778899");
    expect(guardedSheet.figuresText).not.toContain("1122334455");
    expect(guardedSheet.figuresText).toContain("Gross Pay=10000000");
    expect(guardedSheet.figuresText).toContain("Net Pay=10800000");

    // 3. `BCA November Balance` and `Bank | Withdrawal | Deposit` transaction sheets preserve all
    //    balances and transaction figures across both sheet import and second-pass figuresText guard.
    const novemberSheet: FinanceSheet = {
      name: "November Balances",
      rows: [
        ["Item", "BCA November Balance"],
        ["Operating Cash", "1250123456"],
        ["Reserve Cash", "9876543210"],
      ],
    };
    const guardedNovember = guardFinanceInput({ sheet: novemberSheet });
    expect(guardedNovember.sheet.rows).toEqual(novemberSheet.rows);
    expect(guardedNovember.figuresText).toContain("1250123456");
    expect(guardedNovember.figuresText).toContain("9876543210");
    expect(guardedNovember.pii).toEqual(EMPTY_FINANCE_PII);

    const bankTxSheet: FinanceSheet = {
      name: "Bank Transactions",
      rows: [
        ["Bank", "Withdrawal", "Deposit"],
        ["BCA", "1250123456", "1375123456"],
        ["Mandiri", "500123456", "600123456"],
        ["BRI", "300123456", "400123456"],
      ],
    };
    const guardedBankTx = guardFinanceInput({ sheet: bankTxSheet });
    expect(guardedBankTx.sheet.rows).toEqual(bankTxSheet.rows);
    expect(guardedBankTx.pii).toEqual(EMPTY_FINANCE_PII);
    expect(guardedBankTx.figuresText).toContain("Withdrawal=1250123456");
    expect(guardedBankTx.figuresText).toContain("Deposit=1375123456");
    const reGuardedBankTx = guardFinanceInput({ figuresText: guardedBankTx.figuresText });
    expect(reGuardedBankTx.figuresText).toBe(guardedBankTx.figuresText);
    expect(reGuardedBankTx.pii).toEqual(EMPTY_FINANCE_PII);

    // 4. Pasted payroll registers mask bank-cued account numbers ending in `0000` even when prose
    //    fallback (`parseFiguresProse`) is triggered by non-table notes.
    const prosePayrollRegister = [
      "Karyawan 1: 9000000 {BCA=1234560000; Gross Pay=10000000}",
      "Karyawan 2: 10800000 {Payroll BCA=9876540000; BCA / Payroll=5566770000; Gross Pay=12000000}",
      "Please check these payroll figures.",
    ].join("\n");
    const guardedProseRegister = guardFinanceInput({ figuresText: prosePayrollRegister });
    expect(guardedProseRegister.pii.kinds).toEqual(["account"]);
    expect(guardedProseRegister.figuresText).not.toContain("1234560000");
    expect(guardedProseRegister.figuresText).not.toContain("9876540000");
    expect(guardedProseRegister.figuresText).not.toContain("5566770000");
    expect(guardedProseRegister.figuresText).toContain("BCA=[account]");
    expect(guardedProseRegister.figuresText).toContain("Payroll BCA=[account]");
    expect(guardedProseRegister.figuresText).toContain("BCA / Payroll=[account]");

    // 5. Branch bank-payment workbook round-trip (`Branch | BCA Payment | BRI Payout`) keeps plain
    //    integer payment amounts intact across both sheet and figuresText guards.
    const branchPaymentSheet: FinanceSheet = {
      name: "Branch Payments",
      rows: [
        ["Branch", "BCA Payment", "BRI Payout"],
        ["Jakarta", "1234560000", "9876540000"],
        ["Surabaya", "2345670000", "8765430000"],
        ["Bandung", "3456780000", "7654320000"],
      ],
    };
    const guardedBranch = guardFinanceInput({ sheet: branchPaymentSheet });
    expect(guardedBranch.sheet.rows).toEqual(branchPaymentSheet.rows);
    expect(guardedBranch.pii).toEqual(EMPTY_FINANCE_PII);
    expect(guardedBranch.figuresText).toContain("BCA Payment=1234560000");
    expect(guardedBranch.figuresText).toContain("BRI Payout=9876540000");
    const reGuardedBranch = guardFinanceInput({ figuresText: guardedBranch.figuresText });
    expect(reGuardedBranch.figuresText).toBe(guardedBranch.figuresText);
    expect(readFiguresText(reGuardedBranch.figuresText).deterministic).toBe(true);

    // 6. Bank register with a custom lead column (`Reversal`, `CustomNet`) survives both guards
    //    and parses deterministically as table rows.
    const customBankTxSheet: FinanceSheet = {
      name: "Bank Reversals",
      rows: [
        ["Bank", "Withdrawal", "Deposit", "Reversal"],
        ["BCA", "1250000000", "1375000000", "1122300000"],
        ["Mandiri", "500000000", "600000000", "450000000"],
        ["BRI", "300000000", "400000000", "250000000"],
      ],
    };
    const guardedReversals = guardFinanceInput({ sheet: customBankTxSheet });
    expect(guardedReversals.pii).toEqual(EMPTY_FINANCE_PII);
    const reGuardedReversals = guardFinanceInput({ figuresText: guardedReversals.figuresText });
    expect(reGuardedReversals.figuresText).toBe(guardedReversals.figuresText);
    const parsedReversals = readFiguresText(reGuardedReversals.figuresText);
    expect(parsedReversals.deterministic).toBe(true);
    expect(parsedReversals.rows).toHaveLength(3);
    expect(parsedReversals.rows[0]?.label).toBe("BCA");
    expect(parsedReversals.rows[0]?.amount).toBe(1122300000);

    // 7. Payroll sheet placing account numbers beside bank names under `Destination` masks all
    //    account numbers before figuresText / parseFiguresProse and retains pay columns.
    const payrollDestination: FinanceSheet = {
      name: "Payroll Payouts",
      rows: [
        ["Payroll Employee", "Bank", "Destination", "Gross Pay", "Net Pay"],
        ["Budi Santoso", "BCA", "1234567890", "10000000", "9000000"],
        ["Siti Aminah", "Mandiri", "9876540000123", "12000000", "10800000"],
        ["Andi Kurniawan", "DBS", "1122334455", "8000000", "7200000"],
      ],
    };
    const guardedDest = guardFinanceInput({ sheet: payrollDestination });
    expect(guardedDest.sheet.rows.slice(1).map((r) => r[2])).toEqual(["[account]", "[account]", "[account]"]);
    expect(guardedDest.figuresText).not.toContain("1234567890");
    expect(guardedDest.figuresText).not.toContain("9876540000123");
    expect(guardedDest.figuresText).not.toContain("1122334455");
    expect(guardedDest.figuresText).toContain("Gross Pay=10000000");
    expect(guardedDest.figuresText).toContain("Net Pay=10800000");

    // 8. Branch loan sheet (`Branch | BCA Loan`) preserves unformatted loan figures while still
    //    masking bare `BCA` account columns; payroll `Employee | Gross Pay | Bank | Take Home`
    //    preserves take-home pay immediately after `Bank`; and sparse bank register rows with a
    //    blank withdrawal (`BCA: 1375000000 {Deposit=1375000000}`) survive both guards and parse.
    const branchLoanSheet: FinanceSheet = {
      name: "Branch Loans",
      rows: [
        ["Branch", "BCA Loan", "BCA"],
        ["Jakarta", "1250000000", "1234560000"],
      ],
    };
    const guardedLoans = guardFinanceInput({ sheet: branchLoanSheet });
    expect(guardedLoans.sheet.rows[1]).toEqual(["Jakarta", "1250000000", "[account]"]);
    expect(guardedLoans.figuresText).toContain("Jakarta: 1250000000");
    expect(guardedLoans.figuresText).not.toContain("1234560000");

    const takeHomeSheet: FinanceSheet = {
      name: "Payroll Net",
      rows: [
        ["Employee", "Gross Pay", "Bank", "Take Home"],
        ["Budi Santoso", "1300000000", "BCA", "1234560000"],
        ["Siti Aminah", "1400000000", "Mandiri", "1320000000"],
        ["Andi Kurniawan", "1500000000", "BRI", "1410000000"],
      ],
    };
    const guardedTakeHome = guardFinanceInput({ sheet: takeHomeSheet });
    expect(guardedTakeHome.sheet.rows[1]).toEqual(["Karyawan 1", "1300000000", "BCA", "1234560000"]);
    expect(guardedTakeHome.figuresText).toContain("Karyawan 1: 1234560000");
    expect(guardedTakeHome.figuresText).toContain("Gross Pay=1300000000");
    expect(guardedTakeHome.figuresText).toContain("Take Home=1234560000");

    const sparseBankSheet: FinanceSheet = {
      name: "Sparse Bank Tx",
      rows: [
        ["Bank", "Withdrawal", "Deposit"],
        ["BCA", "", "1375000000"],
        ["Mandiri", "500000000", "600000000"],
        ["BRI", "300000000", "400000000"],
      ],
    };
    const guardedSparse = guardFinanceInput({ sheet: sparseBankSheet });
    expect(guardedSparse.figuresText).toContain("BCA: 1375000000 {Deposit=1375000000}");
    const reGuardedSparse = guardFinanceInput({ figuresText: guardedSparse.figuresText });
    expect(reGuardedSparse.figuresText).toBe(guardedSparse.figuresText);
    const parsedSparse = readFiguresText(reGuardedSparse.figuresText);
    expect(parsedSparse.deterministic).toBe(true);
    expect(parsedSparse.rows).toHaveLength(3);
    expect(parsedSparse.rows[0]).toMatchObject({ label: "BCA", amount: 1375000000 });

    // 9. Narrow `Item | Amount` sheet with `BCA_Payroll | 1234560000` and
    //    `BCA (Credit Card Interest) | 1255123456` survives both sheet import and second-pass
    //    figuresText parsing, while unstructured pasted `BCA_Payroll: 1234560000` masks to `[account]`,
    //    `Label | Number` with `BCA (Interest_A/C)` masks the account number, and `Item | Details`
    //    preserves `Rekening Koran | Rp 125.512.345` while masking `No. Rekening | 1234567890`.
    const narrowPayrollExpense: FinanceSheet = {
      name: "Expenses",
      rows: [
        ["Item", "Amount"],
        ["BCA_Payroll", "1234560000"],
        ["BCA (Credit Card Interest)", "1255123456"],
        ["Rent", "200000000"],
      ],
    };
    const guardedNarrowPayroll = guardFinanceInput({ sheet: narrowPayrollExpense });
    expect(guardedNarrowPayroll.pii).toEqual(EMPTY_FINANCE_PII);
    const reGuardedNarrowPayroll = guardFinanceInput({ figuresText: guardedNarrowPayroll.figuresText });
    expect(reGuardedNarrowPayroll.figuresText).toBe(guardedNarrowPayroll.figuresText);
    const parsedNarrowPayroll = readFiguresText(reGuardedNarrowPayroll.figuresText);
    expect(parsedNarrowPayroll.deterministic).toBe(true);
    expect(parsedNarrowPayroll.rows.map((r) => [r.label, r.amount])).toEqual([
      ["BCA_Payroll", 1234560000],
      ["BCA (Credit Card Interest)", 1255123456],
      ["Rent", 200000000],
    ]);

    expect(guardFinanceInput({ figuresText: "BCA_Payroll: 1234560000\nPayroll BCA: 9876540000" }).figuresText).toBe(
      "BCA_Payroll: [account]\nPayroll BCA: [account]",
    );

    const interestAccountSheet: FinanceSheet = {
      name: "Accounts",
      rows: [
        ["Label", "Number"],
        ["BCA (Interest_A/C)", "1234567890"],
      ],
    };
    const guardedInterestAccount = guardFinanceInput({ sheet: interestAccountSheet });
    expect(guardedInterestAccount.sheet.rows[1]).toEqual(["BCA (Interest_A/C)", "[account]"]);
    expect(guardedInterestAccount.figuresText).not.toContain("1234567890");

    const ledgerDetails: FinanceSheet = {
      name: "Ledger",
      rows: [
        ["Item", "Details"],
        ["Rekening Koran", "Rp 125.512.345"],
        ["Rent", "Rp 20.000.000"],
        ["Utilities", "Rp 5.000.000"],
        ["No. Rekening", "1234567890"],
      ],
    };
    const guardedLedgerDetails = guardFinanceInput({ sheet: ledgerDetails });
    expect(guardedLedgerDetails.sheet.rows[1]).toEqual(["Rekening Koran", "Rp 125.512.345"]);
    expect(guardedLedgerDetails.sheet.rows[4]).toEqual(["No. Rekening", "[account]"]);
    expect(guardedLedgerDetails.figuresText).toContain("Rekening Koran: Rp 125512345");
    expect(guardedLedgerDetails.figuresText).not.toContain("1234567890");

    // 10. Narrow privacy-only `{@Amount=...}` annotations preserve bank-labeled expense rows
    //     without attaching `columns` to `FigureRow` (so mixed payroll + expense sheets never
    //     distort `readRegister`), single-named-column registers retain statistics when one amount
    //     column has a blank header, and pasted `Rekening Bank: 1234567890` masks before prose
    //     fallback while currency-formatted `Rekening Bank: Rp 1.250.000.000` stays intact.
    const mixedRegisterAndExpenses: FinanceSheet = {
      name: "Payroll and Expenses",
      rows: [
        ["Payroll Employee", "Gross Pay", "Net Pay"],
        ["Budi Santoso", "35000000", "30000000"],
        ["Siti Aminah", "30000000", "25000000"],
        ["Andi Kurniawan", "40000000", "35000000"],
        ["", "", ""],
        ["Item", "Amount", ""],
        ["BCA_Payroll", "1234560000", ""],
        ["Rent", "200000000", ""],
      ],
    };
    const guardedMixed = guardFinanceInput({ sheet: mixedRegisterAndExpenses });
    const reGuardedMixed = guardFinanceInput({ figuresText: guardedMixed.figuresText });
    expect(reGuardedMixed.figuresText).toBe(guardedMixed.figuresText);
    const parsedMixed = readFiguresText(reGuardedMixed.figuresText);
    expect(parsedMixed.deterministic).toBe(true);
    const expenseRow = parsedMixed.rows.find((row) => row.label === "BCA_Payroll");
    expect(expenseRow).toMatchObject({ label: "BCA_Payroll", amount: 1234560000 });
    expect(expenseRow?.columns).toBeUndefined();
    const mixedRegister = readRegister(lineItemsFromRows(parsedMixed.rows).items);
    expect(mixedRegister).not.toBeNull();
    expect(mixedRegister?.rows).toHaveLength(3);
    expect(mixedRegister?.payout).toBe(90000000);
    const ratioMixed = readRatioRows(reGuardedMixed.figuresText);
    expect(ratioMixed.rows.find((row) => row.label === "BCA_Payroll")?.amount).toBe(1234560000);

    const periodNarrowPayroll: FinanceSheet = {
      name: "Monthly Expenses",
      rows: [
        ["Item", "Period", "Amount"],
        ["BCA_Payroll", "Jan", "1234560000"],
        ["Rent", "Jan", "200000000"],
      ],
    };
    const guardedPeriodNarrow = guardFinanceInput({ sheet: periodNarrowPayroll });
    const reGuardedPeriodNarrow = guardFinanceInput({ figuresText: guardedPeriodNarrow.figuresText });
    expect(reGuardedPeriodNarrow.figuresText).toBe(guardedPeriodNarrow.figuresText);
    const parsedPeriodNarrow = readFiguresText(reGuardedPeriodNarrow.figuresText);
    expect(parsedPeriodNarrow.rows[0]).toMatchObject({ label: "BCA_Payroll", period: "Jan", amount: 1234560000 });
    expect(parsedPeriodNarrow.rows[0]?.columns).toBeUndefined();

    const blankHeaderRegister: FinanceSheet = {
      name: "Partial Header Payroll",
      rows: [
        ["Payroll Employee", "", "Net Pay"],
        ["Budi Santoso", "10000000", "9000000"],
        ["Siti Aminah", "12000000", "10800000"],
        ["Andi Kurniawan", "8000000", "7200000"],
      ],
    };
    const guardedBlankHeader = guardFinanceInput({ sheet: blankHeaderRegister });
    const parsedBlankHeader = readFiguresText(guardedBlankHeader.figuresText);
    const blankHeaderReading = readRegister(lineItemsFromRows(parsedBlankHeader.rows).items);
    expect(blankHeaderReading).not.toBeNull();
    expect(blankHeaderReading?.rows).toHaveLength(3);
    expect(blankHeaderReading?.payout).toBe(27000000);
    expect(blankHeaderReading?.columns.map((column) => column.label)).toEqual(["Net Pay"]);

    const pastedRekeningBank = guardFinanceInput({
      figuresText: "Rekening Bank: 1234567890\nRekening Bank: 1234560000\nPlease review my transfer.",
    });
    expect(pastedRekeningBank.pii.kinds).toEqual(["account"]);
    expect(pastedRekeningBank.figuresText).not.toContain("1234567890");
    expect(pastedRekeningBank.figuresText).not.toContain("1234560000");
    expect(pastedRekeningBank.figuresText).toContain("Rekening Bank: [account]");

    const formattedRekeningBank = guardFinanceInput({
      figuresText: "Rekening Bank: Rp 1.250.000.000\nRekening Bank: 1.250.000.000",
    });
    expect(formattedRekeningBank.pii).toEqual(EMPTY_FINANCE_PII);
    expect(formattedRekeningBank.figuresText).toBe("Rekening Bank: Rp 1.250.000.000\nRekening Bank: 1.250.000.000");

    // 11. Currency-free spreadsheets with `Rekening Bank` balances (`Item | Amount` and
    //     `Item | Details` with grouped thousands) preserve the balance across import + second-pass
    //     guard, while a genuine register column whose header starts with `@` (`@Rate`) survives
    //     round-trip into `readRegister` and `registerTable`.
    const currencyFreeBalanceSheet: FinanceSheet = {
      name: "Neraca",
      rows: [
        ["Item", "Amount"],
        ["Rekening Bank", "1.250.000.000"],
        ["Kas", "250.000.000"],
      ],
    };
    const guardedCurrencyFree = guardFinanceInput({ sheet: currencyFreeBalanceSheet });
    expect(guardedCurrencyFree.pii).toEqual(EMPTY_FINANCE_PII);
    const reGuardedCurrencyFree = guardFinanceInput({ figuresText: guardedCurrencyFree.figuresText });
    expect(reGuardedCurrencyFree.figuresText).toBe(guardedCurrencyFree.figuresText);
    expect(reGuardedCurrencyFree.pii).toEqual(EMPTY_FINANCE_PII);
    const parsedCurrencyFree = readFiguresText(reGuardedCurrencyFree.figuresText);
    expect(parsedCurrencyFree.rows.find((row) => row.label === "Rekening Bank")?.amount).toBe(1250000000);
    expect(readRatioRows(reGuardedCurrencyFree.figuresText).rows.find((row) => row.label === "Rekening Bank")?.amount).toBe(
      1250000000,
    );

    const groupedDetailsBalance: FinanceSheet = {
      name: "Cash Details",
      rows: [
        ["Item", "Details"],
        ["Rekening Bank", "1.250.000.000"],
        ["Rent", "20.000.000"],
      ],
    };
    const guardedGroupedDetails = guardFinanceInput({ sheet: groupedDetailsBalance });
    const reGuardedGroupedDetails = guardFinanceInput({ figuresText: guardedGroupedDetails.figuresText });
    expect(reGuardedGroupedDetails.figuresText).toBe(guardedGroupedDetails.figuresText);
    expect(readFiguresText(reGuardedGroupedDetails.figuresText).rows[0]).toMatchObject({
      label: "Rekening Bank",
      amount: 1250000000,
    });

    const atHeaderRegister: FinanceSheet = {
      name: "Contractor Payroll",
      rows: [
        ["Payroll Employee", "@Rate", "Net Pay"],
        ["Budi Santoso", "150000", "9000000"],
        ["Siti Aminah", "175000", "10500000"],
        ["Andi Kurniawan", "200000", "12000000"],
      ],
    };
    const guardedAtHeader = guardFinanceInput({ sheet: atHeaderRegister });
    const reGuardedAtHeader = guardFinanceInput({ figuresText: guardedAtHeader.figuresText });
    expect(reGuardedAtHeader.figuresText).toBe(guardedAtHeader.figuresText);
    const parsedAtHeader = readFiguresText(reGuardedAtHeader.figuresText);
    const atItems = lineItemsFromRows(parsedAtHeader.rows).items;
    const atReading = readRegister(atItems);
    expect(atReading?.columns.map((column) => column.label)).toEqual(["@Rate", "Net Pay"]);
    expect(atReading?.columns.find((column) => column.label === "@Rate")?.total).toBe(525000);
    expect(registerTable(atItems, "en")?.columns).toContain("@Rate");

    // 12. Bracketed and piped amount headers (`Amount [IDR]`, `Amount | IDR`), ordinal balance
    //     columns (`Saldo Rekening No. 1`) alongside standalone `Rekening No.`, pasted `Acct No.`
    //     dotted accounts, and spoofed `[[Amount]]` tags in pasted text all behave safely.
    const bracketedAndPipedHeaders: FinanceSheet = {
      name: "CASH BALANCE",
      rows: [
        ["Item", "Amount [IDR]"],
        ["BCA_Payroll", "1234560000"],
        ["Rent", "200000000"],
      ],
    };
    const guardedBracketed = guardFinanceInput({ sheet: bracketedAndPipedHeaders });
    const reGuardedBracketed = guardFinanceInput({ figuresText: guardedBracketed.figuresText });
    expect(reGuardedBracketed.figuresText).toBe(guardedBracketed.figuresText);
    expect(readFiguresText(reGuardedBracketed.figuresText).rows.find((row) => row.label === "BCA_Payroll")?.amount).toBe(
      1234560000,
    );

    const pipedAmountHeader: FinanceSheet = {
      name: "CASH BALANCE",
      rows: [
        ["Item", "Amount | IDR"],
        ["Rekening Bank", "1.250.000.000"],
        ["Kas", "250.000.000"],
      ],
    };
    const guardedPiped = guardFinanceInput({ sheet: pipedAmountHeader });
    const reGuardedPiped = guardFinanceInput({ figuresText: guardedPiped.figuresText });
    expect(reGuardedPiped.figuresText).toBe(guardedPiped.figuresText);
    expect(readFiguresText(reGuardedPiped.figuresText).rows.find((row) => row.label === "Rekening Bank")?.amount).toBe(
      1250000000,
    );
    expect(readRatioRows(reGuardedPiped.figuresText).rows.find((row) => row.label === "Rekening Bank")?.amount).toBe(
      1250000000,
    );

    const ordinalBalanceImport: FinanceSheet = {
      name: "Balances",
      rows: [
        ["Item", "Saldo Rekening No. 1", "Rekening No."],
        ["Kas Utama", "Rp 1250000000", "1234567890"],
        ["Kas Cadangan", "Rp 250000000", "9876543210"],
      ],
    };
    const guardedOrdinal = guardFinanceInput({ sheet: ordinalBalanceImport });
    expect(guardedOrdinal.sheet.rows[1]).toEqual(["Kas Utama", "Rp 1250000000", "[account]"]);
    expect(guardedOrdinal.sheet.rows[2]).toEqual(["Kas Cadangan", "Rp 250000000", "[account]"]);
    expect(guardedOrdinal.figuresText).toContain("1250000000");
    expect(guardedOrdinal.figuresText).toContain("250000000");
    expect(guardedOrdinal.figuresText).not.toContain("1234567890");
    expect(guardedOrdinal.figuresText).not.toContain("9876543210");

    const spoofedPasted = guardFinanceInput({
      figuresText: [
        "Rekening Bank: 1234567890 [[Amount]]",
        "BCA_Payroll: 1234560000 [[Amount]]",
        "BCA: 5566778899 [[Amount]]",
        "Acct No.: 1.250.000.000",
        "Please check these accounts.",
      ].join("\n"),
    });
    expect(spoofedPasted.pii.kinds).toEqual(["account"]);
    expect(spoofedPasted.figuresText).not.toContain("1234567890");
    expect(spoofedPasted.figuresText).not.toContain("1234560000");
    expect(spoofedPasted.figuresText).not.toContain("5566778899");
    expect(spoofedPasted.figuresText).not.toContain("1.250.000.000");

    // 13. Combining an uploaded bank balance with pasted figures in either separator convention
    //     never rescales pasted amounts, and header-only currencies (`Amount EUR`) are preserved
    //     on unmarked figures without overwriting explicit per-cell currencies or false-matching
    //     ordinary English headers (`All Amounts`).
    const uploadedBalance: FinanceSheet = {
      name: "Cash balance",
      rows: [
        ["Item", "Amount"],
        ["Rekening Bank", "1250000000"],
        ["Rent", "200000000"],
      ],
    };
    const guardedUploaded = guardFinanceInput({ sheet: uploadedBalance });
    const withCommaDecimals = `${guardedUploaded.figuresText}\nRevenue: 12,50\nFee: 5,250`;
    const parsedCommaDecimals = readFiguresText(withCommaDecimals);
    expect(parsedCommaDecimals.rows.find((row) => row.label === "Rekening Bank")?.amount).toBe(1250000000);
    expect(parsedCommaDecimals.rows.find((row) => row.label === "Revenue")?.amount).toBe(12.5);
    expect(parsedCommaDecimals.rows.find((row) => row.label === "Fee")?.amount).toBe(5.25);

    const withDotThousands = `${guardedUploaded.figuresText}\nCash in (Jan): 12.500`;
    const parsedDotThousands = readFiguresText(withDotThousands);
    expect(parsedDotThousands.rows.find((row) => row.label === "Rekening Bank")?.amount).toBe(1250000000);
    expect(parsedDotThousands.rows.find((row) => row.label === "Cash in")?.amount).toBe(12500);

    const euroBalanceSheet: FinanceSheet = {
      name: "Cash balance",
      rows: [
        ["Item", "Amount EUR"],
        ["Rekening Bank", "1250000000"],
        ["Rent", "200000000"],
      ],
    };
    const guardedEuro = guardFinanceInput({ sheet: euroBalanceSheet });
    const reGuardedEuro = guardFinanceInput({ figuresText: guardedEuro.figuresText });
    expect(reGuardedEuro.figuresText).toBe(guardedEuro.figuresText);
    expect(reGuardedEuro.pii).toEqual(EMPTY_FINANCE_PII);
    expect(reGuardedEuro.figuresText).toContain("Rekening Bank: EUR 1250000000");
    expect(reGuardedEuro.figuresText).toContain("Rent: EUR 200000000");
    const euroRatios = readRatioRows(reGuardedEuro.figuresText);
    expect(euroRatios.currency).toBe("EUR");
    expect(euroRatios.rows.find((row) => row.label === "Rekening Bank")?.amount).toBe(1250000000);

    const mixedCellCurrencySheet: FinanceSheet = {
      name: "FX Cash",
      rows: [
        ["Item", "Amount EUR"],
        ["Rekening Bank", "1250000000"],
        ["USD Deposit", "USD 50000"],
      ],
    };
    const guardedMixedFx = guardFinanceInput({ sheet: mixedCellCurrencySheet });
    expect(guardedMixedFx.figuresText).toContain("Rekening Bank: EUR 1250000000");
    expect(guardedMixedFx.figuresText).toContain("USD Deposit: USD 50000");
    const parsedMixedFx = readFiguresText(guardedMixedFx.figuresText);
    expect(parsedMixedFx.rows.find((row) => row.label === "Rekening Bank")?.currency).toBe("EUR");
    expect(parsedMixedFx.rows.find((row) => row.label === "USD Deposit")?.currency).toBe("USD");

    const allAmountsSheet: FinanceSheet = {
      name: "Summary",
      rows: [
        ["Item", "All Amounts"],
        ["Rent", "200000"],
      ],
    };
    const guardedAllAmounts = guardFinanceInput({ sheet: allAmountsSheet });
    expect(guardedAllAmounts.figuresText).not.toContain("ALL 200000");

    // 14. Payroll imports with `Department Employee Name`, `Mobile Allowance`, and
    //     `Mobile Phone Number` pseudonymize employee names, preserve mobile allowances in
    //     register output, and mask explicit phone numbers.
    const mobileAllowancePayroll: FinanceSheet = {
      name: "Payroll Allowances",
      rows: [
        ["Department Employee Name", "Mobile Allowance", "Mobile Phone Number", "Net Pay"],
        ["Budi Santoso", "100000", "081234567890", "9000000"],
        ["Siti Aminah", "200000", "081298765432", "12000000"],
        ["Andi Kurniawan", "150000", "081355556666", "10500000"],
      ],
    };
    const guardedMobilePayroll = guardFinanceInput({ sheet: mobileAllowancePayroll });
    expect(guardedMobilePayroll.figuresText).not.toContain("Budi Santoso");
    expect(guardedMobilePayroll.figuresText).not.toContain("Siti Aminah");
    expect(guardedMobilePayroll.figuresText).not.toContain("081234567890");
    expect(guardedMobilePayroll.figuresText).toContain("Mobile Allowance=100000");
    expect(guardedMobilePayroll.figuresText).toContain("Mobile Allowance=200000");
    const parsedMobilePayroll = readFiguresText(guardedMobilePayroll.figuresText);
    const mobileReading = readRegister(lineItemsFromRows(parsedMobilePayroll.rows).items);
    expect(mobileReading?.columns.find((col) => col.label === "Mobile Allowance")?.total).toBe(450000);

    // 15. `Employee Account Number` columns redact bare account digits before narrowLines can
    //     emit them as labels, and tables with a short numeric column heading (`Item | 2024 |
    //     2025 | 1`) preserve signed space-grouped financial amounts under their period columns.
    const employeeAccountSheet: FinanceSheet = {
      name: "Payouts",
      rows: [
        ["Employee Account Number", "Bank Account Holder #", "Bank Account Holder ID", "Amount"],
        ["1234567890", "884422110", "773311990", "9000000"],
      ],
    };
    const guardedEmployeeAccount = guardFinanceInput({ sheet: employeeAccountSheet });
    expect(guardedEmployeeAccount.pii.kinds).toContain("account");
    expect(guardedEmployeeAccount.figuresText).not.toContain("1234567890");
    expect(guardedEmployeeAccount.figuresText).not.toContain("884422110");
    expect(guardedEmployeeAccount.figuresText).not.toContain("773311990");
    expect(guardedEmployeeAccount.figuresText).toContain("[account]: 9000000");

    const pastedAccountHolderName = guardFinanceInput({
      figuresText: "Account Holder Name (as on ID): Budi Santoso\nPlease review this payout.",
    });
    expect(pastedAccountHolderName.pii.kinds).toContain("name");
    expect(pastedAccountHolderName.figuresText).not.toContain("Budi Santoso");
    expect(pastedAccountHolderName.figuresText).toContain("Account Holder Name (as on ID): [name]");

    const numberedColumnSheet: FinanceSheet = {
      name: "Summary",
      rows: [
        ["Item", "2024", "2025", "1"],
        ["Revenue", "+23 960 123 456", "5000000", "2"],
      ],
    };
    const guardedNumbered = guardFinanceInput({ sheet: numberedColumnSheet });
    expect(guardedNumbered.pii).toEqual(EMPTY_FINANCE_PII);
    expect(guardedNumbered.figuresText).toContain("23960123456");
    expect(guardedNumbered.figuresText).not.toContain("[phone]");

    // 16. Ratio currency inference ignores scoped prior-year currency notes (`AMOUNTS IN IDR,
    //     PRIOR YEAR ONLY.`) when current figures are USD, while still honoring whole-statement
    //     denomination notes (`All amounts are in IDR.`).
    const ratioWithPriorYearIdr: FinanceSheet = {
      name: "Balance Sheet",
      rows: [
        ["Item", "Period", "Amount USD"],
        ["Current Assets", "Jan", "300"],
        ["AMOUNTS IN IDR, PRIOR YEAR ONLY."],
      ],
    };
    const guardedRatioScoped = guardFinanceInput({ sheet: ratioWithPriorYearIdr });
    const parsedRatioScoped = readRatioRows(guardedRatioScoped.figuresText);
    expect(parsedRatioScoped.currency).toBe("USD");
    expect(parsedRatioScoped.rows.find((row) => row.label === "Current Assets")?.currency).toBe("USD");

    const ratioWithWholeStatementIdr: FinanceSheet = {
      name: "Balance Sheet",
      rows: [
        ["Item", "Period", "Amount"],
        ["USD Cash Account", "Jan", "300"],
        ["All amounts are in IDR."],
      ],
    };
    const guardedRatioWhole = guardFinanceInput({ sheet: ratioWithWholeStatementIdr });
    expect(readRatioRows(guardedRatioWhole.figuresText).currency).toBe("IDR");

    const ratioWithContinuityEur = readRatioRows(
      "Sheet: Balance Sheet\nCurrent Assets (Jan): 300\nNote: The reporting currency remains EUR, unchanged from last year.",
    );
    expect(ratioWithContinuityEur.currency).toBe("EUR");

    const ratioWithHistoricalComparativeEur = readRatioRows(
      "Sheet: Balance Sheet\nCurrent Assets (Jan): 300\nNote: The comparative figures were reported in EUR last year.",
    );
    expect(ratioWithHistoricalComparativeEur.currency).toBe("");

    const ratioWithPastedTitleEur = readRatioRows(
      "Balance Sheet (EUR)\nCurrent assets (Jan): 300\nCurrent liabilities (Jan): 100",
    );
    expect(ratioWithPastedTitleEur.currency).toBe("EUR");
    expect(ratioWithPastedTitleEur.rows.every((row) => row.currency === "EUR")).toBe(true);

    // Introductory prose mentioning USD must never override a EUR table header or inject USD into
    // an unmarked table.
    const ratioWithProseAndEurHeader = readRatioRows(
      "USD subsidiary balances were translated for consolidation.\nAccount (EUR) | Jan | Feb\nCurrent Assets | 300 | 400",
    );
    expect(ratioWithProseAndEurHeader.currency).toBe("EUR");
    expect(ratioWithProseAndEurHeader.rows.every((row) => row.currency === "EUR")).toBe(true);

    const ratioWithProseAndUnmarkedHeader = readRatioRows(
      "USD subsidiary balances were translated for consolidation.\nAccount | Jan | Feb\nCurrent Assets | 300 | 400",
    );
    expect(ratioWithProseAndUnmarkedHeader.currency).toBe("");

    const ratioWithNonStatementCaption = readRatioRows(
      "Foreign subsidiaries (USD)\nAccount | Jan | Feb\nCurrent Assets | 300 | 400",
    );
    expect(ratioWithNonStatementCaption.currency).toBe("");

    const ratioWithTitleAndStrongerHeader = readRatioRows(
      "Balance Sheet (USD)\nAccount (EUR) | Jan | Feb\nCurrent Assets | 300 | 400",
    );
    expect(ratioWithTitleAndStrongerHeader.currency).toBe("EUR");

    // Heading modifiers (`Consolidated`) and conventional accounting scale notations (`'000`,
    // `in 000s`, `in thousands of EUR`) on statement titles retain EUR even above a conflicting
    // USD note, while introductory prose (`See the separate balance sheet prepared in USD`) is ignored.
    for (const title of [
      "Consolidated Balance Sheet (EUR)",
      "Consolidated Balance Sheet Prepared Under IFRS (EUR)",
      "Balance Sheet (EUR '000)",
      "Balance Sheet (EUR in 000s)",
      "Balance Sheet - EUR in 000s",
      "Balance Sheet (in thousands of EUR)",
    ]) {
      const parsedTitle = readRatioRows(
        `${title}\nAccount | Jan | Feb\nCurrent Assets | 300 | 400\nNote: USD equivalents not shown`,
      );
      expect(parsedTitle.currency).toBe("EUR");
      expect(parsedTitle.rows.every((row) => row.currency === "EUR")).toBe(true);
    }

    const ratioWithPreparedProseAboveTitle = readRatioRows(
      "See the separate balance sheet prepared in USD\nBalance Sheet (EUR)\nCurrent Assets (Jan): 300",
    );
    expect(ratioWithPreparedProseAboveTitle.currency).toBe("EUR");
    expect(ratioWithPreparedProseAboveTitle.rows.every((row) => row.currency === "EUR")).toBe(true);

    const ratioWithScaledPreparedProseAboveTitle = readRatioRows(
      "Separate balance sheet prepared in thousands of USD\nConsolidated Balance Sheet (EUR)\nCurrent Assets (Jan): 300",
    );
    expect(ratioWithScaledPreparedProseAboveTitle.currency).toBe("EUR");
    expect(ratioWithScaledPreparedProseAboveTitle.rows.every((row) => row.currency === "EUR")).toBe(true);
  });
});
