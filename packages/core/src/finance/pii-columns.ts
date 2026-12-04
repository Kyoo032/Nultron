/**
 * Which column of a finance table identifies a person, read from its header and nothing else.
 *
 * Free-text name detection is deliberately absent. A guesser would have to decide whether
 * "Pendapatan Budi" is a person or a revenue line, and a wrong guess costs the brief a number —
 * so a name is only a name when the column above it says so.
 */
import type { PiiKind } from "../security/pii";
import { isPeriodHeader, isPeriodLabel } from "./import-table/periods";

export type FinanceColumnKind = Extract<PiiKind, "name" | "nik" | "npwp" | "account" | "phone" | "email">;

/** Stable, order-of-appearance pseudonym so per-person rows stay distinguishable after redaction. */
export const FINANCE_NAME_PSEUDONYM_PREFIX = "Karyawan";

const NIK_HEADER_RE = /\b(?:nik|ktp)\b|no\.?\s*ktp|nomor\s*induk\s*kependudukan/i;
const NPWP_HEADER_RE = /\bnpwp\b|nomor\s*pokok\s*wajib\s*pajak/i;

/**
 * Direct money/measure words that can legitimately modify a person noun ("Gaji Karyawan",
 * "Tunjangan Pegawai", "Bonus Staff") so those columns stay figures rather than person names.
 */
const COMPENSATION_AMOUNT_RE =
  /\b(?:jumlah|amount|total|subtotal|sub-total|gaji|salary|nominal|saldo|balance|harga|price|biaya|cost|nilai|value|debit|kredit|credit|pendapatan|revenue|beban|expense|bonus|tunjangan|allowance|potongan|deduction|netto|bruto|gross|upah|wage|qty|kuantitas|unit|jam|hour|persen|percent|rate)\b/i;

/**
 * Budget/actual scenario columns (matching `./import-table/periods.ts`) and common financial
 * statement line-item terms. These recognize amount columns and financial labels (`Actual`,
 * `Budget`, `COGS`, `Sales`, `EBITDA`) without overriding person-identifying columns such as
 * `Payroll Employee` or `Sales Employee`.
 */
const FINANCE_LINE_AMOUNT_RE =
  /\b(?:payroll|cogs|hpp|figure|figures|angka|sales|penjualan|omzet|omset|opex|capex|discount|diskon|net|actual|actuals|aktual|realisasi|realisation|budget|anggaran|plan|rencana|forecast|proyeksi|projected|target|estimate|estimasi|ytd|mtd|qtd|variance|varians|selisih|rkap|prior|previous|current|change|delta|diff|difference|profit|laba|loss|rugi|income|penghasilan|margin|ebitda|ebit|cash|kas|cashflow|arus\s+kas|asset|assets|aset|liability|liabilities|liabilitas|kewajiban|equity|ekuitas|modal|debt|utang|hutang|loan|loans|pinjaman|mortgage|cicilan|angsuran|overdraft|facility|escrow|deposito|giro|take[\s-]+home|thp|tax|pajak|fee|fees|commission|komisi|interest|bunga|dividends?|rent|sewa|inflow|outflow|spend|spending|depreciation|depresiasi|amortization|amortisasi|inventory|persediaan|receivable|piutang|payable|allocation|alokasi|investment|investasi|withdrawal|withdrawals|deposit|deposits|penarikan|setoran|mutasi|payout|payouts|disbursement|disbursements|payment|payments|pembayaran|collection|collections|receipt|receipts|penerimaan|pengeluaran|opening|closing|beginning|ending|refund|refunds|settlement|settlements|reversal|reversals|reimbursement|reimbursements|adjustment|adjustments|chargeback|chargebacks)\b/i;

