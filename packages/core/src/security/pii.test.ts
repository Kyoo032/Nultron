import { describe, expect, it } from "vitest";
import {
  PII_MASK,
  maskOutboundRunInput,
  maskPii,
  maskPiiInJson,
  maskPiiInParts,
  passesLuhn,
  piiWarning,
  scanPii,
} from "./pii";

describe("scanPii", () => {
  it("finds email addresses", () => {
    const findings = scanPii("Contact me at alex.rivera@example.com please");
    expect(findings).toEqual([{ kind: "email", match: "alex.rivera@example.com", index: expect.any(Number) }]);
    expect(findings[0]?.index).toBe("Contact me at ".length);
  });

  it("finds international phone numbers", () => {
    const findings = scanPii("Call +1 (415) 555-2671 after noon");
    expect(findings.some((item) => item.kind === "phone")).toBe(true);
    expect(findings.find((item) => item.kind === "phone")?.match).toMatch(/415/);
  });

  it("finds Luhn-valid card numbers and ignores invalid digit runs", () => {
    // Visa test PAN — passes Luhn.
    const valid = scanPii("Pay with 4111 1111 1111 1111 today");
    expect(valid.some((item) => item.kind === "card")).toBe(true);
    expect(passesLuhn("4111111111111111")).toBe(true);

    const invalid = scanPii("Not a card: 4111 1111 1111 1112");
    expect(invalid.some((item) => item.kind === "card")).toBe(false);
    expect(passesLuhn("4111111111111112")).toBe(false);
  });

  it("finds SSN-like id patterns", () => {
    const findings = scanPii("SSN on file: 123-45-6789");
    expect(findings.some((item) => item.kind === "id" && item.match === "123-45-6789")).toBe(true);
  });

  it("ignores random 4-digit numbers and plain prose", () => {
    expect(scanPii("Room 2042 opens at 9am")).toEqual([]);
    expect(scanPii("Please summarize the attached brief for the team.")).toEqual([]);
    expect(scanPii("hello @ world")).toEqual([]);
  });

  it("does not treat unformatted market caps as phones or ids", () => {
    const line = "volume 26367138, mkt cap 1129686761472, (yahoo, observed 2026-09-09T13:19Z)";
    expect(scanPii(line)).toEqual([]);
    expect(maskPii(line)).toBe(line);
    const idx = "mkt cap 1189000000000000, (yahoo)";
    expect(scanPii(idx)).toEqual([]);
    expect(maskPii(idx)).toBe(idx);
  });

  it("still masks a formatted phone next to a market cap", () => {
    const line = "mkt cap 1129686761472 call +1 (415) 555-2671";
    expect(maskPii(line)).toBe("mkt cap 1129686761472 call [phone]");
    expect(line).toContain("1129686761472");
  });
});

describe("maskPii", () => {
  it("replaces email with [email] and keeps the rest of the prompt", () => {
    const original = "Contact me at alex.rivera@example.com please";
    expect(maskPii(original)).toBe("Contact me at [email] please");
    expect(original).toContain("alex.rivera@example.com");
  });

  it("leaves a lone @ untouched", () => {
    expect(maskPii("hello @ world")).toBe("hello @ world");
  });

  it("masks text parts only", () => {
    const parts = maskPiiInParts([
      { type: "text", text: "mail alex.rivera@example.com" },
      { type: "image_url", image_url: { url: "/api/v1/media/x" } },
    ]);
    expect(parts[0]).toEqual({ type: "text", text: "mail [email]" });
    expect(parts[1]).toEqual({ type: "image_url", image_url: { url: "/api/v1/media/x" } });
  });

  it("masks system prompt and history for the model without mutating the source", () => {
    const input = {
      version: { systemPrompt: "Owner: alex.rivera@example.com" },
      history: [{ role: "user" as const, parts: [{ type: "text" as const, text: "Call +1 (415) 555-2671" }] }],
    };
    const masked = maskOutboundRunInput(input);
    expect(masked.version.systemPrompt).toBe("Owner: [email]");
    expect(input.version.systemPrompt).toContain("alex.rivera@example.com");
    expect(masked.history[0]?.parts[0]).toMatchObject({ type: "text", text: expect.stringContaining("[phone]") });
    expect(masked.history[0]?.parts[0]).toMatchObject({ type: "text", text: expect.not.stringContaining("415") });
  });
});

