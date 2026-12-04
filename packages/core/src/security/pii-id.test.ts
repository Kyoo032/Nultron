import { describe, expect, it } from "vitest";
import { ID_PROVINCE_CODES, isNikDigits, isNpwpDigits, scanIndonesianIds } from "./pii-id";

/** Invented numbers only. `99` is the reserved synthetic province code; the rest are format samples. */
const NIK_MALE = "3273010101900001";
const NIK_FEMALE = "3273014107950123";
const NIK_SYNTHETIC = "9901011505880042";
const NPWP_DOTTED = "09.254.294.3-407.000";

describe("isNikDigits", () => {
  it("accepts a well-formed NIK for either sex and the synthetic region", () => {
    expect(isNikDigits(NIK_MALE)).toBe(true);
    expect(isNikDigits(NIK_FEMALE)).toBe(true);
    expect(isNikDigits(NIK_SYNTHETIC)).toBe(true);
    expect(ID_PROVINCE_CODES.has("99")).toBe(true);
  });

  it("refuses anything that is not sixteen digits", () => {
    expect(isNikDigits("327301010190000")).toBe(false);
    expect(isNikDigits("32730101019000012")).toBe(false);
    expect(isNikDigits("32730101019000a1")).toBe(false);
  });

  it("refuses an impossible province, regency, district, day or month", () => {
    expect(isNikDigits("2273010101900001")).toBe(false); // province 22 is not assigned
    expect(isNikDigits("3200010101900001")).toBe(false); // regency 00
    expect(isNikDigits("3273000101900001")).toBe(false); // district 00
    expect(isNikDigits("3273013201900001")).toBe(false); // day 32
    expect(isNikDigits("3273013001900001")).toBe(true); // day 30, month 01
    expect(isNikDigits("3273013102900001")).toBe(false); // 31 February
    expect(isNikDigits("3273010113900001")).toBe(false); // month 13
  });

  it("refuses a round serial unless the number was labelled", () => {
    // 1250000000000000-style totals end in zeros; a registration serial runs 0001-9999.
    expect(isNikDigits("3273010101902000")).toBe(false);
    expect(isNikDigits("3273010101902000", { labelled: true })).toBe(true);
    expect(isNikDigits("3273010101900000", { labelled: true })).toBe(false); // serial 0000 is never valid
  });
});

describe("isNpwpDigits", () => {
  it("accepts fifteen or sixteen digits and nothing else", () => {
    expect(isNpwpDigits("092542943407000")).toBe(true);
    expect(isNpwpDigits("0925429434070001")).toBe(true);
    expect(isNpwpDigits("09254294340700")).toBe(false);
    expect(isNpwpDigits("09254294340700012")).toBe(false);
  });
});