const EMAIL_HEADER_RE = /\b(?:e-?mail|surel)\b/i;
const PHONE_HEADER_RE = /\b(?:telp|telepon|telephone|phone|hp|handphone|wa|whatsapp|mobile|seluler)\b|no\.?\s*hp/i;
const EXPLICIT_PHONE_NUMBER_RE =
  /\b(?:no\.?|nomor|number|#)\s*(?:hp|telp|telepon|telephone|phone|wa|whatsapp|mobile|seluler)\b|\b(?:phone|telephone|hp|telp|telepon|mobile|seluler)\s*(?:no\.?|nomor|number|#)\b/i;
const PERSON_NOUN_RE = /\b(?:karyawan|employee|pegawai|penerima|payee|staff)\b/i;
/**
 * Role-holder nouns (`manager`, `director`, `lead`, `contractor`, `contact`, etc.). When paired
 * with `Name` / `Nama` in any phrasing (`Branch Manager Name`, `Name of Branch Manager`,
 * `Branch Manager (Full Name)`, `Nama Manajer Cabang`), the column fails closed as `"name"` unless
 * a non-person head noun directly modifies `Name` / `Nama` (`Contractor Expense Name`,
 * `Name of Contractor Expense`, `Nama Beban Kontraktor`).
 */
const PERSON_ROLE_WORD_RE =
  /\b(?:manager|manajer|director|direktur|supervisor|lead|leader|chief|head|officer|coordinator|pic|contact|person|recipient|beneficiary|owner|accountant|cashier|clerk|engineer|analyst|specialist|consultant|konsultan|contractor|kontraktor|freelancer|representative|agent|assistant|kepala|ketua|pimpinan|pemilik)\b/i;
const NAME_HEADER_RE = /\b(?:nama|name|karyawan|employee|pegawai|penerima|payee|staff)\b/i;
const EXPLICIT_NAME_WORD_RE = /\b(?:nama|name)\b/i;
// Parenthetical spelling instructions on a name heading (`Account Holder Name (as on ID)`,
// `Nama Pemilik Rekening (sesuai KTP)`) tell the reader how to spell the name rather than asking
// for an ID number.
const NAME_MATCHING_ID_QUALIFIER_RE =
  /\(\s*(?:(?:as\s+(?:shown\s+)?on|per|from|matching|sesuai(?:\s+dengan)?)\s+(?:your\s+|official\s+|gov(?:ernment)?\s+)?(?:id|ktp|nik|passport|paspor|card|kartu|bank\s+(?:card|account)|records?)[^)]*)\)/gi;

function normalizeHeaderForClassification(header: string): string {
  return header.trim().replace(/_/g, " ").replace(NAME_MATCHING_ID_QUALIFIER_RE, " ").replace(/\s+/g, " ").trim();
}
// Note: `#` is non-word, so never wrap it in `\b...\b`.
const EXPLICIT_NUMBER_OR_ID_RE =
  /(?:^|[\s_-])#(?=$|[\s\d_-])|\b(?:no\.?|nomor|number|num|id|code|kode|ref(?:erence)?)\b/i;
const ACCOUNT_HOLDER_RE = /\b(?:account\s+holder|pemilik\s+rekening|beneficiary|nama\s+penerima|nama\s+pemilik)\b/i;
const ACCOUNT_HOLDER_NAME_RE =
  /\b(?:account\s+holder|pemilik\s+rekening|beneficiary\s+name|nama\s+penerima|nama\s+pemilik)\b/i;

/**
 * Non-identifying organizational attribute columns owned by a person (`Employee Department`,
 * `Staff Role`, `Departemen Karyawan`, `Jabatan Pegawai`), where the column holds a department,
 * division, branch, or job title rather than a person's name. Qualified person headers placed in
 * the opposite order (`Project Staff`, `Department Employee`, `Branch Staff`, `Karyawan Proyek`)
 * still identify people and remain `"name"` (fail-closed for PII).
 */
const ORG_ATTRIBUTE_EN_PART = "(?:department|division|cost\\s*center|role|position|title|branch|location|team|unit)";
const ORG_ATTRIBUTE_ID_PART = "(?:departemen|divisi|cost\\s*center|jabatan|posisi|cabang|lokasi|tim|unit)";
const PERSON_ATTRIBUTE_HEADER_RE = new RegExp(
  `^(?:(?:employee|staff|payee)(?:['’]s|s['’])?\\s+${ORG_ATTRIBUTE_EN_PART}|${ORG_ATTRIBUTE_ID_PART}\\s+(?:karyawan|pegawai|penerima))$`,
  "i",
);

/**
 * "Nama Akun", "Account Name", "Nama Barang", "Expense Name", "Revenue Name" title a ledger line,
 * not a person. Deliberately excludes `sales` / `penjualan` so person-name columns such as
 * `Sales Name` still pseudonymize people.
 */
