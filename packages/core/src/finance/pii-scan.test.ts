import { describe, expect, it } from "vitest";
import { scanPii } from "../security/pii";
import { classifyFinanceHeader, financeHeaderIsAmount } from "./pii-columns";
import { scanFinanceTablePii } from "./pii-scan";
import type { LineItem } from "./types";

/**
 * Every person in this file is invented and every number is made up. `99` is the province code the
 * scanner reserves for fixtures, and the two "real-format" NIKs below belong to nobody.
 */
const PAYROLL_HEADER = [
  "Nama Karyawan",
  "NIK",
  "NPWP",
  "No. Rekening",
  "No. HP",
  "Email",
  "Jabatan",
  "Gaji Pokok",
  "Tunjangan",
  "Total Gaji",
];

const PAYROLL_ROWS: string[][] = [
  PAYROLL_HEADER,
  [
    "Budi Santoso",
    "3273010101900001",
    "09.254.294.3-407.000",
    "1234567890",
    "081234567890",
    "budi@contoh.co.id",
    "Staf",
    "8.500.000",
    "1.500.000",
    "10.000.000",
  ],
  [
    "Siti Aminah",
    "3273014107950123",
    "07.118.552.6-091.000",
    "0987654321",
    "0812-9876-5432",
    "siti@contoh.co.id",
    "Supervisor",
    "12.000.000",
    "2.000.000",
    "14.000.000",
  ],
  [
    "Budi Santoso",
    "3273010101900001",
    "09.254.294.3-407.000",
    "1234567890",
    "081234567890",
    "budi@contoh.co.id",
    "Staf",
    "8.500.000",
    "0",
    "8.500.000",
  ],
];

const SECRETS = [
  "Budi Santoso",
  "Siti Aminah",
  "3273010101900001",
  "3273014107950123",
  "09.254.294.3-407.000",
  "07.118.552.6-091.000",
  "1234567890",
  "0987654321",
  "081234567890",
  "0812-9876-5432",
  "budi@contoh.co.id",
  "siti@contoh.co.id",
];

// ---------------------------------------------------------------------------------------------
// The money table: 200 amounts a real brief is made of. None of them may ever produce a hit.
// ---------------------------------------------------------------------------------------------

function group(digits: string, separator: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, separator);
}

const MANTISSAS = ["1", "7", "12", "45", "125", "350", "999", "1234", "5678", "87654"];
const EXPONENTS = [3, 5, 7, 9, 11, 13];

/** 60 plain rupiah magnitudes, then the same 60 grouped the Indonesian way and the English way. */
const MAGNITUDES = MANTISSAS.flatMap((mantissa) => EXPONENTS.map((zeros) => `${mantissa}${"0".repeat(zeros)}`));

const DECIMALS = [
  "3.500.000,50",
  "3,500,000.50",
  "1.250,75",
  "1,250.75",
  "12.500,00",
  "12,500.00",
  "0,5",
  "0.5",
  "1.234.567,89",
  "1,234,567.89",
];

/** Sixteen-digit grand totals — the exact length a NIK has, which is why they are pinned here. */
const SIXTEEN_DIGIT = [
  "1250000000000000",
  "9876500000000000",
  "1.250.000.000.000.000",
  "1,250,000,000,000,000",
  "8000000000000000",
];

const YEARS_AND_RATES = ["2024", "2025", "41,6%", "41.6%", "1234567890123456"];

const AMOUNTS = [
  ...MAGNITUDES,
  ...MAGNITUDES.map((value) => group(value, ".")),
  ...MAGNITUDES.map((value) => group(value, ",")),
  ...DECIMALS,
  ...SIXTEEN_DIGIT,
  ...YEARS_AND_RATES,
];

/**
 * How a sheet writes the same figure when it is a cost: accounting brackets, a sign, a currency in
 * front of it or around the bracket. The bracketed form is the one that broke — `(23.960.000.000)`
 * reached the parser as `[phone])` — so every amount above is pinned in every wrapper below too.
 */
const WRAPPERS: ReadonlyArray<(amount: string) => string> = [
  (amount) => `(${amount})`,
  (amount) => `( ${amount} )`,
  (amount) => `-${amount}`,
  (amount) => `+${amount}`,
  (amount) => `Rp ${amount}`,
  (amount) => `Rp (${amount})`,
  (amount) => `(Rp${amount})`,
  (amount) => `USD ${amount}`,
  (amount) => `USD (${amount})`,
  (amount) => `${amount} IDR`,
];

const WRAPPED = AMOUNTS.flatMap((amount) => WRAPPERS.map((wrap) => wrap(amount)));