describe("Indonesian identifiers", () => {
  // Invented numbers. `99` is the province code reserved for fixtures; the rest are format samples.
  it("masks a NIK, an NPWP and an 08xx phone", () => {
    expect(maskPii("NIK 3273010101900001")).toBe("NIK [nik]");
    expect(maskPii("Karyawan 9901011505880042 aktif")).toBe("Karyawan [nik] aktif");
    expect(maskPii("NPWP 09.254.294.3-407.000")).toBe("NPWP [npwp]");
    expect(maskPii("HP 081234567890")).toBe("HP [phone]");
    expect(maskPii("No. Rekening: 1234567890")).toBe("No. Rekening: [account]");
    expect(maskPii("rekening BCA saya 1234567890")).toBe("rekening BCA saya [account]");
    expect(maskPii("my BCA account is 1234567890")).toBe("my BCA account is [account]");
    expect(maskPii("transfer Rp 1.500.000 ke 1234567890")).toBe("transfer Rp 1.500.000 ke [account]");
    expect(maskPii("transfer ke 123456789")).toBe("transfer ke [account]");
    expect(maskPii("Rekening Bank: 1250000000")).toBe("Rekening Bank: 1250000000");
    expect(maskPii("Accounts payable 450000000")).toBe("Accounts payable 450000000");
    expect(maskPii("Rp 1.500.000")).toBe("Rp 1.500.000");
  });

  it("has a token for every kind it can report", () => {
    expect(Object.keys(PII_MASK).sort()).toEqual([
      "account",
      "card",
      "email",
      "id",
      "name",
      "nik",
      "npwp",
      "phone",
    ]);
  });
});