const NON_PERSON_NAME_MODIFIER_PART =
  "(?:akun|account|perkiraan|barang|item|produk|product|jasa|service|proyek|project|bank|pos|kategori|category|sheet|kolom|column|file|berkas|dokumen|document|periode|period|mata\\s*uang|currency|beban|biaya|expense|cost|pendapatan|revenue|aset|asset|liabilitas|liability|ekuitas|equity|modal|anggaran|budget|laba|profit|rugi|loss|komponen|component|line|gl|ledger|coa|departemen|department|divisi|division|cost\\s*center|role|jabatan|posisi|position|title|branch|cabang|lokasi|location|team|tim)";
const NAME_HEADER_VETO_RE = new RegExp(`\\b${NON_PERSON_NAME_MODIFIER_PART}\\b`, "i");
/** Non-person head noun directly paired with `Name` / `Nama` (`Contractor Expense Name`, `Nama Beban Kontraktor`). */
const NON_PERSON_HEAD_NAME_RE = new RegExp(
  `\\b${NON_PERSON_NAME_MODIFIER_PART}\\s+name\\b|\\bname\\s+of\\s+(?:the\\s+)?(?:[a-z]+\\s+){0,3}${NON_PERSON_NAME_MODIFIER_PART}$|\\bnama\\s+${NON_PERSON_NAME_MODIFIER_PART}\\b`,
  "i",
);

/**
 * An account NUMBER, never a bank's name. "Bank" on its own titles the column that says where the
 * money went ("Bank Nusantara Sejahtera") — masking that as `[account]` hid a fact that identifies
 * nobody and cost the reader the payout route, so the word only counts with a number word beside it.
 */
const BANK_OR_NAME_PART =
  "(?:bank|bca|bri|bni|mandiri|bsi|permata|danamon|btn|panin|maybank|mega|uob|hsbc|citibank|jago|seabank|jenius|blu|cimb(?:\\s+niaga)?|ocbc(?:\\s+nisp)?)";
const ACCOUNT_HEADER_RE = new RegExp(
  `\\bno\\b\\.?\\s*(?:rek(?:ening)?|acct|account)\\b|\\bnomor\\s*rek|\\b(?:rekening|norek|acct)\\b|\\ba\\/c\\b|\\baccount\\s*(?:(?:no|number)\\b\\.?|#)|\\b${BANK_OR_NAME_PART}\\s*(?:(?:account|acct|a\\/c|no|number)\\b\\.?|#)`,
  "i",
);
const PREFIX_EXPLICIT_ACCOUNT_NUMBER_RE = /\bno\b\.?\s*(?:rek(?:ening)?|acct|account)\b|\bnomor\s*rek|\bnorek\b/i;
const SUFFIX_EXPLICIT_ACCOUNT_NUMBER_RE = new RegExp(
  `\\b(?:account|acct|a\\/c|rekening|${BANK_OR_NAME_PART})\\s*(?:no\\.|no\\b|number\\b|#)(?:\\s*(\\d+)\\b)?`,
  "gi",
);
const SHORT_ACCOUNT_MARKER_RE = /\bacct\b|\ba\/c\b/i;
const CARD_HEADER_RE = /\b(?:credit|debit|payment|atm|bank)?\s*card\b|\bkartu\b/i;
const TAX_ID_HEADER_RE = /\btax\s*(?:id|no\.?|number|code)\b/i;
const PHONE_EXPENSE_MODIFIER_RE =
  /\b(?:beban|biaya|expense|expenses|cost|costs|allowance|allowances|tunjangan|reimbursement|reimbursements|stipend|stipends|subsidy|subsidi|benefit|benefits|bill|bills|tagihan|fee|fees|budget|anggaran|claim|claims|klaim)\b/i;
const BALANCE_MODIFIER_RE = /\b(?:saldo|balance)\b/i;
/**
 * Ledger headings that mention `rekening` or `account` as a financial statement or accounting
 * category rather than an account number (`Rekening Koran` = bank statement, `Accounts
 * Payable/Receivable`). Deliberately excludes `Rekening Bank`, which in pasted Indonesian text
 * commonly introduces a real bank account number (`Rekening Bank: 1234567890`).
 */