describe("finance amounts are never masked", () => {
  it("covers 200 realistic amounts, each in ten written forms", () => {
    expect(AMOUNTS).toHaveLength(200);
    expect(WRAPPED).toHaveLength(2000);
  });

  it("produces no hit for a bracketed, signed or currency-wrapped figure either", () => {
    const offenders: Array<{ amount: string; where: string }> = [];
    for (const amount of WRAPPED) {
      if (scanPii(amount).length > 0) {
        offenders.push({ amount, where: "scanPii" });
      }
      const line = `Harga Pokok Penjualan 2024: ${amount}`;
      if (scanFinanceTablePii({ figuresText: line }).redacted !== line) {
        offenders.push({ amount, where: "figuresText" });
      }
      const rows = [
        ["Keterangan", "2024"],
        ["Harga Pokok Penjualan", amount],
      ];
      const table = scanFinanceTablePii({ rows });
      if (table.hits.length > 0 || table.redacted[1]?.[1] !== amount) {
        offenders.push({ amount, where: "rows" });
      }
    }
    expect(offenders).toEqual([]);
  });

  it("produces no hit in the shared scanner, in figures text, or under an amount header", () => {
    const offenders: Array<{ amount: string; where: string }> = [];
    for (const amount of AMOUNTS) {
      if (scanPii(amount).length > 0) {
        offenders.push({ amount, where: "scanPii" });
      }
      for (const line of [`Pendapatan 2024: ${amount}`, `Total: ${amount}`, `Grand total ${amount}`]) {
        if (scanFinanceTablePii({ figuresText: line }).hits.length > 0) {
          offenders.push({ amount, where: line });
        }
      }
      const rows = [
        ["Keterangan", "Jumlah"],
        ["Pendapatan", amount],
      ];
      const table = scanFinanceTablePii({ rows });
      if (table.hits.length > 0 || table.redacted[1]?.[1] !== amount) {
        offenders.push({ amount, where: "rows" });
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps a payroll row's own salary columns byte-for-byte", () => {
    const { redacted } = scanFinanceTablePii({ rows: PAYROLL_ROWS });
    expect(redacted[1]?.slice(7)).toEqual(["8.500.000", "1.500.000", "10.000.000"]);
    expect(redacted[2]?.slice(7)).toEqual(["12.000.000", "2.000.000", "14.000.000"]);
    expect(redacted[3]?.slice(7)).toEqual(["8.500.000", "0", "8.500.000"]);
  });
});

// ---------------------------------------------------------------------------------------------
// F: 2024 cost of sales, written `(23.960.000.000)` under a column headed `2024`. No word in that
// header says "money", so the cell fell through to free-text masking and came back `[phone])`.
// ---------------------------------------------------------------------------------------------

const RATIOS_ROWS: string[][] = [
  ["Keterangan", "2024", "2023"],
  ["Pendapatan", "31.240.000.000", "26.180.000.000"],
  ["Harga Pokok Penjualan", "(23.960.000.000)", "(4.025.000.000)"],
  ["Beban Bunga", "(3.310.000.000)", "(2.870.000.000)"],
];

describe("a cell that reads as a figure is never rewritten", () => {
  it("keeps an accounting negative under a period header", () => {
    const { redacted, hits } = scanFinanceTablePii({ rows: RATIOS_ROWS });
    expect(redacted).toEqual(RATIOS_ROWS);
    expect(hits).toEqual([]);
  });

  it("reads every period header shape as a column of figures", () => {
    for (const header of ["2024", "Jan 2024", "Q1 Budget", "Tahun 3", "FY2025", "Periode", "Bulan"]) {
      expect({ header, amount: financeHeaderIsAmount(header) }).toEqual({ header, amount: true });
    }
  });

  it("keeps a figure under a header nobody classified at all", () => {
    const rows = [
      ["Pos", "Catatan"],
      ["Kas", "(1.250.000.000)"],
      ["Piutang", "Rp (23.960.000.000)"],
    ];
    expect(scanFinanceTablePii({ rows }).redacted).toEqual(rows);
  });

  it("still redacts an identifying column whether or not its cells read as figures", () => {
    const rows = [
      ["Nama", "NIK", "No. HP", "2024"],
      ["Budi Santoso", "3273010101900001", "081234567890", "(23.960.000.000)"],
    ];
    const amount = "(23.960.000.000)";
    expect(scanFinanceTablePii({ rows }).redacted[1]).toEqual(["Karyawan 1", "[nik]", "[phone]", amount]);
  });
});

describe("classifyFinanceHeader", () => {
  it("reads the identifying headers", () => {
    expect(classifyFinanceHeader("Nama Karyawan")).toBe("name");
    expect(classifyFinanceHeader("Employee Name")).toBe("name");
    expect(classifyFinanceHeader("Penerima")).toBe("name");
    expect(classifyFinanceHeader("Payee")).toBe("name");
    expect(classifyFinanceHeader("NIK")).toBe("nik");
    expect(classifyFinanceHeader("Nomor Pokok Wajib Pajak")).toBe("npwp");
    expect(classifyFinanceHeader("No. Rekening")).toBe("account");
    expect(classifyFinanceHeader("No. HP")).toBe("phone");
    expect(classifyFinanceHeader("Email")).toBe("email");
  });

  it("never calls a money column identifying", () => {
    for (const header of ["Gaji Karyawan", "Total Gaji", "Jumlah", "Amount", "Saldo Rekening", "Nilai"]) {
      expect({ header, kind: classifyFinanceHeader(header) }).toEqual({ header, kind: null });
      expect(financeHeaderIsAmount(header)).toBe(true);
    }
  });

  it("leaves a ledger's own label column alone", () => {
    for (const header of ["Nama Akun", "Account Name", "Nama Barang", "Keterangan", "Nama Proyek"]) {
      expect({ header, kind: classifyFinanceHeader(header) }).toEqual({ header, kind: null });
    }
  });

  it("reads a bank NAME column as a label and a bank NUMBER column as an account", () => {
    for (const header of ["Bank", "Nama Bank", "Bank Tujuan", "Bank Name"]) {
      expect({ header, kind: classifyFinanceHeader(header) }).toEqual({ header, kind: null });
    }
    for (const header of ["No. Rekening", "Bank Account", "Bank No.", "Nomor Rekening", "A/C"]) {
      expect({ header, kind: classifyFinanceHeader(header) }).toEqual({ header, kind: "account" });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Two tables on one sheet. Column D is the tax number above and the reimbursement amount below, so
// reading the whole sheet through the first header masked real money as `[npwp]`.
// ---------------------------------------------------------------------------------------------

/** Invented people, invented banks, invented numbers; `99` is the fixture province code again. */
const TWO_BLOCK_ROWS: string[][] = [
  ["No", "Nama Karyawan", "NPWP", "Bank", "No. Rekening", "Gaji Pokok", "Gaji Bersih"],
  ["1", "Dewi Anggraini", "09.999.888.7-999.001", "Bank Nusantara", "9000-1234-0001", "8.500.000", "9.775.000"],
  ["2", "Andi Kurniawan", "09.999.888.7-999.004", "Bank Cakrawala Timur", "9000-5678-0004", "9.250.000", "10.637.500"],
  ["3", "Nadia Puspita", "09.999.888.7-999.007", "Bank Cakrawala Timur", "9000-5678-0007", "10.800.000", "12.420.000"],
  ["", "TOTAL GAJI", "", "", "", "28.550.000", "32.832.500"],
  ["Reimbursement Oktober 2024", "", "", "", "", "", ""],
  ["No", "Nama Karyawan", "Keterangan", "Jumlah", "", "", ""],
  ["1", "Dewi Anggraini", "Perjalanan dinas Surabaya", "1.250.000", "", "", ""],
  ["2", "Andi Kurniawan", "Pembelian perlengkapan gudang", "2.480.000", "", "", ""],
  ["3", "Nadia Puspita", "Biaya pelatihan eksternal", "980.000", "", "", ""],
  ["", "TOTAL REIMBURSEMENT", "", "4.710.000", "", "", ""],
];

const TWO_BLOCK_SECRETS = [
  "Dewi Anggraini",
  "Andi Kurniawan",
  "Nadia Puspita",
  "09.999.888.7-999.001",
  "09.999.888.7-999.004",
  "09.999.888.7-999.007",
  "9000-1234-0001",
  "9000-5678-0004",
  "9000-5678-0007",
];

describe("scanFinanceTablePii(rows) classifies each block on its own header", () => {
  it("keeps every amount of the second block, whatever the first block called that column", () => {
    const { redacted } = scanFinanceTablePii({ rows: TWO_BLOCK_ROWS });
    expect(redacted[7]).toEqual(["1", "Karyawan 1", "Perjalanan dinas Surabaya", "1.250.000", "", "", ""]);
    expect(redacted[8]?.[3]).toBe("2.480.000");
    expect(redacted[9]?.[3]).toBe("980.000");
    expect(redacted[10]?.[3]).toBe("4.710.000");
  });

  it("never redacts a header cell, in either block", () => {
    const { redacted } = scanFinanceTablePii({ rows: TWO_BLOCK_ROWS });
    expect(redacted[0]).toEqual(TWO_BLOCK_ROWS[0]);
    expect(redacted[6]).toEqual(TWO_BLOCK_ROWS[6]);
  });

  it("gives the same person the same pseudonym in both blocks", () => {
    const { redacted } = scanFinanceTablePii({ rows: TWO_BLOCK_ROWS });
    expect(redacted.slice(1, 4).map((row) => row[1])).toEqual(["Karyawan 1", "Karyawan 2", "Karyawan 3"]);
    expect(redacted.slice(7, 10).map((row) => row[1])).toEqual(["Karyawan 1", "Karyawan 2", "Karyawan 3"]);
  });

  it("masks the account number but leaves the bank's name, and keeps a row's own total label", () => {
    const { redacted } = scanFinanceTablePii({ rows: TWO_BLOCK_ROWS });
    expect(redacted[1]?.slice(2, 5)).toEqual(["[npwp]", "Bank Nusantara", "[account]"]);
    expect(redacted[4]?.[1]).toBe("TOTAL GAJI");
    expect(redacted[10]?.[1]).toBe("TOTAL REIMBURSEMENT");
  });

  it("leaves nothing of the originals anywhere in the scan", () => {
    const scanned = scanFinanceTablePii({ rows: TWO_BLOCK_ROWS });
    const serialized = JSON.stringify(scanned);
    for (const secret of TWO_BLOCK_SECRETS) {
      expect({ secret, leaked: serialized.includes(secret) }).toEqual({ secret, leaked: false });
    }
  });

  it("keeps every figure on the sheet, so the totals still add up after redaction", () => {
    const { redacted } = scanFinanceTablePii({ rows: TWO_BLOCK_ROWS });
    const amounts = redacted.flatMap((row) => row.filter((cell) => /^\d[\d.]*$/.test(cell) && cell.includes(".")));
    const before = TWO_BLOCK_ROWS.flatMap((row) => row.filter((cell) => /^\d[\d.]*$/.test(cell) && cell.includes(".")));
    expect(amounts).toEqual(before);
  });
});

describe("scanFinanceTablePii(rows)", () => {
  it("catches every kind in the payroll fixture", () => {
    const { hits } = scanFinanceTablePii({ rows: PAYROLL_ROWS });
    expect([...new Set(hits.map((hit) => hit.kind))].sort()).toEqual([
      "account",
      "email",
      "name",
      "nik",
      "npwp",
      "phone",
    ]);
  });

  it("redacts identifying columns wholesale and leaves nothing of the originals", () => {
    const { redacted, hits } = scanFinanceTablePii({ rows: PAYROLL_ROWS });
    const serialized = JSON.stringify({ redacted, hits });
    for (const secret of SECRETS) {
      expect({ secret, leaked: serialized.includes(secret) }).toEqual({ secret, leaked: false });
    }
    expect(redacted[1]?.slice(1, 7)).toEqual([
      "[nik]",
      "[npwp]",
      "[account]",
      "[phone]",
      "[email]",
      "Staf",
    ]);
  });

  it("gives each person a stable pseudonym so their rows still add up", () => {
    const { redacted } = scanFinanceTablePii({ rows: PAYROLL_ROWS });
    expect(redacted[0]?.[0]).toBe("Nama Karyawan");
    expect(redacted[1]?.[0]).toBe("Karyawan 1");
    expect(redacted[2]?.[0]).toBe("Karyawan 2");
    expect(redacted[3]?.[0]).toBe("Karyawan 1");
  });

  it("does not mutate the rows it was given", () => {
    const before = JSON.stringify(PAYROLL_ROWS);
    scanFinanceTablePii({ rows: PAYROLL_ROWS });
    expect(JSON.stringify(PAYROLL_ROWS)).toBe(before);
  });

  it("reports where a hit was, never what it said", () => {
    const { hits } = scanFinanceTablePii({ rows: PAYROLL_ROWS });
    const nik = hits.find((hit) => hit.kind === "nik");
    expect(nik?.cell).toEqual({ row: 1, column: 1, header: "NIK" });
    expect(nik?.preview).toBe("[nik]");
  });
});

describe("scanFinanceTablePii(figuresText)", () => {
  it("reads a pipe table with the same column rules and keeps the preamble line", () => {
    const text = [
      "Sheet: Payroll",
      "Nama | NIK | Gaji Pokok | Total",
      "Budi Santoso | 3273010101900001 | 8500000 | 10000000",
      "Siti Aminah | 3273014107950123 | 12000000 | 14000000",
    ].join("\n");
    const { redacted, hits } = scanFinanceTablePii({ figuresText: text });
    expect(redacted.split("\n")[0]).toBe("Sheet: Payroll");
    expect(redacted).toContain("Karyawan 1 | [nik] | 8500000 | 10000000");
    expect(redacted).toContain("Karyawan 2 | [nik] | 12000000 | 14000000");
    expect(redacted).not.toContain("Budi");
    expect(hits.some((hit) => hit.kind === "name")).toBe(true);
  });

  it("redacts a labelled line but never a labelled amount", () => {
    expect(scanFinanceTablePii({ figuresText: "Nama karyawan: Budi Santoso" }).redacted).toBe(
      "Nama karyawan: [name]",
    );
    // The label says "karyawan" and the value is money: the digits stay, because they are the brief.
    expect(scanFinanceTablePii({ figuresText: "Karyawan 1 (Jan): 12000000" }).redacted).toBe(
      "Karyawan 1 (Jan): 12000000",
    );
    expect(scanFinanceTablePii({ figuresText: "Penerima: 5000000" }).redacted).toBe("Penerima: 5000000");
  });

  it("leaves a pipe row's figures alone and scans only its label", () => {
    const text = [
      "Keterangan | 2024 | 2023",
      "Harga Pokok Penjualan | (23.960.000.000) | (4.025.000.000)",
      "Beban Bunga | (3.310.000.000) | (2.870.000.000)",
    ].join("\n");
    const { redacted, hits } = scanFinanceTablePii({ figuresText: text });
    expect(redacted).toBe(text);
    expect(hits).toEqual([]);
  });

  it("leaves a labelled figure alone and scans only the words before the colon", () => {
    for (const line of [
      "Harga Pokok Penjualan 2024: (23.960.000.000)",
      "Beban Bunga 2024: -3.310.000.000",
      "Kas: Rp (1.250.000.000)",
      "(23.960.000.000)",
    ]) {
      expect({ line, redacted: scanFinanceTablePii({ figuresText: line }).redacted }).toEqual({
        line,
        redacted: line,
      });
    }
  });

  it("still reads the label of a line whose value is a figure", () => {
    expect(scanFinanceTablePii({ figuresText: "Gaji budi@contoh.co.id: (8.500.000)" }).redacted).toBe(
      "Gaji [email]: (8.500.000)",
    );
  });

  it("masks free-text identifiers the shared scanner already knows", () => {
    const { redacted } = scanFinanceTablePii({
      figuresText: "Transfer ke budi@contoh.co.id, No. Rekening: 1234567890, HP 081234567890",
    });
    expect(redacted).toBe("Transfer ke [email], No. Rekening: [account], HP [phone]");
  });

  it("masks 16-digit NIKs in headerless pipe-delimited rows without touching amounts (SR-187)", () => {
    const text = [
      "1 | 3273010101900001 | 8.500.000",
      "2 | 3273014107950123 | 12.000.000",
    ].join("\n");
    const { redacted, hits } = scanFinanceTablePii({ figuresText: text });
    expect(redacted).toBe(["1 | [nik] | 8.500.000", "2 | [nik] | 12.000.000"].join("\n"));
    expect(hits.map((hit) => hit.kind)).toEqual(["nik", "nik"]);

    const noIndexCol = ["3273010101900001 | 1.250.000.000", "3273014107950123 | 2.500.000.000"].join("\n");
    expect(scanFinanceTablePii({ figuresText: noIndexCol }).redacted).toBe(
      ["[nik] | 1.250.000.000", "[nik] | 2.500.000.000"].join("\n"),
    );

    const singleLine = "1 | 3273010101900001 | 8.500.000";
    expect(scanFinanceTablePii({ figuresText: singleLine }).redacted).toBe("1 | [nik] | 8.500.000");
  });
});

describe("scanFinanceTablePii(lineItems)", () => {
  const items: LineItem[] = [
    { label: "Gaji Karyawan 1 (081234567890)", period: "Jan 2025", amount: 8500000, currency: "IDR", category: "opex" },
    { label: "Pendapatan", period: "2025", amount: 1250000000, currency: "IDR", category: "revenue" },
  ];

  it("masks labels and leaves every amount untouched", () => {
    const { redacted, hits } = scanFinanceTablePii({ lineItems: items });
    expect(redacted[0]?.label).toBe("Gaji Karyawan 1 ([phone])");
    expect(redacted[0]?.amount).toBe(8500000);
    expect(redacted[1]).toBe(items[1]);
    expect(hits.map((hit) => hit.kind)).toEqual(["phone"]);
  });

  it("does not mutate the items it was given", () => {
    const before = JSON.stringify(items);
    scanFinanceTablePii({ lineItems: items });
    expect(JSON.stringify(items)).toBe(before);
  });
});

describe("amount-looking PII regressions", () => {
  it("does not classify Credit Card, Debit Card, Corporate Email, or Community Phone as amount columns, while keeping salary_idr as an amount", () => {
    const scan = scanFinanceTablePii({
      rows: [
        ["Credit Card", "Debit Card", "Corporate Email", "Community Phone", "salary_idr"],
        ["378 282 246 310 005", "4532148803436464", "person@example.com", "+62 812 345 678", "Rp +23 960 000 000"],
      ],
    });
    expect(scan.redacted).toEqual([
      ["Credit Card", "Debit Card", "Corporate Email", "Community Phone", "salary_idr"],
      ["[card]", "[card]", "[email]", "[phone]", "Rp +23 960 000 000"],
    ]);
  });

  it("masks amount-shaped phones, cards, and wrapped NIKs outside amount columns", () => {
    const scan = scanFinanceTablePii({
      rows: [
        ["Item", "Notes"],
        ["phone", "+62 812 345 678"],
        ["card", "378 282 246 310 005"],
        ["rupiah-shaped nik", "Rp 3201010101900001"],
        ["bracketed nik", "(3201010101900001)"],
      ],
    });
    expect(scan.redacted).toEqual([
      ["Item", "Notes"],
      ["phone", "[phone]"],
      ["card", "[card]"],
      ["rupiah-shaped nik", "[nik]"],
      ["bracketed nik", "([nik])"],
    ]);
  });

  it("preserves signed space-grouped amounts under pure finance labels while masking mixed identifier labels and non-amount values", () => {
    const pasted = [
      "Revenue: +1 234 567 890",
      "Revenue: +1\u00a0234\u00a0567\u00a0890",
      "Pendapatan 2024: +23 960 000 000",
      "Revenue (budi@contoh.co.id): +1 234 567 890",
      "Beban Telepon: 1.500.000",
      "Balance inquiry phone: +1 234 567 890",
      "Total Phone: +1 234 567 890",
      "Total Card: 378 282 246 310 005",
      "Revenue: 378 282 246 310 005",
      "Contact: +62 812 345 678",
      "Notes: +1 212 555 019",
      "Customer Phone: +1 234 567 890",
    ].join("\n");
    const scan = scanFinanceTablePii({ figuresText: pasted });
    expect(scan.redacted).toBe(
      [
        "Revenue: +1 234 567 890",
        "Revenue: +1\u00a0234\u00a0567\u00a0890",
        "Pendapatan 2024: +23 960 000 000",
        "Revenue ([email]): +1 234 567 890",
        "Beban Telepon: 1.500.000",
        "Balance inquiry phone: [phone]",
        "Total Phone: [phone]",
        "Total Card: [card]",
        "Revenue: [card]",
        "Contact: [phone]",
        "Notes: [phone]",
        "Customer Phone: [phone]",
      ].join("\n"),
    );
  });

  it("preserves signed space-grouped amounts under Actual/Budget headers and pasted finance labels while keeping identifiers masked", () => {
    const sheet = scanFinanceTablePii({
      rows: [
        ["Item", "Actual", "Budget", "Variance", "Actual Phone", "Budget Email", "Sales Name", "Notes"],
        [
          "Sales",
          "+23 960 123 456",
          "+20 000 000 000",
          "+3 960 123 456",
          "+62 812 345 678",
          "sales@example.com",
          "Budi Santoso",
          "+23 960 123 456",
        ],
        [
          "COGS",
          "+12\u00a0345\u00a0678\u00a0901",
          "Rp +11 000 000 000",
          "+1 345 678 901",
          "+1 234 567 890",
          "ops@example.com",
          "Siti Aminah",
          "+62 812 345 678",
        ],
        [
          "Balance inquiry phone",
          "+1 234 567 890",
          "+1 212 555 0199",
          "378 282 246 310 005",
          "+1 234 567 890",
          "help@example.com",
          "Andi",
          "3273010101900001",
        ],
      ],
    });
    expect(sheet.redacted).toEqual([
      ["Item", "Actual", "Budget", "Variance", "Actual Phone", "Budget Email", "Sales Name", "Notes"],
      [
        "Sales",
        "+23 960 123 456",
        "+20 000 000 000",
        "+3 960 123 456",
        "[phone]",
        "[email]",
        "Karyawan 1",
        "[phone]",
      ],
      [
        "COGS",
        "+12\u00a0345\u00a0678\u00a0901",
        "Rp +11 000 000 000",
        "+1 345 678 901",
        "[phone]",
        "[email]",
        "Karyawan 2",
        "[phone]",
      ],
      [
        "Balance inquiry phone",
        "[phone]",
        "[phone]",
        "[card]",
        "[phone]",
        "[email]",
        "Karyawan 3",
        "[nik]",
      ],
    ]);

    const pasted = [
      "COGS: +23 960 123 456",
      "Sales: +1 234 567 890",
      "EBITDA: +1\u00a0234\u00a0567\u00a0890",
      "Actual: +23 960 123 456",
      "Budget: +12 345 678 901",
      "HPP: +9 876 543 210",
      "COGS: +1 212 555 0199",
      "Actual: 378 282 246 310 005",
      "Actual Phone: +23 960 123 456",
      "Sales Phone: +1 234 567 890",
      "Tax ID: +1 234 567 890",
    ].join("\n");
    expect(scanFinanceTablePii({ figuresText: pasted }).redacted).toBe(
      [
        "COGS: +23 960 123 456",
        "Sales: +1 234 567 890",
        "EBITDA: +1\u00a0234\u00a0567\u00a0890",
        "Actual: +23 960 123 456",
        "Budget: +12 345 678 901",
        "HPP: +9 876 543 210",
        "COGS: [phone]",
        "Actual: [card]",
        "Actual Phone: [phone]",
        "Sales Phone: [phone]",
        "Tax ID: [phone]",
      ].join("\n"),
    );
  });

  it("distinguishes telephone expenses, ledger-line names, payroll employee names, and stray phones under Actual/Budget", () => {
    // 1. P&L year columns with Beban Telepon row preserve signed amounts while masking Balance inquiry phone.
    const pnl = scanFinanceTablePii({
      rows: [
        ["Keterangan", "2024", "2023"],
        ["Beban Telepon", "+1 234 567 890", "+1 345 678 901"],
        ["Balance inquiry phone", "+1 234 567 890", "+1 345 678 901"],
      ],
    });
    expect(pnl.redacted).toEqual([
      ["Keterangan", "2024", "2023"],
      ["Beban Telepon", "+1 234 567 890", "+1 345 678 901"],
      ["Balance inquiry phone", "[phone]", "[phone]"],
    ]);

    // 2. Expense Name / Revenue Name keep ledger labels; Payroll Employee / Sales Name pseudonymize people; Gaji Karyawan keeps salary.
    const mixedHeaders = scanFinanceTablePii({
      rows: [
        ["Expense Name", "Revenue Name", "Payroll Employee", "Sales Name", "Gaji Karyawan"],
        ["Rent", "SaaS Subscriptions", "Budi Santoso", "Siti Aminah", "8.500.000"],
        ["Utilities", "Consulting", "Andi Kurniawan", "Dewi Anggraini", "12.000.000"],
      ],
    });
    expect(mixedHeaders.redacted).toEqual([
      ["Expense Name", "Revenue Name", "Payroll Employee", "Sales Name", "Gaji Karyawan"],
      ["Rent", "SaaS Subscriptions", "Karyawan 1", "Karyawan 2", "8.500.000"],
      ["Utilities", "Consulting", "Karyawan 3", "Karyawan 4", "12.000.000"],
    ]);

    // 3. Under Actual/Budget, non-financial rows (e.g. Vendor A, Acme Corp) still mask detected international phones.
    const phonesInBudget = scanFinanceTablePii({
      rows: [
        ["Item", "Actual", "Budget"],
        ["Sales", "+23 960 123 456", "+20 000 000 000"],
        ["Vendor A", "+62 812 345 678", "+1 234 567 890"],
      ],
    });
    expect(phonesInBudget.redacted).toEqual([
      ["Item", "Actual", "Budget"],
      ["Sales", "+23 960 123 456", "+20 000 000 000"],
      ["Vendor A", "[phone]", "[phone]"],
    ]);

    // 4. P&L expense categories (Utilities) preserve signed amounts under year headers while vendor
    //    rows even under an Operating Expenses section heading keep international phones masked;
    //    numeric NIKs/cards/phones in a Payroll Employee name column receive distinct parser-safe
    //    pseudonyms with their true detected identifier kind in hit metadata.
    const utilitiesAndVendorPhones = scanFinanceTablePii({
      rows: [
        ["Item", "2024", "2023"],
        ["Operating Expenses", "", ""],
        ["Utilities", "+23 960 123 456", "+21 345 678 901"],
        ["Vendor A", "+62 812 345 678", "+1 234 567 890"],
        ["Balance inquiry phone", "+1 234 567 890", "+1 345 678 901"],
      ],
    });
    expect(utilitiesAndVendorPhones.redacted).toEqual([
      ["Item", "2024", "2023"],
      ["Operating Expenses", "", ""],
      ["Utilities", "+23 960 123 456", "+21 345 678 901"],
      ["Vendor A", "[phone]", "[phone]"],
      ["Balance inquiry phone", "[phone]", "[phone]"],
    ]);

    const payrollNumericIds = scanFinanceTablePii({
      rows: [
        ["Payroll Employee", "Amount"],
        ["Budi Santoso", "8.500.000"],
        ["3273010101900001", "9.000.000"],
        ["3273014107950123", "9.250.000"],
        ["378 282 246 310 005", "9.500.000"],
        ["+62 812 345 678", "10.000.000"],
      ],
    });
    expect(payrollNumericIds.redacted).toEqual([
      ["Payroll Employee", "Amount"],
      ["Karyawan 1", "8.500.000"],
      ["Karyawan 2", "9.000.000"],
      ["Karyawan 3", "9.250.000"],
      ["Karyawan 4", "9.500.000"],
      ["Karyawan 5", "10.000.000"],
    ]);
    expect(payrollNumericIds.hits.map((h) => h.kind)).toEqual(["name", "nik", "nik", "card", "phone"]);

    // 5. Register-formatted lines (`Karyawan 1: 9000000 {Gross Pay=10000000; ...}`) survive a second
    //    figures-text redaction pass while PII inside the label, the lead value, or any brace entry
    //    (including bank-cued account numbers like `BCA: 1234567890` or `{BCA=1234567890}`) is masked.
    const registerText = [
      "Karyawan 1: 9000000 {Gross Pay=10000000; Tax Withheld=1000000; Net Pay=9000000; +Reimbursement=500000}",
      "Karyawan 2 (budi@contoh.co.id): 10800000 {Gross Pay=12000000; Net Pay=10800000}",
      "Karyawan 3: 9000000 {Phone=+62 812 345 678}",
      "Karyawan 4: 9000000 {Gross Pay=3273010101900001}",
      "Karyawan 5: Budi Santoso",
      "BCA: 1234567890 {Gross Pay=10000000; Net Pay=9000000}",
      "Bank Mandiri (Payroll): 9876543210123 {Gross Pay=12000000}",
      "Karyawan 6: 9000000 {BCA=1234567890; +Mandiri=9876543210123; Gross Pay=10000000}",
      "Vendor A: 9000000 {BCA=1234567890; No. HP=1234567890; Bank Account=1234560000; Gross Pay=10000000}",
      "No. Rekening: 1234567890 {Gross Pay=10000000; Net Pay=9000000}",
    ].join("\n");
    const registerScan = scanFinanceTablePii({ figuresText: registerText });
    expect(registerScan.redacted).toBe(
      [
        "Karyawan 1: 9000000 {Gross Pay=10000000; Tax Withheld=1000000; Net Pay=9000000; +Reimbursement=500000}",
        "Karyawan 2 ([email]): 10800000 {Gross Pay=12000000; Net Pay=10800000}",
        "Karyawan 3: 9000000 {Phone=[phone]}",
        "Karyawan 4: 9000000 {Gross Pay=[nik]}",
        "Karyawan 5: [name]",
        "BCA: [account] {Gross Pay=10000000; Net Pay=9000000}",
        "Bank Mandiri (Payroll): [account] {Gross Pay=12000000}",
        "Karyawan 6: 9000000 {BCA=[account]; +Mandiri=[account]; Gross Pay=10000000}",
        "Vendor A: 9000000 {BCA=[account]; No. HP=[phone]; Bank Account=[account]; Gross Pay=10000000}",
        "No. Rekening: [account] {Gross Pay=10000000; Net Pay=9000000}",
      ].join("\n"),
    );
    expect(registerScan.redacted).not.toContain("1234567890");
    expect(registerScan.redacted).not.toContain("9876543210123");
    expect(registerScan.redacted).not.toContain("1234560000");

    // 6. Bank-cued plain lines and sheet columns mask account numbers while keeping formatted or
    //    round bank balances and explicit `Saldo Rekening` balances intact.
    const bankLines = [
      "BCA: 1234567890",
      "Bank BCA: 1234567890",
      "BCA (Utama): 1234567890",
      "Mandiri: 9876543210123",
      "BCA: 1.250.000.000",
      "BCA: 1250000000",
      "Saldo Rekening: 1250000000",
    ].join("\n");
    expect(scanFinanceTablePii({ figuresText: bankLines }).redacted).toBe(
      [
        "BCA: [account]",
        "Bank BCA: [account]",
        "BCA (Utama): [account]",
        "Mandiri: [account]",
        "BCA: 1.250.000.000",
        "BCA: 1250000000",
        "Saldo Rekening: 1250000000",
      ].join("\n"),
    );

    const bankColumnSheet = scanFinanceTablePii({
      rows: [
        ["Payroll Employee", "BCA", "Bank", "Number", "Gross Pay"],
        ["Budi Santoso", "1234567890", "Mandiri", "9876543210123", "10.000.000"],
        ["Siti Aminah", "1234560000", "BNI", "0123450000", "12.000.000"],
        ["Cash Balance", "1.250.000.000", "BRI", "1250000000", "5.000.000"],
      ],
    });
    expect(bankColumnSheet.redacted).toEqual([
      ["Payroll Employee", "BCA", "Bank", "Number", "Gross Pay"],
      ["Karyawan 1", "[account]", "Mandiri", "[account]", "10.000.000"],
      ["Karyawan 2", "[account]", "BNI", "[account]", "12.000.000"],
      ["Karyawan 3", "1.250.000.000", "BRI", "1250000000", "5.000.000"],
    ]);

    // 7. Word-bounded account headers keep `BCA November Balance`, `Account November Balance`, and
    //    `Bank Notes` out of account masking; bank transaction sheets (`Bank | Withdrawal | Deposit`)
    //    keep transaction figures intact; and pasted payroll registers mask bank-cued account numbers
    //    ending in `0000` (even when prose fallback is needed).
    for (const header of ["BCA November Balance", "Account November Balance", "Bank Notes", "Bank Accounting"]) {
      expect({ header, kind: classifyFinanceHeader(header) }).toEqual({ header, kind: null });
    }
    expect(financeHeaderIsAmount("BCA November Balance")).toBe(true);
    expect(financeHeaderIsAmount("Withdrawal")).toBe(true);
    expect(financeHeaderIsAmount("Deposit")).toBe(true);

    const novemberBalanceSheet = scanFinanceTablePii({
      rows: [
        ["Item", "BCA November Balance", "Account November Balance"],
        ["Operating Cash", "1250123456", "9876543210"],
      ],
    });
    expect(novemberBalanceSheet.redacted).toEqual([
      ["Item", "BCA November Balance", "Account November Balance"],
      ["Operating Cash", "1250123456", "9876543210"],
    ]);
    expect(novemberBalanceSheet.hits).toEqual([]);

    const bankTxSheet = scanFinanceTablePii({
      rows: [
        ["Bank", "Withdrawal", "Deposit", "Custom Flow"],
        ["BCA", "1250123456", "1375123456", "1122334455"],
        ["Mandiri", "500123456", "600123456", "2233445566"],
      ],
    });
    expect(bankTxSheet.redacted).toEqual([
      ["Bank", "Withdrawal", "Deposit", "Custom Flow"],
      ["BCA", "1250123456", "1375123456", "1122334455"],
      ["Mandiri", "500123456", "600123456", "2233445566"],
    ]);
    expect(bankTxSheet.hits).toEqual([]);

    const zeroTailRegister = [
      "Karyawan 1: 9000000 {BCA=1234560000; Gross Pay=10000000}",
      "Karyawan 2: 10800000 {Payroll BCA=9876540000; BCA / Payroll=5566770000; Mandiri=1234567890000; Gross Pay=12000000}",
      "Vendor A: pending {BCA=1122330000; Note=manual review}",
      "BCA: 1234560000 {Gross Pay=10000000; Net Pay=9000000}",
      "Transfer BCA: 1234560000",
      "BCA Destination: 4455660000",
      "Payroll BCA: 1234560000",
      "BCA_Payroll: 1234560000",
      "BCA / Payroll: 3344550000",
      "BCA_Payroll: 1,234,560,000",
      "BCA_Payroll (Jan): 1,234,560,000",
      "Rekening Bank: 1,250,000,000",
      "BCA_Payroll: 1234560000 [[Amount]]",
      "Rekening Bank: 1234567890 [[Amount]]",
      "BCA: 1234567890 [[Amount]]",
      "No. Rekening: 1234567890 [[Amount]]",
      "BCA: 1375123456 {Withdrawal=1250123456; Deposit=1375123456}",
    ].join("\n");
    const zeroTailScan = scanFinanceTablePii({ figuresText: zeroTailRegister });
    expect(zeroTailScan.redacted).toBe(
      [
        "Karyawan 1: 9000000 {BCA=[account]; Gross Pay=10000000}",
        "Karyawan 2: 10800000 {Payroll BCA=[account]; BCA / Payroll=[account]; Mandiri=[account]; Gross Pay=12000000}",
        "Vendor A: pending {BCA=[account]; Note=manual review}",
        "BCA: [account] {Gross Pay=10000000; Net Pay=9000000}",
        "Transfer BCA: [account]",
        "BCA Destination: [account]",
        "Payroll BCA: [account]",
        "BCA_Payroll: [account]",
        "BCA / Payroll: [account]",
        "BCA_Payroll: 1,234,560,000",
        "BCA_Payroll (Jan): 1,234,560,000",
        "Rekening Bank: 1,250,000,000",
        "BCA_Payroll: [account] [[Amount]]",
        "Rekening Bank: [account]",
        "BCA: [account] [[Amount]]",
        "No. Rekening: [account]",
        "BCA: 1375123456 {Withdrawal=1250123456; Deposit=1375123456}",
      ].join("\n"),
    );
    expect(zeroTailScan.redacted).not.toContain("9876540000");
    expect(zeroTailScan.redacted).not.toContain("5566770000");
    expect(zeroTailScan.redacted).not.toContain("4455660000");
    expect(zeroTailScan.redacted).not.toContain("3344550000");
    expect(zeroTailScan.redacted).not.toContain("1234567890000");
    expect(zeroTailScan.redacted).not.toContain("1122330000");

    // 8. Bank movement headings (`BCA Payment`, `BRI Payout`, `Payment BCA`) take precedence over
    //    ambiguous bank-name cues in both sheets and registers; custom bank register lead columns
    //    (`Reversal`, `CustomNet`) survive second-pass redaction; and payroll sheets placing account
    //    numbers beside bank names under `Destination` mask those accounts.
    const branchPayments = scanFinanceTablePii({
      rows: [
        ["Branch", "BCA Payment", "BRI Payout", "Payment BCA"],
        ["Jakarta", "1234560000", "9876540000", "1234567890"],
      ],
    });
    expect(branchPayments.redacted).toEqual([
      ["Branch", "BCA Payment", "BRI Payout", "Payment BCA"],
      ["Jakarta", "1234560000", "9876540000", "1234567890"],
    ]);
    expect(branchPayments.hits).toEqual([]);

    const customBankRegister = [
      "Jakarta: 9876540000 {BCA Payment=1234560000; BRI Payout=9876540000}",
      "BCA: 1122300000 {Withdrawal=1250000000; Deposit=1375000000; Reversal=1122300000}",
      "BCA: 1122300000 {Withdrawal=1250000000; CustomNet=1122300000}",
    ].join("\n");
    expect(scanFinanceTablePii({ figuresText: customBankRegister }).redacted).toBe(customBankRegister);

    const payrollDestinationSheet = scanFinanceTablePii({
      rows: [
        ["Payroll Employee", "Bank", "Destination", "Gross Pay", "Net Pay"],
        ["Budi Santoso", "BCA", "1234567890", "10000000", "9000000"],
        ["Siti Aminah", "Mandiri", "9876540000123", "12000000", "10800000"],
        ["Andi Kurniawan", "DBS", "1122334455", "8000000", "7200000"],
      ],
    });
    expect(payrollDestinationSheet.redacted).toEqual([
      ["Payroll Employee", "Bank", "Destination", "Gross Pay", "Net Pay"],
      ["Karyawan 1", "BCA", "[account]", "10000000", "9000000"],
      ["Karyawan 2", "Mandiri", "[account]", "12000000", "10800000"],
      ["Karyawan 3", "DBS", "[account]", "8000000", "7200000"],
    ]);

    // 9. Bank-prefixed financial columns (`BCA Loan`, `BCA Credit Line`) and payroll net-pay
    //    columns immediately after `Bank` (`Take Home`, `Custom Net`) are never misclassified as
    //    accounts, and sparse bank registers with a single recognized amount entry (`{Deposit=...}`)
    //    preserve their lead figure.
    const branchLoans = scanFinanceTablePii({
      rows: [
        ["Branch", "BCA Loan", "BCA Credit Line", "BCA"],
        ["Jakarta", "1250000000", "2345678901", "1234560000"],
      ],
    });
    expect(branchLoans.redacted).toEqual([
      ["Branch", "BCA Loan", "BCA Credit Line", "BCA"],
      ["Jakarta", "1250000000", "2345678901", "[account]"],
    ]);

    const underscoredBankAccounts = scanFinanceTablePii({
      rows: [
        ["Label", "Number"],
        ["BCA_A/C", "1234560000"],
        ["A/C_Mandiri", "9876540000123"],
        ["BCA (Interest_A/C)", "1234567890"],
        ["BCA (Interest_A/C)", "5566770000"],
      ],
    });
    expect(underscoredBankAccounts.redacted).toEqual([
      ["Label", "Number"],
      ["BCA_A/C", "[account]"],
      ["A/C_Mandiri", "[account]"],
      ["BCA (Interest_A/C)", "[account]"],
      ["BCA (Interest_A/C)", "[account]"],
    ]);
    expect(scanFinanceTablePii({ figuresText: "BCA_Payroll: 1234560000" }).redacted).toBe("BCA_Payroll: [account]");
    expect(scanFinanceTablePii({ figuresText: "BCA (Interest_A/C): 1234567890" }).redacted).toBe(
      "BCA (Interest_A/C): [account]",
    );
    expect(scanFinanceTablePii({ figuresText: "BCA (Credit Card Interest): 1255123456" }).redacted).toBe(
      "BCA (Credit Card Interest): 1255123456",
    );

    // 10. Ledger statement labels (`Rekening Koran`) and currency- or thousands-grouped balances
    //     (`Rekening Bank: 1.250.000.000`, `Rekening Bank: Rp 1.250.000.000`) are preserved, while
    //     bare account numbers under `Rekening Bank` or explicit account numbers under `No. Rekening`
    //     mask to `[account]`.
    const ledgerDetailsSheet = scanFinanceTablePii({
      rows: [
        ["Item", "Details"],
        ["Rekening Koran", "Rp 125.512.345"],
        ["Rekening Bank", "Rp 1.250.000.000"],
        ["Rekening Bank", "1.250.000.000"],
        ["Rekening Bank", "1234567890"],
        ["No. Rekening", "1234567890"],
      ],
    });
    expect(ledgerDetailsSheet.redacted).toEqual([
      ["Item", "Details"],
      ["Rekening Koran", "Rp 125.512.345"],
      ["Rekening Bank", "Rp 1.250.000.000"],
      ["Rekening Bank", "1.250.000.000"],
      ["Rekening Bank", "[account]"],
      ["No. Rekening", "[account]"],
    ]);
    expect(
      scanFinanceTablePii({
        figuresText: [
          "Rekening Bank: 1234567890",
          "Rekening Bank: 1234560000",
          "Rekening Bank: 012.345.678",
          "No. Rekening: 1.250.000.000",
          "Rekening No.: 1.250.000.000",
          "Acct No.: 1.250.000.000",
          "Acct: 1.250.000.000",
          "A/C No.: 1.250.000.000",
          "Rekening Bank: 1.250.000.000",
          "Rekening Bank: 1,250,000,000",
          "Rekening Bank: Rp 1.250.000.000",
          "Saldo Rekening No. 1: 1250000000",
        ].join("\n"),
      }).redacted,
    ).toBe(
      [
        "Rekening Bank: [account]",
        "Rekening Bank: [account]",
        "Rekening Bank: [account]",
        "No. Rekening: [account]",
        "Rekening No.: [account]",
        "Acct No.: [account]",
        "Acct: [account]",
        "A/C No.: [account]",
        "Rekening Bank: 1.250.000.000",
        "Rekening Bank: 1,250,000,000",
        "Rekening Bank: Rp 1.250.000.000",
        "Saldo Rekening No. 1: 1250000000",
      ].join("\n"),
    );

    const ordinalBalanceSheet = scanFinanceTablePii({
      rows: [
        ["Item", "Saldo Rekening No. 1", "Rekening No."],
        ["Kas Utama", "Rp 1250000000", "1234567890"],
        ["Kas Cadangan", "Rp 250000000", "9876543210"],
      ],
    });
    expect(ordinalBalanceSheet.redacted).toEqual([
      ["Item", "Saldo Rekening No. 1", "Rekening No."],
      ["Kas Utama", "Rp 1250000000", "[account]"],
      ["Kas Cadangan", "Rp 250000000", "[account]"],
    ]);

    // 11. Explicit person nouns (`Department Employee Name`, `Project Staff Name`) always
    //     pseudonymize even alongside org qualifiers while `Department Name`, `Employee Department`,
    //     `Employee Division`, and `Employee Role` stay intact, and phone compensation columns
    //     (`Mobile Allowance`, `Telephone Allowance`) stay amounts while explicit phone-number
    //     columns (`Mobile Phone Number`) mask to `[phone]`.
    const deptAndMobileAllowance = scanFinanceTablePii({
      rows: [
        [
          "Department Name",
          "Employee Department",
          "Employee Role",
          "Department Employee Name",
          "Mobile Allowance",
          "Telephone Allowance",
          "Mobile Phone Number",
          "Net Pay",
        ],
        ["Finance", "FP&A", "Analyst", "Budi Santoso", "100000", "150000", "081234567890", "9000000"],
        ["Engineering", "Platform", "Lead", "Siti Aminah", "200000", "250000", "081298765432", "12000000"],
      ],
    });
    expect(deptAndMobileAllowance.redacted).toEqual([
      [
        "Department Name",
        "Employee Department",
        "Employee Role",
        "Department Employee Name",
        "Mobile Allowance",
        "Telephone Allowance",
        "Mobile Phone Number",
        "Net Pay",
      ],
      ["Finance", "FP&A", "Analyst", "Karyawan 1", "100000", "150000", "[phone]", "9000000"],
      ["Engineering", "Platform", "Lead", "Karyawan 2", "200000", "250000", "[phone]", "12000000"],
    ]);
    for (const nonPersonHeader of [
      "Employee Department",
      "Employee Division",
      "Departemen Karyawan",
      "Employee Cost Center",
      "Employee Role",
      "Jabatan Karyawan",
      "Employee Branch",
      "Branch Name",
      "Team Name",
      "Location Name",
      "Role Name",
      "Contractor Expense Name",
      "Name of Contractor Expense",
      "Nama Beban Kontraktor",
    ]) {
      expect(classifyFinanceHeader(nonPersonHeader)).toBeNull();
    }
    for (const qualifiedPersonHeader of [
      "Project Staff",
      "Department Employee",
      "Branch Staff",
      "Division Employee",
      "Account Payee",
      "Karyawan Proyek",
      "Pegawai Departemen",
      "Branch Manager Name",
      "Name of Branch Manager",
      "Branch Manager (Full Name)",
      "Department Manager Name",
      "Project Manager Name",
      "Project Contractor Name",
      "Team Lead Name",
      "Account Contact Name",
      "Nama Manajer Cabang",
    ]) {
      expect(classifyFinanceHeader(qualifiedPersonHeader)).toBe("name");
    }
    expect(
      scanFinanceTablePii({
        figuresText: [
          "Name of Branch Manager: Budi Santoso",
          "Branch Manager (Full Name): Siti Aminah",
        ].join("\n"),
      }).redacted,
    ).toBe(["Name of Branch Manager: [name]", "Branch Manager (Full Name): [name]"].join("\n"));
    expect(
      scanFinanceTablePii({
        rows: [
          ["Project Staff", "Branch Manager Name", "Employee Department", "Net Pay"],
          ["Budi Santoso", "SITI AMINAH", "Engineering", "9000000"],
        ],
      }).redacted,
    ).toEqual([
      ["Project Staff", "Branch Manager Name", "Employee Department", "Net Pay"],
      ["Karyawan 1", "Karyawan 2", "Engineering", "9000000"],
    ]);

    const phoneBillsAndExplicitNumbers = scanFinanceTablePii({
      rows: [
        ["Department Employee Name", "Mobile Bill", "Tagihan Telepon", "Billing Mobile Number"],
        ["Budi Santoso", "175000", "225000", "081234567890"],
      ],
    });
    expect(phoneBillsAndExplicitNumbers.redacted).toEqual([
      ["Department Employee Name", "Mobile Bill", "Tagihan Telepon", "Billing Mobile Number"],
      ["Karyawan 1", "175000", "225000", "[phone]"],
    ]);

    // Headerless two-row key-value tables must still mask row 0 identifiers (both bank account
    // rows and person-name rows) rather than treating row 0 as an inert table header.
    expect(
      scanFinanceTablePii({
        rows: [
          ["BCA", "1234567890"],
          ["Mandiri", "9876543210"],
        ],
      }).redacted,
    ).toEqual([
      ["BCA", "[account]"],
      ["Mandiri", "[account]"],
    ]);
    expect(
      scanFinanceTablePii({
        rows: [
          ["Employee Name", "Budi Santoso"],
          ["Account", "1234567890"],
        ],
      }).redacted,
    ).toEqual([
      ["Employee Name", "[name]"],
      ["Account", "[account]"],
    ]);
    expect(
      scanFinanceTablePii({
        rows: [
          ["Nama Karyawan", "Jabatan"],
          ["Budi Santoso", "Manager"],
        ],
      }).redacted,
    ).toEqual([
      ["Nama Karyawan", "Jabatan"],
      ["Karyawan 1", "Manager"],
    ]);

    // Employee account-number columns must classify as `"account"` (never `"name"`) so bare
    // account digits are masked as `[account]` instead of preserved, while explicit
    // account-holder name columns (`Employee Bank Account Name`, `Payee Account Name`,
    // `Account Holder Name`, `Nama Pemilik Rekening`) classify as `"name"` so payee payouts keep
    // distinct pseudonyms instead of `[account]`.
    for (const header of [
      "Employee Account Number",
      "Rekening Karyawan",
      "Staff Bank Account",
      "Payee Account No.",
      "Bank Account Holder #",
      "Bank Account Holder ID",
      "Account Holder #",
      "Account Holder ID",
    ]) {
      expect(classifyFinanceHeader(header)).toBe("account");
    }
    for (const header of [
      "Employee Bank Account Name",
      "Bank Account Holder Name",
      "Payee Account Name",
      "Account Holder Name",
      "Account Holder Name (as on ID)",
      "Nama Pemilik Rekening",
      "Nama Pemilik Rekening (sesuai KTP)",
    ]) {
      expect(classifyFinanceHeader(header)).toBe("name");
    }
    expect(
      scanFinanceTablePii({
        figuresText: [
          "Account Holder Name (as on ID): Budi Santoso",
          "Nama Pemilik Rekening (sesuai KTP): Siti Aminah",
          "Account Holder Name & ID: Andi Wijaya",
          "Account Holder Name & ID: 1234567890",
        ].join("\n"),
      }).redacted,
    ).toBe(
      [
        "Account Holder Name (as on ID): [name]",
        "Nama Pemilik Rekening (sesuai KTP): [name]",
        "Account Holder Name & ID: [name]",
        "Account Holder Name & ID: [account]",
      ].join("\n"),
    );
    expect(
      scanFinanceTablePii({
        rows: [
          ["Employee Bank Account Name", "Employee Account Number", "Bank Account Holder #", "Bank Account Holder ID", "Net Pay"],
          ["Budi Santoso", "1234567890", "884422110", "773311990", "9000000"],
        ],
      }).redacted,
    ).toEqual([
      ["Employee Bank Account Name", "Employee Account Number", "Bank Account Holder #", "Bank Account Holder ID", "Net Pay"],
      ["Karyawan 1", "[account]", "[account]", "[account]", "9000000"],
    ]);

    // Genuine tables with a short numeric heading (`1`) beside period/amount columns keep their
    // column rules so signed space-grouped amounts on financial rows are not masked as phones.
    expect(
      scanFinanceTablePii({
        rows: [
          ["Item", "2024", "2025", "1"],
          ["Revenue", "+23 960 123 456", "5000000", "2"],
        ],
      }).redacted,
    ).toEqual([
      ["Item", "2024", "2025", "1"],
      ["Revenue", "+23 960 123 456", "5000000", "2"],
    ]);
    expect(
      scanFinanceTablePii({
        rows: [
          ["Item", "Actual", "1"],
          ["Revenue", "+23 960 123 456", "2"],
        ],
      }).redacted,
    ).toEqual([
      ["Item", "Actual", "1"],
      ["Revenue", "+23 960 123 456", "2"],
    ]);

    const payrollTakeHome = scanFinanceTablePii({
      rows: [
        ["Employee", "Gross Pay", "Bank", "Take Home", "Custom Net"],
        ["Budi Santoso", "1300000000", "BCA", "1234560000", "1234567890"],
      ],
    });
    expect(payrollTakeHome.redacted).toEqual([
      ["Employee", "Gross Pay", "Bank", "Take Home", "Custom Net"],
      ["Karyawan 1", "1300000000", "BCA", "1234560000", "1234567890"],
    ]);

    const sparseBankRegister = [
      "BCA: 1375000000 {Deposit=1375000000}",
      "BCA: 1375123456 {Deposit=1375123456}",
      "BCA: 1234567890 {Ref=1234567890}",
    ].join("\n");
    expect(scanFinanceTablePii({ figuresText: sparseBankRegister }).redacted).toBe(
      [
        "BCA: 1375000000 {Deposit=1375000000}",
        "BCA: 1375123456 {Deposit=1375123456}",
        "BCA: [account] {Ref=1234567890}",
      ].join("\n"),
    );
  });
});