describe("account cue regressions", () => {
  it("masks destination accounts while leaving financial figures after cue-like words visible", () => {
    for (const line of [
      "Set the budget to 125500123 rupiah",
      "Set the budget to 125500123",
      "Pay 125500123 rupiah to the supplier",
      "Pay 125500123",
      "BCA dividends were 125500123 rupiah",
      "BCA dividends were 125500123",
      "Transfer ke 125500123 rupiah",
      "Rekening 125500123 rupiah",
      "Transfer 125500123",
      "Send 125500123 dollars",
      "Transfer 125500123 juta",
    ]) {
      expect({ line, masked: maskPii(line) }).toEqual({ line, masked: line });
    }

    expect(maskPii("Pay to 125500123")).toBe("Pay to [account]");
    expect(maskPii("BCA account 125500123")).toBe("BCA account [account]");
    expect(maskPii("Transfer 125500123 rupiah ke 987654321")).toBe("Transfer 125500123 rupiah ke [account]");
  });

  it("masks accounts across one wrapped newline but not after weak line endings", () => {
    for (const [line, masked] of [
      ["Transfer ke:\n1234567890", "Transfer ke:\n[account]"],
      ["Transfer ke BCA:\n1234567890", "Transfer ke BCA:\n[account]"],
      ["Transfer ke rekening BCA:\n1234567890", "Transfer ke rekening BCA:\n[account]"],
      ["No. Rekening:\n1234567890", "No. Rekening:\n[account]"],
      ["BCA account\n1234567890", "BCA account\n[account]"],
      ["transfer Rp 1.500.000 ke\n1234567890", "transfer Rp 1.500.000 ke\n[account]"],
    ]) {
      expect({ line, masked: maskPii(line) }).toEqual({ line, masked });
    }

    for (const line of [
      "Set the budget to\n1234567890",
      "Revenue grew to\n1234567890",
      "Invoice total:\n1234567890",
      "Pay\n1234567890",
      "BCA dividends were\n1234567890",
      "BCA\n1234567890",
      "Transfer ke rekening BCA:\n\n1234567890",
    ]) {
      expect({ line, masked: maskPii(line) }).toEqual({ line, masked: line });
    }
  });

  it("masks the abbreviated ke rek transfer cue", () => {
    expect(maskPii("ke rek 1234567890")).toBe("ke rek [account]");
    expect(maskPii("ke rek. 1234567890")).toBe("ke rek. [account]");
    expect(maskPii("ke reksa 1234567890")).toBe("ke reksa 1234567890");
    expect(maskPii("ke rek 12345678")).toBe("ke rek 12345678");
  });

  it("masks transfer accounts before sentence punctuation without touching decimal or grouped figures", () => {
    expect(maskPii("Transfer ke 123456789.")).toBe("Transfer ke [account].");
    expect(maskPii("Transfer ke 123456789,")).toBe("Transfer ke [account],");
    expect(maskPii("Wire to 123456789.")).toBe("Wire to [account].");
    expect(maskPii("Transfer ke 123456789.50")).toBe("Transfer ke 123456789.50");
    expect(maskPii("Transfer ke 123456789,50")).toBe("Transfer ke 123456789,50");
    expect(maskPii("Transfer ke rekening 123456789.50")).toBe("Transfer ke rekening 123456789.50");
    expect(maskPii("Rekening 123456789,50")).toBe("Rekening 123456789,50");
    expect(maskPii("Transfer ke 123,456,789")).toBe("Transfer ke 123,456,789");
  });

  it("masks spaced-hyphen bank accounts and prose-ref accounts while keeping multi-space currency amounts and ranges intact", () => {
    expect(maskPii("No. Rekening: 123 - 456 - 7890")).toBe("No. Rekening: [account]");
    expect(maskPii("No. Rekening: 123 - 456-7890")).toBe("No. Rekening: [account]");
    expect(maskPii("Transfer ke 123 - 456 - 7890")).toBe("Transfer ke [account]");
    expect(maskPii("Rekening ref 123456: 0123456789")).toBe("Rekening ref 123456: [account]");
    expect(maskPii("BCA ref 123456 rek 0123456789")).toBe("BCA ref 123456 rek [account]");
    expect(maskPii("No. Rekening: 1234567890 sebesar 125500123")).toBe("No. Rekening: [account] sebesar 125500123");
    expect(maskPii("No. Rekening: 1234567890, 125500123")).toBe("No. Rekening: [account], 125500123");
    expect(maskPii("Rekening: 125 500 123  rupiah")).toBe("Rekening: 125 500 123  rupiah");
    expect(maskPii("Budget range 100000 - 500000")).toBe("Budget range 100000 - 500000");
  });

  it("masks mixed-separator accounts and adjacent phones without deleting trailing transfer amounts", () => {
    expect(maskPii("No. Rekening: 123-456-7890 0812 3456 7890")).toBe("No. Rekening: [account] [phone]");
    expect(maskPii("No. Rekening: 123 - 456 - 7890 0812 3456 7890")).toBe("No. Rekening: [account] [phone]");
    expect(maskPii("No. Rekening: 123-456-7890 415-555-2671")).toBe("No. Rekening: [account] [phone]");
    expect(maskPii("No. Rekening: 123-456-7890 021-5551234")).toBe("No. Rekening: [account] [phone]");
    expect(maskPii("No. Rekening: 123-456-7890 500000 (jumlah transfer)")).toBe(
      "No. Rekening: [account] 500000 (jumlah transfer)",
    );
    expect(maskPii("No. Rekening: 123-456-7890 500000 rupiah")).toBe("No. Rekening: [account] 500000 rupiah");
    expect(maskPii("No. Rekening: 123-456-7890 1.500.000")).toBe("No. Rekening: [account] 1.500.000");
    expect(maskPii("No. Rekening: 123-456-7890 500000 0812 3456 7890")).toBe(
      "No. Rekening: [account] 500000 [phone]",
    );
    expect(maskPii("No. Rekening: 123-456-789 0123")).toBe("No. Rekening: [account]");
    expect(maskPii("No. Rekening: 123-456-789 0123 500000 (jumlah transfer)")).toBe(
      "No. Rekening: [account] 500000 (jumlah transfer)",
    );
    expect(maskPii("No. Rekening: 123 456-7890")).toBe("No. Rekening: [account]");
    expect(maskPii("No. Rekening: 123 456-7890 500000 (jumlah transfer)")).toBe(
      "No. Rekening: [account] 500000 (jumlah transfer)",
    );
    // Spaced account followed by a parenthetical note must not expose trailing digits.
    expect(maskPii("No. Rekening: 1234 5678 90 (jumlah transfer)")).toBe("No. Rekening: [account] (jumlah transfer)");
    expect(maskPii("No. Rekening: 1234 5678 90 500000 (jumlah transfer)")).toBe(
      "No. Rekening: [account] 500000 (jumlah transfer)",
    );

    // Linear-time maskPii on account-heavy documents (verifies PHONE_RE cursor does not go O(n^2)).
    const bulk = "No. Rekening: 123-456-7890\n".repeat(10_000);
    const t0 = performance.now();
    const maskedBulk = maskPii(bulk);
    const elapsedMs = performance.now() - t0;
    expect(maskedBulk.startsWith("No. Rekening: [account]\n")).toBe(true);
    expect(maskedBulk).not.toContain("123-456-7890");
    expect(elapsedMs).toBeLessThan(1_000);
  });
});