const LEDGER_ACCOUNT_LABEL_RE = /\b(?:rekening\s+koran|accounts?\s+(?:payable|receivable))\b/i;

function isPhoneExpenseHeader(text: string): boolean {
  return PHONE_HEADER_RE.test(text) && PHONE_EXPENSE_MODIFIER_RE.test(text) && !EXPLICIT_PHONE_NUMBER_RE.test(text);
}

export function isAccountBalanceHeader(header: string): boolean {
  const text = header.trim().replace(/_/g, " ");
  return (
    ACCOUNT_HEADER_RE.test(text) &&
    (BALANCE_MODIFIER_RE.test(text) || LEDGER_ACCOUNT_LABEL_RE.test(text)) &&
    !isExplicitAccountNumberHeader(text)
  );
}

/**
 * True when a header explicitly asks for an account *number* (`No. Rekening`, `Nomor Rekening`,
 * `Norek`, `Account No.`, `Acct No.`, `A/C No.`, `Rekening No.`, `BCA No.`), while allowing
 * ordinal balance headings such as `Saldo Rekening No. 1` or `Account No. 1 Balance` to remain
 * balance headers rather than identifier columns.
 */
export function isExplicitAccountNumberHeader(header: string): boolean {
  const text = header.trim().replace(/_/g, " ");
  if (PREFIX_EXPLICIT_ACCOUNT_NUMBER_RE.test(text)) {
    return true;
  }
  const hasBalanceWord = BALANCE_MODIFIER_RE.test(text);
  for (const match of text.matchAll(SUFFIX_EXPLICIT_ACCOUNT_NUMBER_RE)) {
    const ordinal = match[1];
    if (!hasBalanceWord || !ordinal || ordinal.length > 3) {
      return true;
    }
  }
  return false;
}

/**
 * True when an account-classified label (such as `Rekening Bank` or `Bank Account`) is ambiguous
 * enough to hold a thousands-grouped cash-in-bank balance (`1.250.000.000`, `1,250,000,000`),
 * rejecting explicit account-number headings (`No. Rekening`, `Account No.`, `Rekening No.`) and
 * shorthand account-number markers (`Acct`, `Acct No.`, `A/C`, `BCA A/C`).
 */
export function allowsGroupedAccountBalance(header: string): boolean {
  const text = header.trim().replace(/_/g, " ");
  return !isExplicitAccountNumberHeader(text) && !SHORT_ACCOUNT_MARKER_RE.test(text);
}