describe("scanIndonesianIds", () => {
  it("finds a dotted NPWP with no label at all", () => {
    const hits = scanIndonesianIds(`Wajib pajak ${NPWP_DOTTED} terdaftar`);
    expect(hits).toEqual([{ kind: "npwp", match: NPWP_DOTTED, index: "Wajib pajak ".length }]);
  });

  it("finds a labelled NIK and NPWP and spans only the number", () => {
    const hits = scanIndonesianIds(`NIK: ${NIK_MALE}\nNPWP: 09.254.294.3-407.000`);
    expect(hits.map((hit) => hit.kind).sort()).toEqual(["nik", "npwp"]);
    expect(hits.find((hit) => hit.kind === "nik")?.match).toBe(NIK_MALE);
    expect(hits.find((hit) => hit.kind === "nik")?.index).toBe("NIK: ".length);
  });

  it("finds a bare NIK on structure alone", () => {
    expect(scanIndonesianIds(`Karyawan ${NIK_SYNTHETIC} aktif`)).toEqual([
      { kind: "nik", match: NIK_SYNTHETIC, index: "Karyawan ".length },
    ]);
  });

  it("finds 08xx local phones in both spaced and bare form", () => {
    expect(scanIndonesianIds("HP 081234567890").map((hit) => hit.kind)).toEqual(["phone"]);
    expect(scanIndonesianIds("HP 0812-3456-7890").map((hit) => hit.kind)).toEqual(["phone"]);
  });

  it("finds an account number only when the cue sits right before the digits", () => {
    expect(scanIndonesianIds("No. Rekening: 1234567890").map((hit) => hit.kind)).toEqual(["account"]);
    expect(scanIndonesianIds("norek 8830011223").map((hit) => hit.kind)).toEqual(["account"]);
    expect(scanIndonesianIds("A/C 0123456789").map((hit) => hit.kind)).toEqual(["account"]);
    // A word between the cue and the number means the number is an amount, not an account.
    expect(scanIndonesianIds("Rekening Bank: 1250000000")).toEqual([]);
    expect(scanIndonesianIds("Accounts payable 450000000")).toEqual([]);
    expect(scanIndonesianIds("Accounts receivable 1250000000")).toEqual([]);
  });

  it("finds account numbers when a recognized bank name sits between the cue and digits", () => {
    expect(scanIndonesianIds("Rekening BCA 1234567890")).toEqual([
      { kind: "account", match: "1234567890", index: "Rekening BCA ".length },
    ]);
    expect(scanIndonesianIds("No. Rek Mandiri: 1370004567890")).toEqual([
      { kind: "account", match: "1370004567890", index: "No. Rek Mandiri: ".length },
    ]);
    expect(scanIndonesianIds("No. Rekening BNI 0123-456-789")).toEqual([
      { kind: "account", match: "0123-456-789", index: "No. Rekening BNI ".length },
    ]);
  });

  it("finds safe unlabelled bank accounts (bank-cued, bank-grouped, IBAN) without touching amounts or cards", () => {
    expect(scanIndonesianIds("Transfer ke 1370004567891")).toEqual([
      { kind: "account", match: "1370004567891", index: "Transfer ke ".length },
    ]);
    expect(scanIndonesianIds("BCA 1234567890")).toEqual([
      { kind: "account", match: "1234567890", index: "BCA ".length },
    ]);
    expect(scanIndonesianIds("Kirim ke 9000-1234-0001 segera")).toEqual([
      { kind: "account", match: "9000-1234-0001", index: "Kirim ke ".length },
    ]);
    expect(scanIndonesianIds("IBAN: DE89 3704 0044 0532 0130 00")).toEqual([
      { kind: "account", match: "DE89 3704 0044 0532 0130 00", index: "IBAN: ".length },
    ]);
    expect(scanIndonesianIds("Wire to GB29NWBK60161331926819")).toEqual([
      { kind: "account", match: "GB29NWBK60161331926819", index: "Wire to ".length },
    ]);
    expect(scanIndonesianIds("rekening BCA saya 1234567890")).toEqual([
      { kind: "account", match: "1234567890", index: "rekening BCA saya ".length },
    ]);
    expect(scanIndonesianIds("my BCA account is 1234567890")).toEqual([
      { kind: "account", match: "1234567890", index: "my BCA account is ".length },
    ]);
    expect(scanIndonesianIds("transfer Rp 1.500.000 ke 1234567890")).toEqual([
      { kind: "account", match: "1234567890", index: "transfer Rp 1.500.000 ke ".length },
    ]);
    expect(scanIndonesianIds("transfer ke 123456789")).toEqual([
      { kind: "account", match: "123456789", index: "transfer ke ".length },
    ]);
    expect(scanIndonesianIds("wire to 123456789")).toEqual([
      { kind: "account", match: "123456789", index: "wire to ".length },
    ]);

    expect(scanIndonesianIds("Rp 1.500.000")).toEqual([]);
    expect(scanIndonesianIds("revenue grew to 123456789")).toEqual([]);
    expect(scanIndonesianIds("naik ke 123456789")).toEqual([]);

    // Never mask amounts, round totals, grouped thousands, bare 16-digit runs, or cards
    expect(scanIndonesianIds("Transfer Rp 1.250.000.000")).toEqual([]);
    expect(scanIndonesianIds("Transfer Saldo 1234567890")).toEqual([]);
    expect(scanIndonesianIds("BCA 1250000000")).toEqual([]);
    expect(scanIndonesianIds("1234567890123456")).toEqual([]);
    expect(scanIndonesianIds("Transfer 4111-1111-1111-1111")).toEqual([]);
    expect(scanIndonesianIds("Call 415-555-2671 or 021-5551234")).toEqual([]);
  });

  it("keeps financial figures out of transfer and bank account cues", () => {
    const amounts = [
      "Set the budget to 125500123 rupiah",
      "Set the budget to 125500123",
      "Pay 125500123 rupiah to the supplier",
      "Pay 125500123",
      "BCA dividends were 125500123 rupiah",
      "BCA dividends were 125500123",
      "Transfer ke 125500123 rupiah",
      "Rekening 125500123 rupiah",
      "Transfer 125500123",
      "Wire 125500123 usd",
      "Send 125500123 dollars",
      "Transfer 125500123 juta",
      "Transfer 125500123 miliar",
      "Transfer 125500123 ribu",
    ];
    for (const line of amounts) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({ line, hits: [] });
    }

    expect(scanIndonesianIds("Pay to 125500123")).toEqual([
      { kind: "account", match: "125500123", index: "Pay to ".length },
    ]);
    expect(scanIndonesianIds("BCA account 125500123")).toEqual([
      { kind: "account", match: "125500123", index: "BCA account ".length },
    ]);
    const mixed = "Transfer 125500123 rupiah ke 987654321";
    expect(scanIndonesianIds(mixed)).toEqual([
      { kind: "account", match: "987654321", index: mixed.indexOf("987654321") },
    ]);
  });

  it("recognizes a transfer cue wrapped across one newline without trusting weak line endings", () => {
    const wrapped = [
      "Transfer ke:\n1234567890",
      "Transfer ke BCA:\n1234567890",
      "Transfer ke rekening BCA:\n1234567890",
      "No. Rekening:\n1234567890",
      "No. Rekening:\n1234560000",
      "BCA account\n1234567890",
      "transfer Rp 1.500.000 ke\n1234567890",
    ];
    for (const line of wrapped) {
      const expectedMatch = line.endsWith("1234560000") ? "1234560000" : "1234567890";
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [{ kind: "account", match: expectedMatch, index: line.indexOf(expectedMatch) }],
      });
    }

    // Wrapped account followed by a separate numeric line must NOT swallow the next line's amount (LF and CRLF).
    for (const sep of ["\n", "\r\n"]) {
      const multi = `No. Rekening:${sep}1234567890${sep}1250000000`;
      expect(scanIndonesianIds(multi)).toEqual([
        { kind: "account", match: "1234567890", index: multi.indexOf("1234567890") },
      ]);
    }

    // Non-breaking / Unicode horizontal spaces between label and digits or inside digits still mask the account.
    const nbsp = "No. Rekening: 1234\u00a05678\u00a090";
    expect(scanIndonesianIds(nbsp)).toEqual([
      { kind: "account", match: "1234\u00a05678\u00a090", index: nbsp.indexOf("1234") },
    ]);
    for (const line of [
      "No. Rekening:\u00a01234567890",
      "No. Rekening\u00a01234567890",
      "Rekening:\u202f1234567890",
      "Rekening:\u30001234567890",
      "Norek:\u20091234567890",
      "Rekening BCA:\u00a01234567890",
      "Transfer ke\u00a01234567890",
    ]) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [{ kind: "account", match: "1234567890", index: line.indexOf("1234567890") }],
      });
    }
    // Non-breaking space or BOM before a currency suffix keeps the amount unmasked.
    expect(scanIndonesianIds("Rekening BCA: 125\u202f000\u202f000\u00a0rupiah")).toEqual([]);
    expect(scanIndonesianIds("No. Rekening: 1234567890\ufeffrupiah")).toEqual([]);
    expect(scanIndonesianIds("Transfer ke 125\u202f000\u202f000")).toEqual([]);
    // Currency/scale text on a new ASCII or Unicode line must never disarm masking of the account above it,
    // digits on a new Unicode line must never be swallowed into the account number,
    // and a single vertical/Unicode line break between a label/cue and the digits still masks the account.
    for (const lineBreak of ["\n", "\r\n", "\v", "\f", "\u0085", "\u2028", "\u2029"]) {
      const labelThenAccount = `No. Rekening BCA:${lineBreak} 1234567890`;
      expect({ lineBreak, hits: scanIndonesianIds(labelThenAccount) }).toEqual({
        lineBreak,
        hits: [{ kind: "account", match: "1234567890", index: labelThenAccount.indexOf("1234567890") }],
      });
      const transferThenAccount = `Mohon transfer ke rekening: ${lineBreak} 1234567890 atas nama Budi`;
      expect({ lineBreak, hits: scanIndonesianIds(transferThenAccount) }).toEqual({
        lineBreak,
        hits: [{ kind: "account", match: "1234567890", index: transferThenAccount.indexOf("1234567890") }],
      });
      const accountThenCurrency = `No. Rekening: 1234567890${lineBreak}rupiah`;
      expect({ lineBreak, hits: scanIndonesianIds(accountThenCurrency) }).toEqual({
        lineBreak,
        hits: [{ kind: "account", match: "1234567890", index: accountThenCurrency.indexOf("1234567890") }],
      });
      const transferThenCurrency = `Transfer ke 1234567890${lineBreak}USD`;
      expect({ lineBreak, hits: scanIndonesianIds(transferThenCurrency) }).toEqual({
        lineBreak,
        hits: [{ kind: "account", match: "1234567890", index: transferThenCurrency.indexOf("1234567890") }],
      });
      const accountThenAmount = `No. Rekening: 1234567890${lineBreak}1250000000`;
      expect({ lineBreak, hits: scanIndonesianIds(accountThenAmount) }).toEqual({
        lineBreak,
        hits: [{ kind: "account", match: "1234567890", index: accountThenAmount.indexOf("1234567890") }],
      });
    }

    const weakLines = [
      "Set the budget to\n1234567890",
      "Revenue grew to\n1234567890",
      "Invoice total:\n1234567890",
      "Pay\n1234567890",
      "Payment amount\n1234567890",
      "BCA dividends were\n1234567890",
      "BCA\n1234567890",
      "CIMB\n1234567890",
      "CIMB\nNiaga\n1234567890",
      "CIMB\n\nNiaga 1234567890",
      "Transfer ke rekening BCA:\n\n1234567890",
    ];
    for (const line of weakLines) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({ line, hits: [] });
    }
  });

  it("masks accounts in tab-separated payment rows without absorbing adjacent amount columns", () => {
    const rows = [
      "Transfer ke 1234567890\t1250000000",
      "Transfer ke 1234567890\t500000",
      "Transfer ke 1234567890\t150000 rupiah",
      "Transfer ke 1234567890\t1.500.000",
      "BCA\t1234567890\t5000000",
      "No. Rekening:\t1234567890\t12500000000",
      "No. Rekening: 1234567890\t500000 rupiah",
      "No. Rekening: 1234567890\t1.500.000",
      "No. Rekening: 1234567890\t500000",
      "No. Rekening\t1234567890\tIDR",
      "No. Rekening: 1234567890  IDR",
      "Transfer ke 1234567890  IDR",
      "Transfer ke 1234567890  Rp 500.000",
      "Transfer ke 1234567890  5000000",
      "No. Rekening:\t1234567890\t125500123",
      "No. Rekening: 1234567890  125500123",
      "BCA account\t1234567890\t125500123",
    ];
    for (const line of rows) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [{ kind: "account", match: "1234567890", index: line.indexOf("1234567890") }],
      });
    }
  });

  it("masks accounts when multi-word bank names wrap across a single line break", () => {
    for (const lineBreak of ["\n", "\r\n", "\u2028"]) {
      const cases = [
        `No. Rekening CIMB${lineBreak}Niaga: 1234567890`,
        `CIMB${lineBreak}Niaga 1234567890`,
        `Transfer ke CIMB${lineBreak}Niaga 1234567890`,
        `Transfer ke CIMB${lineBreak}Niaga:${lineBreak}1234567890`,
        `No. Rekening OCBC${lineBreak}NISP: 1234567890`,
        `OCBC${lineBreak}NISP 1234567890`,
      ];
      for (const line of cases) {
        expect({ line, hits: scanIndonesianIds(line) }).toEqual({
          line,
          hits: [{ kind: "account", match: "1234567890", index: line.indexOf("1234567890") }],
        });
      }
    }
  });

  it("finds the abbreviated ke rek transfer cue", () => {
    for (const line of ["ke rek 1234567890", "ke rek. 1234567890", "Ke Rek: 1234567890"]) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [{ kind: "account", match: "1234567890", index: line.indexOf("1234567890") }],
      });
    }
    expect(scanIndonesianIds("ke reksa 1234567890")).toEqual([]);
    expect(scanIndonesianIds("ke rek 12345678")).toEqual([]);
  });

  it("keeps sentence punctuation with a transfer account but rejects decimal and grouped figures", () => {
    for (const line of ["Transfer ke 123456789.", "Transfer ke 123456789,", "Wire to 123456789."]) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [{ kind: "account", match: "123456789", index: line.indexOf("123456789") }],
      });
    }

    for (const line of [
      "Transfer ke 123456789.50",
      "Transfer ke 123456789,50",
      "Transfer ke rekening 123456789.50",
      "Rekening 123456789,50",
      "Transfer ke 123,456,789",
    ]) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({ line, hits: [] });
    }
  });

  it("leaves money alone in every shape Finance writes it", () => {
    const money = [
      "Pendapatan 2024: 1.250.000.000",
      "Revenue 2024: 1,250,000,000",
      "Laba bersih: 3.500.000,50",
      "Total: 1250000000",
      "Grand total: 1250000000000000",
      "Kas akhir 1189000000000000",
      "Margin 41,6% pada 2024",
      "Volume 26367138, mkt cap 1129686761472",
      "Harga per unit 12.500",
      "Tahun 2024 dan 2025",
    ];
    for (const line of money) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({ line, hits: [] });
    }
  });

  it("does not donate 081 out of the middle of a rupiah amount", () => {
    expect(scanIndonesianIds("Beban sewa 1.081.250.000")).toEqual([]);
    expect(scanIndonesianIds("Beban sewa 1081250000")).toEqual([]);
  });

  it("detects spaced-hyphen and mixed-hyphen grouped bank accounts without over-masking non-account ranges", () => {
    const accounts = [
      ["No. Rekening: 123 - 456 - 7890", "123 - 456 - 7890"],
      ["No. Rekening: 123 - 456-7890", "123 - 456-7890"],
      ["Rekening BCA 123 - 456 - 7890", "123 - 456 - 7890"],
      ["Rekening BCA 123-456 - 7890", "123-456 - 7890"],
      ["No. Rekening BNI 0123 - 456 - 789", "0123 - 456 - 789"],
      ["No. Rekening: 1234567 - 890 - 123", "1234567 - 890 - 123"],
      ["Transfer ke 123 - 456 - 7890", "123 - 456 - 7890"],
      ["Transfer ke 123 - 456-7890", "123 - 456-7890"],
      ["BCA 123 - 456 - 7890", "123 - 456 - 7890"],
      ["Kirim ke 9000 - 1234 - 0001 segera", "9000 - 1234 - 0001"],
      ["9000 - 1234 - 0001", "9000 - 1234 - 0001"],
      ["9000 - 1234-0001", "9000 - 1234-0001"],
      ["No. Rek Mandiri: 137 - 00 - 0456789 - 0", "137 - 00 - 0456789 - 0"],
    ] as const;
    for (const [line, expected] of accounts) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [{ kind: "account", match: expected, index: line.indexOf(expected) }],
      });
    }

    // Spaced dash separating an account from a following amount keeps only the account masked.
    const accountThenAmount = "No. Rekening: 1234567890 - 500000 rupiah";
    expect(scanIndonesianIds(accountThenAmount)).toEqual([
      { kind: "account", match: "1234567890", index: accountThenAmount.indexOf("1234567890") },
    ]);

    // Non-account number ranges, dates, SSNs, year series, and bare US phone shapes stay untouched.
    const nonAccounts = [
      "10000 - 20000",
      "Range 100000 - 500000",
      "Period 20240101 - 20241231",
      "Years 2024 - 2025 - 2026",
      "Date 2024 - 01 - 15",
      "SSN 123 - 45 - 6789",
      "Call 415 - 555 - 2671",
      "Rekening: 123 - 456 - 7890 rupiah",
    ];
    for (const line of nonAccounts) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({ line, hits: [] });
    }
  });

  it("masks bank accounts after 6+ digit prose references without letting a spent cue mask a following financial figure", () => {
    for (const line of [
      "Rekening ref 123456: 0123456789",
      "BCA ref 123456 rek 0123456789",
      "No. Rekening kode 987654: 1234567890",
      "Mandiri ref 12345678 rekening 1370004567890",
    ]) {
      const expected = line.split(/\s+/).at(-1) as string;
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [{ kind: "account", match: expected, index: line.indexOf(expected) }],
      });
    }

    // Once an account cue has been consumed by its account number, a following amount must stay unmasked.
    for (const line of [
      "No. Rekening: 1234567890 sebesar 125500123",
      "Rekening BCA 1234567890 sebesar 125500123",
      "Transfer ke rekening 1234567890 sebesar 125500123",
      "No. Rekening: 1234567890, 125500123",
      "No. Rekening: 1234567890 - 125500123",
      "BCA rekening 1234567890 - 125500123",
      "No. Rekening:\t1234567890\t125500123",
      "No. Rekening: 1234567890  125500123",
      "BCA account\t1234567890\t125500123",
    ]) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [{ kind: "account", match: "1234567890", index: line.indexOf("1234567890") }],
      });
    }

    expect(scanIndonesianIds("Rekening sebesar 125500123")).toEqual([]);
    expect(scanIndonesianIds("Rekening senilai 125500123")).toEqual([]);

    // Explicit second cues still mask a second bank account in the same clause.
    const twoAccounts = "No. Rekening: 1234567890, transfer ke 9876543210";
    expect(scanIndonesianIds(twoAccounts)).toEqual([
      { kind: "account", match: "1234567890", index: twoAccounts.indexOf("1234567890") },
      { kind: "account", match: "9876543210", index: twoAccounts.indexOf("9876543210") },
    ]);
    const fromTo = "Transfer dari 1234567890 ke 9876543210";
    expect(scanIndonesianIds(fromTo)).toEqual([
      { kind: "account", match: "1234567890", index: fromTo.indexOf("1234567890") },
      { kind: "account", match: "9876543210", index: fromTo.indexOf("9876543210") },
    ]);
  });

  it("leaves thousands-grouped amounts with horizontal spacing before currency/scale suffixes unmasked", () => {
    for (const line of [
      "Rekening: 125 500 123  rupiah",
      "Rekening: 125 500 123   IDR",
      "Rekening: 125 500 123\trupiah",
      "No. Rekening: 125 500 123  juta",
      "Rekening BCA: 125\u202f500\u202f123  rupiah",
    ]) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({ line, hits: [] });
    }

    // Ungrouped account numbers followed by a multi-space/tab currency column, or grouped numbers
    // separated by a line break from currency text, still mask the account.
    for (const [line, expected] of [
      ["No. Rekening: 1234567890  IDR", "1234567890"],
      ["No. Rekening\t1234567890\tIDR", "1234567890"],
      ["No. Rekening: 125 500 123\nrupiah", "125 500 123"],
      ["No. Rekening: 125 500 123", "125 500 123"],
    ] as const) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [{ kind: "account", match: expected, index: line.indexOf(expected) }],
      });
    }
  });

  it("never exposes trailing digit groups on hyphenated/mixed accounts while preserving column boundaries", () => {
    const fullAccountCases = [
      ["No. Rekening: 123-456-789 0123", "123-456-789 0123"],
      ["No. Rekening: 123 - 456 - 789 0123", "123 - 456 - 789 0123"],
      ["No. Rekening: 123 - 456-789 0123", "123 - 456-789 0123"],
      ["No. Rekening: 123-456-7890 12 34", "123-456-7890 12 34"],
      ["No. Rekening: 123 456 - 789 - 0123", "123 456 - 789 - 0123"],
      ["No. Rekening: 123-456 789-0123", "123-456 789-0123"],
      ["No. Rekening: 12-34-56-78-90-12-34", "12-34-56-78-90-12-34"],
      ["No. Rekening: 12 - 34 - 56 - 78 - 90 - 12 - 34", "12 - 34 - 56 - 78 - 90 - 12 - 34"],
      ["Account No: 123-456-789 01234", "123-456-789 01234"],
      ["Transfer ke 123-456-789 0123", "123-456-789 0123"],
      ["Transfer ke 123 - 456 - 789 0123", "123 - 456 - 789 0123"],
      ["BCA 123-456-789 0123", "123-456-789 0123"],
    ] as const;
    for (const [line, expected] of fullAccountCases) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [{ kind: "account", match: expected, index: line.indexOf(expected) }],
      });
    }

    // Two-space/tab column gaps and trailing prose notes keep only the account masked.
    const boundaryCases = [
      ["No. Rekening: 123-456-7890  125500123", "123-456-7890"],
      ["No. Rekening: 123 - 456 - 7890  125500123", "123 - 456 - 7890"],
      ["No. Rekening: 123 - 456 - 7890\t125500123", "123 - 456 - 7890"],
      ["No. Rekening: 123 - 456 - 7890 - catatan", "123 - 456 - 7890"],
      ["No. Rekening: 123 456-7890", "123 456-7890"],
      ["No. Rekening: 123 - 456 - 7890 - 1234", "123 - 456 - 7890 - 1234"],
    ] as const;
    for (const [line, expected] of boundaryCases) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [{ kind: "account", match: expected, index: line.indexOf(expected) }],
      });
    }
  });

  it("separates adjacent phones and trailing financial figures from hyphenated and mixed accounts", () => {
    // Adjacent phone across a single space masks BOTH the bank account and the phone (PR #304 R2).
    const accountAndPhoneCases = [
      ["No. Rekening: 123-456-7890 0812 3456 7890", "123-456-7890", "0812 3456 7890"],
      ["No. Rekening: 123 - 456 - 7890 0812 3456 7890", "123 - 456 - 7890", "0812 3456 7890"],
      ["No. Rekening: 123-456-7890 0812-3456-7890", "123-456-7890", "0812-3456-7890"],
      ["No. Rekening: 123-456-7890 081234567890", "123-456-7890", "081234567890"],
      ["No. Rekening: 123-456-789 0123 0812 3456 7890", "123-456-789 0123", "0812 3456 7890"],
      ["No. Rekening: 123 456-7890 0812 3456 7890", "123 456-7890", "0812 3456 7890"],
      ["No. Rekening: 1234567890 0812 3456 7890", "1234567890", "0812 3456 7890"],
      ["No. Rekening: 123456789012345 0812 3456 7890", "123456789012345", "0812 3456 7890"],
      ["Transfer ke 9000-1234-0001 0812 3456 7890", "9000-1234-0001", "0812 3456 7890"],
      ["Transfer ke 123 - 456 - 7890 0812 3456 7890", "123 - 456 - 7890", "0812 3456 7890"],
      ["9000-1234-0001 0812 3456 7890", "9000-1234-0001", "0812 3456 7890"],
    ] as const;
    for (const [line, expectedAccount, expectedPhone] of accountAndPhoneCases) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [
          { kind: "account", match: expectedAccount, index: line.indexOf(expectedAccount) },
          { kind: "phone", match: expectedPhone, index: line.indexOf(expectedPhone) },
        ],
      });
    }

    // Trailing single-space financial amounts stay unmasked while the preceding account is masked.
    const accountAndAmountCases = [
      ["No. Rekening: 123-456-7890 500000 (jumlah transfer)", "123-456-7890"],
      ["No. Rekening: 123 - 456 - 7890 500000 (jumlah transfer)", "123 - 456 - 7890"],
      ["No. Rekening: 123-456-7890 125500 (jumlah transfer)", "123-456-7890"],
      ["No. Rekening: 123-456-7890 2500 (jumlah transfer)", "123-456-7890"],
      ["No. Rekening: 123-456-7890 500000 rupiah", "123-456-7890"],
      ["No. Rekening: 123-456-7890 500000 IDR", "123-456-7890"],
      ["No. Rekening: 123-456-7890 1.500.000", "123-456-7890"],
      ["No. Rekening: 123-456-7890 500000", "123-456-7890"],
      ["No. Rekening: 123-456-7890 75000", "123-456-7890"],
      ["No. Rekening: 123-456-7890 1 500 000", "123-456-7890"],
      ["No. Rekening: 123-456-7890 125500123", "123-456-7890"],
      ["No. Rekening: 123-456-789 0123 500000 (jumlah transfer)", "123-456-789 0123"],
      ["No. Rekening: 123-456-7890 12 34 500000 (jumlah transfer)", "123-456-7890 12 34"],
      ["No. Rekening: 123 456-7890 500000 (jumlah transfer)", "123 456-7890"],
      ["No. Rekening: 1234567890 500000 (jumlah transfer)", "1234567890"],
      ["No. Rekening: 1234567890 500000 rupiah", "1234567890"],
      ["No. Rekening: 1234567890 1.500.000", "1234567890"],
      ["Transfer ke 9000-1234-0001 500000 (jumlah transfer)", "9000-1234-0001"],
      ["9000-1234-0001 500000 (jumlah transfer)", "9000-1234-0001"],
    ] as const;
    for (const [line, expectedAccount] of accountAndAmountCases) {
      expect({ line, hits: scanIndonesianIds(line) }).toEqual({
        line,
        hits: [{ kind: "account", match: expectedAccount, index: line.indexOf(expectedAccount) }],
      });
    }

    // Account + amount + phone on one single-spaced line masks account & phone and keeps the amount.
    const triple = "No. Rekening: 123-456-7890 500000 0812 3456 7890";
    expect(scanIndonesianIds(triple)).toEqual([
      { kind: "account", match: "123-456-7890", index: triple.indexOf("123-456-7890") },
      { kind: "phone", match: "0812 3456 7890", index: triple.indexOf("0812 3456 7890") },
    ]);

    // Back-to-back bank-grouped accounts separated by a single space mask both accounts cleanly.
    const pair = "9000-1234-0001 9000-5678-0002";
    expect(scanIndonesianIds(pair)).toEqual([
      { kind: "account", match: "9000-1234-0001", index: 0 },
      { kind: "account", match: "9000-5678-0002", index: pair.indexOf("9000-5678-0002") },
    ]);

    // Uniform space-grouped thousands amounts with currency suffix still stay completely unmasked.
    expect(scanIndonesianIds("Rekening: 12 250 500 123 rupiah")).toEqual([]);
  });

  it("scans account-heavy documents in linear time without quadratic match-list scans or backtracking", () => {
    const labelledBulk = "rekening 1234567890\n".repeat(20_000);
    const t0 = performance.now();
    const labelledHits = scanIndonesianIds(labelledBulk);
    const labelledMs = performance.now() - t0;
    expect(labelledHits).toHaveLength(20_000);
    expect(labelledMs).toBeLessThan(1_000);

    const unlabelledBulk = "Transfer ke 123 - 456 - 789 0123\n".repeat(5_000);
    const t1 = performance.now();
    const unlabelledHits = scanIndonesianIds(unlabelledBulk);
    const unlabelledMs = performance.now() - t1;
    expect(unlabelledHits).toHaveLength(5_000);
    expect(unlabelledMs).toBeLessThan(1_000);

    // Pathological digit/hyphen inputs must not trigger catastrophic regex backtracking.
    const adversarial = `${"1 2 3 4 5 6 7 8 9 0 ".repeat(2_000)}\n${"1-2-3-4-5-6-7-8-9-0-1-2-3-4-5-6-7-8-9-0-1-2 ".repeat(500)}\n${"1 2-3 4-5 6-7 8-9 0-".repeat(500)}`;
    const t2 = performance.now();
    scanIndonesianIds(adversarial);
    const adversarialMs = performance.now() - t2;
    expect(adversarialMs).toBeLessThan(1_000);
  });

  it("word-bounds money cues so words ending in currency letters never suppress NIK masking", () => {
    expect(scanIndonesianIds("fraud 3273010101900001")).toEqual([
      { kind: "nik", match: "3273010101900001", index: 6 },
    ]);
    expect(scanIndonesianIds("Suspected fraud: 3273010101900001")).toEqual([
      { kind: "nik", match: "3273010101900001", index: 17 },
    ]);
    expect(scanIndonesianIds("AUD 3273010101900001")).toEqual([]);
    expect(scanIndonesianIds("BCA: GBP 1234567890")).toEqual([]);
  });
});