describe("money is never masked", () => {
  // F: `1.250.000.000.000` came back as `[phone]` and a Luhn-lucky bare total as `[card]`. Both
  // rewrote a figure a Finance brief is built from, which is the one thing masking may not do.
  it("leaves dot-grouped rupiah totals alone at every magnitude", () => {
    for (const amount of [
      "1.250.000.000",
      "1.250.000.000.000",
      "1.250.000.000.000.000",
      "876.540.000.000.000.000",
      "3.500.000,50",
      "1,250,000,000",
    ]) {
      expect({ amount, masked: maskPii(amount) }).toEqual({ amount, masked: amount });
    }
  });

  it("leaves bare totals alone even when they happen to pass Luhn", () => {
    for (const amount of ["87654000000000", "8765400000000000", "876540000000000000", "1250000000000000"]) {
      expect({ amount, masked: maskPii(amount) }).toEqual({ amount, masked: amount });
    }
    expect(passesLuhn("87654000000000")).toBe(true);
  });

  it("still masks a card a person actually wrote out", () => {
    expect(maskPii("Pay with 4111 1111 1111 1111 today")).toBe("Pay with [card] today");
    expect(maskPii("Card 4111111111111111 on file")).toBe("Card [card] on file");
  });
});

describe("an accounting negative is still money", () => {
  // F: a sheet wrote 2024 cost of sales as `(23.960.000.000)`. The opening bracket read as phone
  // formatting, the grouping veto only knew bare digits, and the figure reached the parser as
  // `[phone])` — the brief's EBIT, its interest cover and every ratio built on them went with it.
  it("leaves bracketed, signed, spaced and currency-wrapped figures alone", () => {
    for (const amount of [
      "(23.960.000.000)",
      "(4.025.000.000)",
      "( 23.960.000.000 )",
      "(1,234,567.00)",
      "(23 960 000 000)",
      "-23.960.000.000",
      "+23.960.000.000",
      "Rp (1.250.000.000)",
      "(Rp1.250.000.000)",
      "USD (65,000,000,000)",
      "Rp 23.960.000.000",
      "1.250.000,50",
    ]) {
      expect({ amount, masked: maskPii(amount) }).toEqual({ amount, masked: amount });
    }
  });

  it("keeps both figures of the row the parser is handed", () => {
    const row = "Harga Pokok Penjualan | (23.960.000.000) | (4.025.000.000)";
    expect(maskPii(row)).toBe(row);
  });

  // F: a PDF flattens its table to one line, so two figures stand side by side with only a space
  // between them. The matcher offered `368.000.000 9` — a phone-shaped slice cut across both — and
  // masking it took `7.368.000.000` and `9.004.650.000` out of an annual report in one move.
  it("never masks a slice cut out of two amounts standing side by side", () => {
    for (const line of [
      "Laba kotor 7.368.000.000 9.004.650.000",
      "Beban penjualan 2.210.400.000 2.635.800.000",
      "Kas dan setara kas awal tahun 1.120.000.000 1.586.500.000",
      "Laba bersih 1,736,800,000 2,585,000,000",
    ]) {
      expect({ line, masked: maskPii(line) }).toEqual({ line, masked: line });
    }
  });

  it("still masks a phone, whatever brackets or country code it carries", () => {
    for (const phone of [
      "+62 812-3456-7890",
      "(021) 555-1234",
      "(0812) 3456-789",
      "0812 3456 7890",
      "+1 (415) 555-2671",
      "021-5551234",
    ]) {
      expect({ phone, masked: maskPii(phone) }).toEqual({ phone, masked: "[phone]" });
    }
  });
});