const CURRENCY_OR_PAREN_MONEY_RE = /^(?:\s*(?:rp|idr|usd|eur|sgd|myr|gbp|aud|jpy|[$€£¥])|\s*\()/i;
const GROUPED_MONEY_CELL_RE =
  /^\s*[+-]?(?:[1-9]\d{0,2}(?:\.\d{3}){2,}(?:,\d+)?|[1-9]\d{0,2}(?:,\d{3}){2,}(?:\.\d+)?)\s*$/;

/**
 * True for values formatted unmistakably as currency or accounting negatives (`Rp 1.250.000.000`,
 * `$1,250,000`, `(23.960.000.000)`), never bare account digits.
 */
export function isCurrencyFormattedValue(value: string): boolean {
  return CURRENCY_OR_PAREN_MONEY_RE.test(value);
}

/**
 * True for currency/accounting formatted amounts OR thousands-grouped monetary balances with no
 * leading zero (`1.250.000.000`, `1,250,000,000`, `125.512.345`). Rejects bare digits, leading-zero
 * codes (`012.345.678`), hyphen/space-separated account numbers, and 4-digit trailing groups.
 */
export function isFormattedMoneyValue(value: string): boolean {
  return CURRENCY_OR_PAREN_MONEY_RE.test(value) || GROUPED_MONEY_CELL_RE.test(value);
}

const SPECIFIC_BANK_NAME_PART =
  "(?:bca|bri|bni|mandiri|bsi|permata|danamon|btn|panin|maybank|mega|uob|hsbc|citibank|jago|seabank|jenius|blu|cimb(?:\\s+niaga)?|ocbc(?:\\s+nisp)?)";
const BANK_CUE_MODIFIER_PART =
  "(?:bank|transfer|tujuan|destination|utama|primary|main|secondary|va|virtual\\s+account|iban|account|acct|a\\/c|rek(?:ening)?|no\\.?|nomor|number|#)";
const BANK_ACCOUNT_HEADER_RE = new RegExp(
  `^(?:${BANK_CUE_MODIFIER_PART}\\s+)*${SPECIFIC_BANK_NAME_PART}(?:\\s+${BANK_CUE_MODIFIER_PART})*$`,
  "i",
);
const PAYROLL_BANK_ACCOUNT_HEADER_RE = new RegExp(
  `^(?:(?:${BANK_CUE_MODIFIER_PART}|payroll)\\s+)*${SPECIFIC_BANK_NAME_PART}(?:\\s+(?:${BANK_CUE_MODIFIER_PART}|payroll))*$`,
  "i",
);

/**
 * Positive allowlist for bank-account cue headers (`BCA`, `Bank BCA`, `Mandiri`, `Transfer BCA`,
 * `BCA Utama`, and `Payroll BCA` / `BCA / Payroll` / `BCA_Payroll` when `allowPayrollWord` is
 * enabled). Any header carrying another word (`BCA Loan`, `BCA Payment`, `BCA November Balance`,
 * `PT Baja Karya Mandiri`) returns `false`.
 */
export function isBankAccountCueHeader(header: string, options: { readonly allowPayrollWord?: boolean } = {}): boolean {
  const normalized = header
    .trim()
    .replace(/_/g, " ")
    .replace(/\ba\/c\b/gi, "account")
    .replace(/[()[\]/:,;–—\-•·]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized === "" || isAccountBalanceHeader(header)) {
    return false;
  }
  return options.allowPayrollWord
    ? PAYROLL_BANK_ACCOUNT_HEADER_RE.test(normalized)
    : BANK_ACCOUNT_HEADER_RE.test(normalized);
}

/**
 * True for an unformatted account-number digit run (9–20 digits, plain or hyphen/space-grouped
 * without currency symbols, decimal/thousand dots or commas, signs, or accounting brackets).
 */
export function isBankAccountDigits(value: string): boolean {
  const trimmed = value.trim();
  if (!/^\d(?:[ -]?\d){8,19}$/.test(trimmed)) {
    return false;
  }
  if (/^\d{1,3}(?: \d{3})+$/.test(trimmed) || /^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return false;
  }
  const digits = trimmed.replace(/\D/g, "");
  return digits.length >= 9 && digits.length <= 20;
}

/**
 * True when a label explicitly names a personal/financial identifier kind (phone, email, NIK,
 * NPWP, tax ID, bank account number, or card), even if it also contains an amount word such as
 * "Balance inquiry phone" or "Total Card". Distinguishes genuine expense/balance labels such as
 * "Beban Telepon" and "Saldo Rekening" from phone/account-number columns using one shared rule
 * with {@link financeHeaderIsAmount}.
 */
export function financeHeaderNamesIdentifier(header: string): boolean {
  const text = normalizeHeaderForClassification(header);
  if (text === "") {
    return false;
  }
  return (
    NIK_HEADER_RE.test(text) ||
    NPWP_HEADER_RE.test(text) ||
    TAX_ID_HEADER_RE.test(text) ||
    EMAIL_HEADER_RE.test(text) ||
    (PHONE_HEADER_RE.test(text) && !isPhoneExpenseHeader(text)) ||
    (ACCOUNT_HEADER_RE.test(text) && !isAccountBalanceHeader(text)) ||
    (ACCOUNT_HOLDER_RE.test(text) && EXPLICIT_NUMBER_OR_ID_RE.test(text)) ||
    CARD_HEADER_RE.test(text)
  );
}

/**
 * True when a column holds figures: a header that names money, or one that names a period.
 *
 * The period half is not decoration. A profit-and-loss sheet heads its columns `2024` and `2023`, a
 * projection heads them `Tahun 3`, a budget `Q1 Budget` — no word in any of them says "amount", so
 * the 2024 cost of sales under the first of those fell through to free-text masking and came back
 * `[phone])`. The importer already knows these shapes (`./import-table/periods.ts`), so they are read
 * from there rather than spelled again here.
 */
export function financeHeaderIsAmount(header: string): boolean {
  const raw = header.trim();
  // Replace `_` with spaces so machine-style headers (`salary_idr`, `debit_card`, `net_amount`)
  // match `\b` word boundaries cleanly while keeping `e-mail`, `a/c`, and period shapes intact.
  const text = raw.replace(/_/g, " ");
  if (text === "" || financeHeaderNamesIdentifier(raw) || EXPLICIT_NAME_WORD_RE.test(text)) {
    return false;
  }
  if (NAME_HEADER_RE.test(text)) {
    // Only direct compensation/measure words ("Gaji Karyawan", "Bonus Staff") or phone expense
    // headings ("Tunjangan Telepon Karyawan") override a person-noun header; domain words like
    // "Payroll Employee" or "Sales Employee" stay employee-name columns.
    return COMPENSATION_AMOUNT_RE.test(text) || isPhoneExpenseHeader(text);
  }
  return (
    isPhoneExpenseHeader(text) ||
    COMPENSATION_AMOUNT_RE.test(text) ||
    FINANCE_LINE_AMOUNT_RE.test(text) ||
    isPeriodLabel(raw) ||
    isPeriodHeader(raw)
  );
}

/**
 * The kind a whole column carries, or `null` when the column holds figures or ordinary labels.
 * Order matters: the two tax/identity headers are read before the amount veto (so "Nomor Pokok
 * Wajib Pajak" is not thrown away as a tax amount), and everything else is read after it.
 */
export function classifyFinanceHeader(header: string): FinanceColumnKind | null {
  const raw = header.trim();
  const text = normalizeHeaderForClassification(raw);
  if (text === "") {
    return null;
  }
  if (NIK_HEADER_RE.test(text)) {
    return "nik";
  }
  if (NPWP_HEADER_RE.test(text)) {
    return "npwp";
  }
  if (financeHeaderIsAmount(raw)) {
    return null;
  }
  if (EMAIL_HEADER_RE.test(text)) {
    return "email";
  }
  if (PHONE_HEADER_RE.test(text) && !isPhoneExpenseHeader(text)) {
    return "phone";
  }
  // Explicit account-number or account-holder identifier headings (`Employee Account Number`,
  // `No. Rekening Karyawan`, `Payee Account No.`, `Bank Account Holder #`, `Account Holder ID`)
  // always classify as `"account"` so bare digits and IDs are masked to `[account]`.
  if (isExplicitAccountNumberHeader(text) || (ACCOUNT_HOLDER_RE.test(text) && EXPLICIT_NUMBER_OR_ID_RE.test(text))) {
    return "account";
  }
  // Account-holder name columns (`Employee Bank Account Name`, `Payee Account Name`,
  // `Account Holder Name (as on ID)`, `Nama Pemilik Rekening`) carry payee names rather than
  // account numbers; pseudonymizing them as `"name"` keeps payouts distinguishable and prevents
  // downstream readers from stripping `[account]` as a section tag.
  if (
    !EXPLICIT_NUMBER_OR_ID_RE.test(text) &&
    ((PERSON_NOUN_RE.test(text) && EXPLICIT_NAME_WORD_RE.test(text)) ||
      (PERSON_ROLE_WORD_RE.test(text) && EXPLICIT_NAME_WORD_RE.test(text) && !NON_PERSON_HEAD_NAME_RE.test(text)) ||
      ACCOUNT_HOLDER_NAME_RE.test(text))
  ) {
    return "name";
  }
  if (ACCOUNT_HEADER_RE.test(text) && !isAccountBalanceHeader(text)) {
    return "account";
  }
  if (
    (PERSON_NOUN_RE.test(text) && !PERSON_ATTRIBUTE_HEADER_RE.test(text)) ||
    (EXPLICIT_NAME_WORD_RE.test(text) && !NAME_HEADER_VETO_RE.test(text))
  ) {
    return "name";
  }
  return null;
}

/**
 * A pseudonym allocator for one scan. The same spelling always gets the same number within a scan
 * and the numbers follow first appearance, so totals still group per person after redaction.
 */
export function pseudonymAllocator(): (value: string) => string {
  const seen = new Map<string, string>();
  return (value: string) => {
    const key = value.trim().toLowerCase();
    const known = seen.get(key);
    if (known) {
      return known;
    }
    const next = `${FINANCE_NAME_PSEUDONYM_PREFIX} ${seen.size + 1}`;
    seen.set(key, next);
    return next;
  };
}