describe("piiWarning", () => {
  it("returns null when there are no findings", () => {
    expect(piiWarning([])).toBeNull();
  });

  it("returns a short sentence naming the kinds found", () => {
    const warning = piiWarning([
      { kind: "email", match: "a@b.co", index: 0 },
      { kind: "phone", match: "+14155552671", index: 10 },
    ]);
    expect(warning).toMatch(/email addresses/i);
    expect(warning).toMatch(/phone numbers/i);
    expect(warning).toMatch(/Remove personal data/i);
  });
});

describe("free-text person name detection", () => {
  it("masks names introduced by Indonesian and English person cues and honorifics", () => {
    expect(maskPii("Kirim ringkasan ke Rina Wijaya di rina@example.com")).toBe(
      "Kirim ringkasan ke [name] di [email]",
    );
    expect(maskPii("Nama: Budi Santoso")).toBe("Nama: [name]");
    expect(maskPii("Name: Alex Rivera")).toBe("Name: [name]");
    expect(maskPii("a.n. Dewi Anggraini")).toBe("a.n. [name]");
    expect(maskPii("Atas nama Andi Kurniawan")).toBe("Atas nama [name]");
    expect(maskPii("Kepada Yth. Siti Aminah")).toBe("Kepada Yth. [name]");
    expect(maskPii("Untuk Nadia Puspita")).toBe("Untuk [name]");
    expect(maskPii("Dari Hendra Kusuma")).toBe("Dari [name]");
    expect(maskPii("Hubungi Maya Lestari sebelum jam 5")).toBe("Hubungi [name] sebelum jam 5");
    expect(maskPii("Contact Alex Rivera at alex.rivera@example.com")).toBe("Contact [name] at [email]");
    expect(maskPii("Dear Sarah Jenkins,")).toBe("Dear [name],");
    expect(maskPii("Signed by Muhammad Rizky Pratama.")).toBe("Signed by [name].");
    expect(maskPii("Ditulis oleh Dian Permata Sari")).toBe("Ditulis oleh [name]");
    expect(maskPii("Bpk. Joko Widodo hadir")).toBe("Bpk. [name] hadir");
    expect(maskPii("Bapak Agus Salim")).toBe("Bapak [name]");
    expect(maskPii("Ibu Sri Mulyani")).toBe("Ibu [name]");
    expect(maskPii("Pak Eko Prasetyo")).toBe("Pak [name]");
    expect(maskPii("Bu Ani Yudhoyono")).toBe("Bu [name]");
    expect(maskPii("Sdr. Dimas Anggara dan Sdri. Putri Ayu")).toBe("Sdr. [name] dan Sdri. [name]");
    expect(maskPii("Mr. John Smith, Mrs. Jane Doe, Ms. Clara Oswald, Dr. Alan Grant")).toBe(
      "Mr. [name], Mrs. [name], Ms. [name], Dr. [name]",
    );
    expect(maskPii("nama saya Budi Santoso")).toBe("nama saya [name]");
    expect(maskPii("my name is Rizky Pratama")).toBe("my name is [name]");
    expect(maskPii("Perkenalkan, saya Dewi Lestari")).toBe("Perkenalkan, saya [name]");
    expect(maskPii("Kenalkan Andi Wijaya dari tim produk")).toBe("Kenalkan [name] dari tim produk");
  });

  it("leaves bare self-intro cues, lowercase-initial, and single-word names unmasked", () => {
    for (const safe of [
      "nama saya",
      "my name is",
      "perkenalkan",
      "kenalkan",
      "nama saya budi santoso",
      "my name is rizky pratama",
      "nama saya Budi",
      "my name is Rizky",
      "perkenalkan Nultron Enterprise",
    ]) {
      expect({ safe, masked: maskPii(safe) }).toEqual({ safe, masked: safe });
    }
  });

  it("separates explicit self-introductions from bare product subjects", () => {
    for (const line of [
      "Perkenalkan Microsoft Word kepada pemula",
      "Perkenalkan Microsoft Word dari Microsoft",
      "Perkenalkan Microsoft Word sebagai alat",
      "Kenalkan Microsoft Word dari tim produk",
      "Perkenalkan Adobe Photoshop",
    ]) {
      expect({ line, masked: maskPii(line) }).toEqual({ line, masked: line });
    }

    expect(maskPii("Perkenalkan, saya Dewi Lestari")).toBe("Perkenalkan, saya [name]");
    expect(maskPii("Perkenalkan nama saya Dewi Lestari")).toBe("Perkenalkan nama saya [name]");
    expect(maskPii("Perkenalkan saya Dewi Lestari")).toBe("Perkenalkan saya [name]");
    expect(maskPii("Kenalkan Andi Wijaya dari tim produk")).toBe("Kenalkan [name] dari tim produk");
    expect(maskPii("Perkenalkan Budi Santoso sebagai manajer")).toBe("Perkenalkan [name] sebagai manajer");
    expect(maskPii("Perkenalkan Budi Santoso dari PT Maju")).toBe("Perkenalkan [name] dari PT Maju");
    expect(maskPii("Perkenalkan Pak Budi Santoso")).toBe("Perkenalkan Pak [name]");
  });

  it("masks the exact repeated-space span in a self-introduced name", () => {
    const text = "nama saya Budi   Santoso";
    expect(scanPii(text)).toEqual([{ kind: "name", match: "Budi   Santoso", index: "nama saya ".length }]);
    expect(maskPii(text)).toBe("nama saya [name]");
    expect(maskPii("my name is Rizky   Pratama")).toBe("my name is [name]");
    expect(maskPii("nama saya budi   santoso")).toBe("nama saya budi   santoso");
  });

  it("stops before stoplist words after a real name", () => {
    expect(maskPii("Kirim ke Rina Wijaya Senin")).toBe("Kirim ke [name] Senin");
    expect(maskPii("Untuk Budi Santoso Jakarta")).toBe("Untuk [name] Jakarta");
  });

  it("never corrupts ordinary prose, headers, places, orgs, or finance lines", () => {
    const safeLines = [
      "Ringkasan untuk Nultron Enterprise di Jakarta Indonesia pada hari Senin Januari",
      "Laporan dari Bank Mandiri dan Bank Central Asia",
      "Multiply by Gross Margin and divide by Total Revenue",
      "Summary for Q1 Budget by Finance Team",
      "Kepada Tim Keuangan dan Divisi Pemasaran",
      "Untuk Laporan Keuangan Tahun 2025",
      "Harga Pokok Penjualan | (23.960.000.000) | (4.025.000.000)",
      "Contact Support Team or Customer Service",
      "Signed by Board Committee",
      "Dari Jakarta Selatan ke Bandung Barat",
    ];
    for (const line of safeLines) {
      expect({ line, masked: maskPii(line) }).toEqual({ line, masked: line });
    }
  });
});

describe("maskPiiInJson", () => {
  it("masks PII in content fields while preserving technical references and links", () => {
    const input = {
      id: "hit-123",
      toolKey: "knowledge_search",
      path: "/notes/Kirim ke Budi Santoso.md",
      url: "https://example.com/alex.rivera@example.com",
      href: "/api/v1/media/asset-1/file",
      mediaId: "med-1",
      artifactId: "art-1",
      snippet: "Contact alex.rivera@example.com or Kirim ke Rina Wijaya",
      nested: [{ body: "NIK 3273010101900001 and HP 081234567890", link: "https://news.example/a" }],
    };
    const masked = maskPiiInJson(input);
    expect(masked).toEqual({
      id: "hit-123",
      toolKey: "knowledge_search",
      path: "/notes/Kirim ke Budi Santoso.md",
      url: "https://example.com/alex.rivera@example.com",
      href: "/api/v1/media/asset-1/file",
      mediaId: "med-1",
      artifactId: "art-1",
      snippet: "Contact [email] or Kirim ke [name]",
      nested: [{ body: "NIK [nik] and HP [phone]", link: "https://news.example/a" }],
    });
    expect(input.snippet).toContain("alex.rivera@example.com");
  });
});

describe("PII amount-boundary regressions", () => {
  it("masks plus-prefixed grouped international phones and 15-digit Luhn PANs", () => {
    expect(maskPii("Call +62 812 345 678 now")).toBe("Call [phone] now");
    expect(maskPii("Call +1 212 555 019 now")).toBe("Call [phone] now");
    expect(maskPii("Card 378 282 246 310 005")).toBe("Card [card]");
    expect(maskPii("Total 23.960.000.000")).toBe("Total 23.960.000.000");
    expect(maskPii("Balance +1,250,000")).toBe("Balance +1,250,000");
    expect(maskPii("Revenue: Rp +23 960 000 000")).toBe("Revenue: Rp +23 960 000 000");
    expect(maskPii("Variance +1 250 000 000")).toBe("Variance +1 250 000 000");
    expect(maskPii("Amount: USD +1 250 000 000")).toBe("Amount: USD +1 250 000 000");
    // Nonbreaking and narrow no-break spaces inside currency amounts stay intact.
    expect(maskPii("Amount: USD +1\u00a0234\u00a0567\u00a0890")).toBe("Amount: USD +1\u00a0234\u00a0567\u00a0890");
    expect(maskPii("Amount: USD\u00a0+1 234 567 890")).toBe("Amount: USD\u00a0+1 234 567 890");
    expect(maskPii("Amount: EUR\u202f+1\u202f234\u202f567\u202f890")).toBe("Amount: EUR\u202f+1\u202f234\u202f567\u202f890");
    // Currency tokens on a preceding line or before hyphenated phones must never suppress masking.
    expect(maskPii("Currency: USD\n+1-212-555-0199")).toBe("Currency: USD\n[phone]");
    expect(maskPii("Currency: USD\n+62 812 345 678")).toBe("Currency: USD\n[phone]");
    expect(maskPii("Currency: USD\r+62\u00a0812\u00a0345\u00a0678")).toBe("Currency: USD\r[phone]");
    expect(maskPii("Currency: USD\u2028+62 812 345 678")).toBe("Currency: USD\u2028[phone]");
    expect(maskPii("Total USD +1-212-555-0199")).toBe("Total USD [phone]");
    expect(maskPii("Total Rp +62 812-345-6789")).toBe("Total Rp [phone]");
  });

  it("masks PII inside standalone link query strings, fragments, and textual data payloads while leaving binary base64 intact", () => {
    expect(maskPiiInJson("https://x.test/cb?email=a@b.com&nik=3201010101900001")).toBe(
      "https://x.test/cb?email=[email]&nik=[nik]",
    );
    expect(maskPiiInJson("https://x.test/cb?email=alice%40example.com")).toBe("https://x.test/cb?email=[email]");
    expect(maskPiiInJson("https://x.test/view#email=alice@example.com")).toBe("https://x.test/view#email=[email]");
    expect(maskPiiInJson("data:text/plain,email a@b.com")).toBe("data:text/plain,email [email]");
    const textDataUri = `data:text/plain;base64,${Buffer.from("email alice@example.com", "utf8").toString("base64")}`;
    expect(maskPiiInJson(textDataUri)).toBe(
      `data:text/plain;base64,${Buffer.from("email [email]", "utf8").toString("base64")}`,
    );
    const pngDataUri = "data:image/png;base64,AAAA+81234567890BBBB/4111111111111111+CCCC";
    expect(maskPiiInJson(pngDataUri)).toBe(pngDataUri);
    const clean = "https://vault.test/documents/9f5f740b-9c9d-4b89-af84-9e15fbe1729c";
    expect(maskPiiInJson(clean)).toBe(clean);
  });
});
