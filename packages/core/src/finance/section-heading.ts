/**
 * Shared heading normalization helpers for balance-sheet import (`block-rows.ts`) and ratio
 * classification (`classify-rules.ts` / `classify.ts`) so both agree on collateral and deduction
 * clause boundaries.
 */

const COLLATERAL_INTRO_PART =
  "(?:(?:secured|collaterali[sz]ed|backed|pledged|guaranteed)\\s+(?:by|against|with|on)\\b|(?:secured|collaterali[sz]ed|collateral)\\s*:|pledged\\s+(?:as\\s+collateral(?:\\s+for)?|to\\s+secure|for\\b)|dijamin(?:\\s+(?:dengan|oleh))?\\b|dengan\\s+jaminan\\b)";

const DEDUCTION_INTRO_PART =
  "(?:net[\\s-]+of\\b\\s*:?|less\\b(?![\\s-]+than\\b)\\s*:?|exclud(?:ing|ed)\\b\\s*:?|minus\\b\\s*:?|after[\\s-]+deducting\\b\\s*:?|setelah[\\s-]+dikurangi\\b\\s*:?|dikurangi\\b\\s*:?|tidak[\\s-]+termasuk\\b\\s*:?)";

export const INVESTMENT_CLASS_QUALIFIER_PART =
  "held[\\s-]+(?:to[\\s-]+maturity|for[\\s-]+trading|as[\\s-]+investments?)|available[\\s-]+for[\\s-]+sale|dimiliki[\\s-]+hingga[\\s-]+jatuh[\\s-]+tempo|tersedia[\\s-]+untuk[\\s-]+dijual";

export const HELD_FOR_SALE_ASSET_PART =
  "(?:assets?\\s+(?:classified\\s+as\\s+)?held\\s+for\\s+sale|disposal\\s+groups?\\s+(?:classified\\s+as\\s+)?held\\s+for\\s+sale|aset\\s+(?:yang\\s+diklasifikasikan\\s+sebagai\\s+)?dimiliki\\s+untuk\\s+dijual)";

const SELF_ENTITY_PART =
  "(?:the\\s+)?(?:group|company|reporting\\s+entity|entity(?!\\s+(?:parent|holding|affiliate|related|associate)\\b)|perseroan|perusahaan(?!\\s+(?:induk|afiliasi|berelasi|asosiasi|terkait|lain)\\b)|grup(?!\\s+induk\\b)|entitas(?!\\s+(?:induk|afiliasi|berelasi|asosiasi|terkait|lain)\\b))";

export const LENDER_LOAN_VETO_PART = `\\bloans?\\s+(?:(?:\\(\\s*)?(?:(?:extended|granted|advanced|made)\\s+)?(?:\\(\\s*)?(?:to|receivable)\\b|(?:\\(\\s*)?(?:extended|granted|advanced|made)\\s+by\\s+${SELF_ENTITY_PART}\\b|(?:granted|advanced|made)\\b(?!\\s+(?:by|under|pursuant)\\b))|\\bpinjaman(?:\\s+(?:bank|jangka\\s+(?:pendek|panjang)|usaha|komersial|sindikasi))?\\s+(?:(?:\\(\\s*)?(?:yang\\s+diberikan\\s+)?(?:\\(\\s*)?kepada\\b|(?:\\(\\s*)?yang\\s+diberikan\\s+oleh\\s+${SELF_ENTITY_PART}\\b|yang\\s+diberikan\\b(?!\\s+oleh\\b))|\\badvances?\\s+to\\b|\\bdue\\s+from\\b`;

export const MATURITY_QUALIFIER_AFTER_LIST_PART = `(?:(?:${DEDUCTION_INTRO_PART}\\s+(?:(?:the|its|their|any|all)\\s+)?)?(?:(?:non[\\s-]?current|current|long[\\s-]?term|short[\\s-]?term)\\s+(?:portion|maturit)|bagian\\s+(?:lancar|jangka)))`;

const OUTER_COLLATERAL_STOP_PART = `(?:${MATURITY_QUALIFIER_AFTER_LIST_PART}|${INVESTMENT_CLASS_QUALIFIER_PART})`;

/**
 * Inside parentheses (`(Secured by Securities, Held to Maturity)`, `(Secured by Stock; Receivables)`),
 * consume collateral modifiers and list items up to `)` unless an explicit maturity/exclusion
 * qualifier begins a new clause (`(Secured by Receivables, Current Portion)`).
 */
const PAREN_COLLATERAL_RE = new RegExp(
  `\\b${COLLATERAL_INTRO_PART}(?:[^();,\\n–—-]|(?<=\\S)-(?=\\S)|[,;](?!\\s*${MATURITY_QUALIFIER_AFTER_LIST_PART}))*`,
  "gi",
);

/**
 * Outside parentheses (`Current Portion of Debt Secured by Land; Held to Maturity`), stop before
 * both maturity/exclusion qualifiers and standalone investment-classification qualifiers.
 */
const OUTER_COLLATERAL_RE = new RegExp(
  `\\b${COLLATERAL_INTRO_PART}(?:[^();,\\n–—-]|(?<=\\S)-(?=\\S)|[,;](?!\\s*${OUTER_COLLATERAL_STOP_PART}))*`,
  "gi",
);

const PAREN_GROUP_RE = /\(([^()]*)\)/g;
const EMPTY_PARENS_RE = /\s*\(\s*[,;:\s]*\)\s*/g;

/**
 * Remove collateral/pledge clauses (`(Secured by Receivables)`, `(Secured by Securities, Held to
 * Maturity)`, `(Secured by Stock; Receivables)`, `(Pledged as Collateral for Borrowings)`) with
 * parenthetical scope awareness so the heading's subject, explicit maturity qualifiers (`Current
 * Portion`), and separate heading-level investment qualifiers (`; Held to Maturity`) stay intact.
 */
export function stripCollateralClauses(segment: string): string {
  const parensCleaned = segment.replace(PAREN_GROUP_RE, (_full, inner: string) => {
    const cleanedInner = inner
      .replace(PAREN_COLLATERAL_RE, " ")
      .replace(/^[\s,;]+|[\s,;]+$/g, "")
      .trim();
    return cleanedInner === "" ? " " : `(${cleanedInner})`;
  });
  return parensCleaned
    .replace(OUTER_COLLATERAL_RE, " ")
    .replace(EMPTY_PARENS_RE, " ")
    .replace(/,\s*(?=[);–—]|$)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Match a deduction clause (`Net of Current Portion`, `Net-of Current Portion`,
 * `After-Deducting Current Portion`, `Less Current Portion and Current Maturities`,
 * `Less: (Current Portion)`, `Less Current Portion of Leases`, `Excluding Current Portion`) before
 * punctuation is flattened so coordinated and directly parenthesized deductions are removed
 * together while standalone investment qualifiers (`Held to Maturity`) and positive maturity
 * qualifiers before or after an unrelated deduction (`Current Portion, Less Current Portion of
 * Leases`, `Net of Discount (Current Portion)`, `Net of Discount, Current Portion`) remain intact.
 */
const DEDUCTION_BODY_PART = "(?:[^();–—\\n-]|(?<=\\S)-(?=\\S))";
const DEDUCTION_CLAUSE_RE = new RegExp(
  `\\b${DEDUCTION_INTRO_PART}(?:\\s*\\([^()]*\\))?(?:(?:\\b(?:and|dan)\\b|&|,)\\s*\\([^()]*\\)|${DEDUCTION_BODY_PART})*`,
  "gi",
);
const STANDALONE_INVESTMENT_CLAUSE_RE = new RegExp(`^\\s*(?:${INVESTMENT_CLASS_QUALIFIER_PART})\\b`, "i");
const STANDALONE_MATURITY_CLAUSE_RE =
  /^\s*(?:(?:non[\s-]?current|current|long[\s-]?term|short[\s-]?term)\s+(?:portion|maturit(?:y|ies))|bagian\s+(?:lancar|jangka\s+(?:pendek|panjang)))\b/i;
const COLON_DEDUCTION_RE =
  /^\s*(?:net[\s-]+of|less|exclud(?:ing|ed)|minus|after[\s-]+deducting|setelah[\s-]+dikurangi|dikurangi|tidak[\s-]+termasuk)\s*:/i;
const HAS_MATURITY_WORD_RE = /\b(?:portion|maturit(?:y|ies)|bagian\s+(?:lancar|jangka))\b/i;

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")" && depth > 0) {
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function unwrapOuterParens(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith("(") && trimmed.endsWith(")") ? trimmed.slice(1, -1).trim() : trimmed;
}

export function stripDeductionClauses(segment: string): string {
  return segment
    .replace(DEDUCTION_CLAUSE_RE, (match) => {
      const parts = splitTopLevelCommas(match);
      const kept: string[] = [];
      let inDeduction = true;
      const isColonList = COLON_DEDUCTION_RE.test(parts[0] ?? "");
      let deductionMentionsMaturity = HAS_MATURITY_WORD_RE.test(parts[0] ?? "");
      for (let i = 1; i < parts.length; i += 1) {
        const part = (parts[i] ?? "").trim();
        if (part === "") {
          continue;
        }
        if (!inDeduction) {
          kept.push(part);
          continue;
        }
        const unwrapped = unwrapOuterParens(part);
        if (STANDALONE_INVESTMENT_CLAUSE_RE.test(unwrapped)) {
          inDeduction = false;
          kept.push(part);
          continue;
        }
        const nextPart = parts.slice(i + 1).find((entry) => entry.trim() !== "") ?? "";
        const nextUnwrapped = unwrapOuterParens(nextPart);
        const isPositiveMaturity =
          !isColonList &&
          STANDALONE_MATURITY_CLAUSE_RE.test(unwrapped) &&
          !deductionMentionsMaturity &&
          (nextUnwrapped === "" || STANDALONE_INVESTMENT_CLAUSE_RE.test(nextUnwrapped));
        if (isPositiveMaturity) {
          inDeduction = false;
          kept.push(part);
          continue;
        }
        if (HAS_MATURITY_WORD_RE.test(unwrapped)) {
          deductionMentionsMaturity = true;
        }
      }
      return kept.length > 0 ? `, ${kept.join(", ")}` : " ";
    })
    .replace(EMPTY_PARENS_RE, " ")
    .replace(/,\s*,+/g, ",")
    .replace(/,\s*(?=[);–—]|$)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const INCLUSION_INTRO_PART =
  "(?:includ(?:ing|es?)\\b|incl\\.(?=\\s|$)|incl\\b|comprising\\b|consisting\\s+of\\b|termasuk\\b|meliputi\\b|terdiri\\s+(?:atas|dari)\\b)";
const PAREN_INCLUSION_RE = new RegExp(`\\b${INCLUSION_INTRO_PART}[^()]*`, "gi");
const OUTER_INCLUSION_RE = new RegExp(`\\b${INCLUSION_INTRO_PART}(?:[^();–—\\n-]|(?<=\\S)-(?=\\S))*`, "gi");

/**
 * Remove inclusion clauses (`Current Assets (Including Employee Loans)`, `Current Assets,
 * Including Staff Loans`, `Aset Lancar (Termasuk Pinjaman Karyawan)`) so asset headings keep their
 * heading subject without embedded included balances falsely triggering debt vetoes.
 */
export function stripInclusionClauses(segment: string): string {
  const parensCleaned = segment.replace(PAREN_GROUP_RE, (_full, inner: string) => {
    const cleanedInner = inner
      .replace(PAREN_INCLUSION_RE, " ")
      .replace(/^[\s,;]+|[\s,;]+$/g, "")
      .trim();
    return cleanedInner === "" ? " " : `(${cleanedInner})`;
  });
  return parensCleaned
    .replace(OUTER_INCLUSION_RE, (match) => {
      const parts = splitTopLevelCommas(match);
      const kept: string[] = [];
      let inInclusion = true;
      for (let i = 1; i < parts.length; i += 1) {
        const part = (parts[i] ?? "").trim();
        if (part === "") {
          continue;
        }
        if (!inInclusion) {
          kept.push(part);
          continue;
        }
        const unwrapped = unwrapOuterParens(part);
        if (STANDALONE_INVESTMENT_CLAUSE_RE.test(unwrapped) || STANDALONE_MATURITY_CLAUSE_RE.test(unwrapped)) {
          inInclusion = false;
          kept.push(part);
        }
      }
      return kept.length > 0 ? `, ${kept.join(", ")}` : " ";
    })
    .replace(EMPTY_PARENS_RE, " ")
    .replace(/,\s*,+/g, ",")
    .replace(/,\s*(?=[);–—]|$)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const BORROWING_SUBJECT_RE =
  /\b(?:debts?(?!\s+(?:securities|instruments?|investments?|holdings?)\b)|borrowings?|loans?|credit\s+facilit(?:y|ies)|bank\s+facilit(?:y|ies)|notes?\s+payable|bonds?\s+payable|lease\s+liabilit(?:y|ies)|liabilit(?:y|ies)|utang|hutang|pinjaman|liabilitas|kewajiban|obligasi|(?:debt\s+)?securities\s+(?:issued(?!\s+by\b)|payable))\b/i;

const FUNDING_SOURCE_STOP_PART = `(?:${OUTER_COLLATERAL_STOP_PART}|maturing\\s+within\\b|jatuh\\s+tempo\\s+dalam\\b)`;
export const FUNDING_SOURCE_VALUE_PART = `(?:[^\\s,;:–—()\\n-]|\\s(?!\\s*${FUNDING_SOURCE_STOP_PART})|(?<=\\S)-(?=\\S))+`;
const FUNDING_SOURCE_KEEP_KEYWORD_RE = new RegExp(
  `\\b(payable|issued)\\s+to\\s+${FUNDING_SOURCE_VALUE_PART}`,
  "gi",
);
const FUNDING_SOURCE_STRIP_RE = new RegExp(
  `(?:(?<!\\b(?:due|purchased|acquired|bought|receivables?|advances?|piutang|proceeds)\\s+)\\b(?:from|with|dari)\\s+${FUNDING_SOURCE_VALUE_PART}|\\b(?:(?:granted|provided|extended|made|advanced)\\s+by|yang\\s+diberikan\\s+oleh)\\s+(?!${SELF_ENTITY_PART}\\b)${FUNDING_SOURCE_VALUE_PART}|\\b(?:(?:due|owed)\\s+to|terutang\\s+kepada)\\s+${FUNDING_SOURCE_VALUE_PART})`,
  "gi",
);

/**
 * Separate an external lender/funding-source suffix (`from the European Investment Bank`,
 * `granted by Asian Investment Bank`, `dari Bank Investasi Eropa`, `payable to Global Asset
 * Holdings`) from a borrowing/debt heading so institutional lender names containing words like
 * `Investment`, `Asset`, or `Holdings` never suppress debt classification, while preserving
 * maturity/investment qualifiers (`from Banks Current Portion`, `from Banks Held for Trading`),
 * lender-side loan vetoes (`Loans Granted by the Group`, `Loans Extended to Employees`,
 * `Due from ...`), and investment holdings (`Debt Securities Issued by ...`, `Bond Holdings ...`).
 */
export function stripFundingSourceSuffix(segment: string): string {
  const initialMatch = BORROWING_SUBJECT_RE.exec(segment);
  if (!initialMatch) {
    return segment;
  }
  const afterKeep = segment.replace(FUNDING_SOURCE_KEEP_KEYWORD_RE, (full, keyword: string, offset: number) =>
    offset >= initialMatch.index ? keyword : full,
  );
  const subjectMatch = BORROWING_SUBJECT_RE.exec(afterKeep);
  if (!subjectMatch) {
    return afterKeep;
  }
  const subjectEnd = subjectMatch.index + subjectMatch[0].length;
  return afterKeep
    .replace(FUNDING_SOURCE_STRIP_RE, (full, offset: number) => (offset >= subjectEnd ? " " : full))
    .replace(EMPTY_PARENS_RE, " ")
    .replace(/,\s*(?=[);–—]|$)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Balance-sheet account modifiers shared between workbook P&L/contra-revenue boundary detection
 * (`block-rows.ts`) and ratio section vetoes (`classify-rules.ts` / `classify.ts`) so refund
 * payables/liabilities (`Revenue Refunds Payable`, `Refund Liabilities for Sales Returns`),
 * advance/deposit liabilities (`Revenue - Advance Fees`, `Customer Deposits`), and
 * contract/deferred revenue headings (`Revenue from Services (Contract Liability)`,
 * `Pendapatan (Tangguhan)`) stay on their balance-sheet parent rather than resetting as P&L.
 */
export const CORE_STRICT_BALANCE_SHEET_ACCOUNT_MODIFIER_PART =
  "\\b(?:prepaid|prepayments?|deferred|unearned|unbilled|accrued|accruals?|unpaid|advances?|deposits?|payables?|receivables?|assets?(?!\\s+management\\b)|aset(?!\\s+kelolaan\\b)|liabilit(?:y|ies)|liabilitas|kewajiban|utang|hutang|piutang|obligations?|dibayar[\\s-]+di[\\s-]?muka|diterima[\\s-]+di[\\s-]?muka|tangguhan|yang\\s+ditangguhkan|belum\\s+ditagih|masih\\s+harus\\s+(?:dibayar|diterima))\\b";

const COORDINATED_CONTRA_ALLOWANCE_LOOKBEHIND =
  "(?<!\\b(?:returns?|refunds?|rebates?|discounts?)\\s+(?:and|or)\\s+)(?<!\\b(?:returns?|refunds?|rebates?|discounts?)\\s*&\\s*)(?<!\\b(?:returns?|refunds?|rebates?|discounts?)\\s*,\\s*(?:(?:and|or|&)\\s+)?)";
const VALUATION_OR_PROVISION_MODIFIER_PART = `(?:\\b(?:provisions?(?!\\s+of\\b)|reserves?(?!\\s+(?:bank|management|servicing|services?|operations?|advisory|consulting)\\b)|provisi\\s+(?:untuk|atas|retur|pengembalian|garansi|jangka\\s+(?:pendek|panjang)|liabilitas|kewajiban)|(?:cadangan|penyisihan)\\s+(?:untuk|atas|retur|pengembalian|kerugian|piutang|garansi))\\b|${COORDINATED_CONTRA_ALLOWANCE_LOOKBEHIND}\\ballowances?\\s+for\\b)`;

export const STRICT_BALANCE_SHEET_ACCOUNT_MODIFIER_PART = `(?:${CORE_STRICT_BALANCE_SHEET_ACCOUNT_MODIFIER_PART}|${VALUATION_OR_PROVISION_MODIFIER_PART})`;

export const BALANCE_SHEET_ACCOUNT_MODIFIER_PART = `(?:\\b(?:prepaid|prepayments?|deferred|unearned|unbilled|accrued|accruals?|unpaid|advances?|deposits?(?!\\s+(?:accounts?|banking|services?)\\s+(?:(?:fee|service)\\s+)?revenues?\\b)|payables?|receivables?|assets?(?!\\s+management\\b)|aset(?!\\s+kelolaan\\b)|liabilit(?:y|ies)|liabilitas|kewajiban|utang|hutang|piutang|obligations?|dibayar[\\s-]+di[\\s-]?muka|diterima[\\s-]+di[\\s-]?muka|tangguhan|yang\\s+ditangguhkan|belum\\s+ditagih|masih\\s+harus\\s+(?:dibayar|diterima))\\b|${VALUATION_OR_PROVISION_MODIFIER_PART})`;

const CORE_STRICT_BALANCE_SHEET_MODIFIER_RE = new RegExp(CORE_STRICT_BALANCE_SHEET_ACCOUNT_MODIFIER_PART, "i");
const VALUATION_OR_PROVISION_MODIFIER_RE = new RegExp(VALUATION_OR_PROVISION_MODIFIER_PART, "i");
const EXPLICIT_EXPENSE_HEAD_WITH_DETAIL_RE =
  /^(?:(?:total|jumlah)\s+)?(?:(?:operating|other|general|admin(?:istrative)?|selling|sg&a|non[\s-]?operating|finance|financial|interest)(?:\s+(?:and|&)\s+(?:general|admin(?:istrative)?|selling))?\s+(?:expenses?|costs?)|expenses?|cost\s+of(?:\s+[^():–—-]+)?|beban(?:\s+(?:usaha|operasi(?:onal)?|penjualan|umum\s+dan\s+administrasi|keuangan|bunga|lain(?:[\s-]+lain)?))?|biaya(?:\s+(?:usaha|operasi(?:onal)?))?)(?=\s*(?:\(|[:–—]|-\s))/i;
const EXPENSE_MOVEMENT_PHRASE_RE =
  /\b(?:changes?|movements?|increases?|decreases?|additions?|releases?|reversals?|utili[sz]ations?|adjustments?|charges?|perubahan|penambahan|pembalikan)\s+(?:in|to|of|for|on|atas)\s+[^,;:–—()]+/gi;
const EXPLICIT_STOCK_BALANCE_QUALIFIER_RE =
  /\b(?:opening|closing|beginning|ending|carried[\s-]+forward|carry[\s-]?forward)\b/i;
const DATE_OR_PERIOD_TOKEN_PART =
  "(?:(?:[a-z0-9'’]+[-‐‑])*(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|q[1-4]|h[12]|fy\\d*|(?:19|20)\\d{2})(?:[-‐‑][a-z0-9'’]+)*|\\d+(?:[-‐‑]\\d+)*)";
const NON_PROVISION_MODIFIER_TOKEN_PART =
  "(?:and|or|with|without|plus|includ(?:ing|es?)|exclud(?:ing|es?)|less|minus|for|of|on|in|to|from|by|at|as|vs|versus|dan|atau|dengan|termasuk|untuk|atas|costs|expenses|fees|charges)";
const CLOSING_OR_OPENING_AT_PART = `(?:(?:at|as\\s+at|as\\s+of)\\s+(?:(?:year[\\s-]?end|period[\\s-]?end|quarter[\\s-]?end|month[\\s-]?end|balance[\\s-]?sheet\\s+date)\\b|${DATE_OR_PERIOD_TOKEN_PART}(?:,?\\s+${DATE_OR_PERIOD_TOKEN_PART}){0,2}(?=\\s))\\s+)?`;
const CLOSING_OR_OPENING_MODIFIER_PART = `(?:(?!${NON_PROVISION_MODIFIER_TOKEN_PART}(?=\\s))[a-z0-9'’]+(?:[-‐‑][a-z0-9'’]+)*\\s+){0,3}`;
const ENDING_OR_BEGINNING_MODIFIER_PART = `(?:(?!(?:${NON_PROVISION_MODIFIER_TOKEN_PART}|${DATE_OR_PERIOD_TOKEN_PART})(?=\\s))[a-z0-9'’]+(?:[-‐‑][a-z0-9'’]+)*\\s+){0,3}`;
const PROVISION_BALANCE_NOUN_PART = "(?:provisions?|reserves?|allowances?|provisi|cadangan|penyisihan)";
const CLOSING_CLOSURE_PREFIX_LOOKBEHIND =
  "(?<!\\b(?:store|plant|branch|office|facility|factory|site|shop|location|warehouse|deal|loan|transaction|project|contract|account)\\s+)";
const REPORTING_PERIOD_PHRASE_RE = new RegExp(
  `\\b(?:year|period|quarter|month|half|week|fiscal)\\s+(?:closing|opening|ending|beginning)\\s+(?:on\\s+)?${DATE_OR_PERIOD_TOKEN_PART}(?:,?\\s+${DATE_OR_PERIOD_TOKEN_PART}){0,2}\\b`,
  "gi",
);
const BALANCE_SHEET_DETAIL_BALANCE_RE = new RegExp(
  `\\b(?:balances?|carried[\\s-]+forward|carry[\\s-]?forward|carrying\\s+(?:amount|value)|saldo)\\b|${CLOSING_CLOSURE_PREFIX_LOOKBEHIND}\\b(?:closing|opening)\\s+${CLOSING_OR_OPENING_AT_PART}${CLOSING_OR_OPENING_MODIFIER_PART}${PROVISION_BALANCE_NOUN_PART}\\b|\\b(?:ending|beginning)\\s+${ENDING_OR_BEGINNING_MODIFIER_PART}${PROVISION_BALANCE_NOUN_PART}\\b`,
  "i",
);

function stripTopLevelExpenseDetails(segment: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) {
        depth -= 1;
      }
      continue;
    }
    if (depth > 0) {
      continue;
    }
    if (ch === ":" || ch === "–" || ch === "—") {
      break;
    }
    if (ch === "-" && segment[i - 1] === " " && segment[i + 1] === " ") {
      break;
    }
    out += ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

export function hasValuationOrProvisionModifier(segment: string): boolean {
  return VALUATION_OR_PROVISION_MODIFIER_RE.test(segment);
}

/**
 * Check whether a heading carries a balance-sheet account modifier (`Payable`, `Accrued`,
 * `Prepaid`, `Deferred`, `Contract Liability`, `Provision for Sales Returns`, `Operating Expense
 * Provisions`, `Operating Expenses (Closing Provision Balance)`), while allowing provision/reserve
 * expense descriptions and period movements inside explicitly named expense sections (`Operating
 * Expenses (Warranty Provisions (US))`, `Operating Expenses (Change in Warranty Provision
 * Balance)`, `Operating Expenses: Credit Loss Reserves`).
 */
export function hasStrictBalanceSheetAccountModifier(segment: string): boolean {
  if (CORE_STRICT_BALANCE_SHEET_MODIFIER_RE.test(segment)) {
    return true;
  }
  if (!VALUATION_OR_PROVISION_MODIFIER_RE.test(segment)) {
    return false;
  }
  const withoutReportingOrMovement = segment
    .replace(REPORTING_PERIOD_PHRASE_RE, " ")
    .replace(EXPENSE_MOVEMENT_PHRASE_RE, (match) =>
      EXPLICIT_STOCK_BALANCE_QUALIFIER_RE.test(match) ? match : " ",
    );
  if (
    EXPLICIT_EXPENSE_HEAD_WITH_DETAIL_RE.test(segment) &&
    !BALANCE_SHEET_DETAIL_BALANCE_RE.test(withoutReportingOrMovement)
  ) {
    const headOnly = stripTopLevelExpenseDetails(segment);
    return VALUATION_OR_PROVISION_MODIFIER_RE.test(headOnly);
  }
  return true;
}

const TAX_REFUND_WORD_PART =
  "(?:vat|gst|ppn|pph|tax(?:es|ation)?|pajak|customs?|dut(?:y|ies)|excise|withholding|income\\s+tax|sales\\s+tax|value[\\s-]+added\\s+tax)";
const TAX_REFUND_PREFIX_PART = `${TAX_REFUND_WORD_PART}\\s+`;
const TAX_OBJECT_FOLLOW_PART = "(?:tax(?:es|ation)?|vat|gst|dut(?:y|ies)|lev(?:y|ies)|pajak|ppn|pph)";
const HEADING_TOKEN_PART = "[a-z0-9'’-]+";

const CONTRA_ITEM_PART = "(?:refunds?|rebates?|returns?|allowances?|discounts?|chargebacks?)";
const COORDINATED_CONTRA_PART = `(?:refunds?|rebates?|returns?)(?:(?:\\s*,\\s*(?:(?:and|&|or)\\s+)?|\\s+(?:and|&|or)\\s+)${CONTRA_ITEM_PART}){0,2}`;
const NON_REV_OR_TAX_PREFIX_PART = `(?:(?!(?:revenues?|sales|pendapatan|penjualan|${TAX_REFUND_WORD_PART})\\b)${HEADING_TOKEN_PART}\\s+){0,3}`;
const CONTRA_OBJECT_MODIFIER_PART = `(?:(?!${TAX_REFUND_WORD_PART}\\s+(?:of|on|for|from|atas)\\b)${HEADING_TOKEN_PART}\\s+)`;
const TAX_REFUND_NOUN_PART = "(?:refunds?|rebates?|returns?|credits?|claims?)";
const COORDINATED_TAX_REFUND_NOUN_PART = `${TAX_REFUND_NOUN_PART}(?:(?:\\s*,\\s*(?:(?:and|&|or)\\s+)?|\\s+(?:and|&|or)\\s+)${TAX_REFUND_NOUN_PART}){0,2}`;
const REPORTING_PERIOD_END_PART =
  "(?:(?:fy|cy)\\s*\\d{2,4}|q[1-4](?:\\s*\\d{2,4})?|h[12](?:\\s*\\d{2,4})?|ytd|(?:19|20)\\d{2}(?:[/-](?:(?:19|20)?\\d{2}))?|(?:prior|previous|current|last)\\s+(?:years?|periods?|quarters?)|tahun\\s+(?:19|20)\\d{2})\\b";
const TAX_REFUND_NOUN_END_PART = `(?=$|\\s*[,;:–—()]|\\s+(?:of|on|for|from|atas|over|upon|receivables?|recoverables?|payables?|balances?|carryforwards?|claims?)\\b|\\s+${REPORTING_PERIOD_END_PART})`;
const TAX_OBJECT_END_PART = `(?=$|\\s*[,;:–—()]|\\s+(?:of|on|for|from|atas|over|upon|penalt(?:y|ies)|interest|fines?|surcharges?|assessments?|overpayments?|payments?|balances?|liabilit(?:y|ies)|credits?|claims?)\\b|\\s+${REPORTING_PERIOD_END_PART}|\\s+(?:paid|collected|withheld|remitted|assessed|charged|incurred|levied|imposed|overpaid|underpaid|prepaid|borne|payable|recoverable|refundable|receivable)(?=$|\\s*[,;:–—()]|\\s+(?:of|on|for|from|at|as|in|by|to|into|with|via|through|over|upon|under|during|before|after|per|atas|di|pada|oleh|dari|untuk)\\b|\\s+${REPORTING_PERIOD_END_PART})|\\s+(?:filing|late|underpayment|assessment|withholding)\\s+(?:penalt(?:y|ies)|interest|fines?|surcharges?|assessments?|overpayments?|payments?)\\b)`;
const INDONESIAN_TAX_REFUND_PART = `(?:(?:pengembalian|restitusi|klaim|kredit)\\s+(?:(?:atas|dari)\\s+)?(?:${HEADING_TOKEN_PART}\\s+){0,2}${TAX_OBJECT_FOLLOW_PART}\\b|(?:ppn|pph|pajak)\\s+(?:lebih\\s+bayar|restitusi|pengembalian)\\b)`;

export const TAX_REFUND_HEADING_PART = `^(?:(?:total|jumlah)\\s+)?(?:(?:${HEADING_TOKEN_PART}\\s+){0,2}${TAX_REFUND_PREFIX_PART}${COORDINATED_TAX_REFUND_NOUN_PART}${TAX_REFUND_NOUN_END_PART}|${NON_REV_OR_TAX_PREFIX_PART}${COORDINATED_CONTRA_PART}\\s+(?:of|on|for|from)\\s+(?:${HEADING_TOKEN_PART}\\s+){0,3}(?:(?:sales|income|revenue)\\s+)?${TAX_OBJECT_FOLLOW_PART}${TAX_OBJECT_END_PART}|${INDONESIAN_TAX_REFUND_PART})`;

export const CONTRA_REVENUE_SECTION_PART = `^(?:(?:total|jumlah)\\s+)?(?!${TAX_REFUND_PREFIX_PART})(?:(?:(?:${HEADING_TOKEN_PART}\\s+){0,3}(?:revenues?|sales|incomes?|customers?(?:['’]s?)?)\\s+${COORDINATED_CONTRA_PART})|(?:${NON_REV_OR_TAX_PREFIX_PART}${COORDINATED_CONTRA_PART}\\s+(?:of|on|for|from)\\s+${CONTRA_OBJECT_MODIFIER_PART}{0,4}(?:revenues?|incomes?|sales)(?!\\s+${TAX_OBJECT_FOLLOW_PART}\\b))|(?:(?:retur|potongan|pengembalian)\\s+(?!${TAX_REFUND_PREFIX_PART})(?:(?:atas|dari)\\s+)?${CONTRA_OBJECT_MODIFIER_PART}{0,3}(?:penjualan|pendapatan)(?!\\s+${TAX_OBJECT_FOLLOW_PART}\\b)))\\b`;

const CONTRA_REVENUE_SECTION_RE_SHARED = new RegExp(CONTRA_REVENUE_SECTION_PART, "i");
const TAX_REFUND_HEADING_RE_SHARED = new RegExp(TAX_REFUND_HEADING_PART, "i");

/**
 * Normalize slash-separated activity pairs (`Retail/Wholesale`) and curly possessives
 * (`Customer’s`) while preserving commas and parentheses so comma-list contra-revenue headings and
 * parenthesized net-revenue qualifiers (`Net Revenue (Adjusted for ...)`) match consistently.
 */
function normalizeContraRevenueText(segment: string): string {
  return segment
    .replace(/[’']/g, "'")
    .replace(/\s*\/\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isContraRevenueText(segment: string): boolean {
  if (isTaxRefundText(segment)) {
    return false;
  }
  return (
    CONTRA_REVENUE_SECTION_RE_SHARED.test(segment) ||
    CONTRA_REVENUE_SECTION_RE_SHARED.test(normalizeContraRevenueText(segment))
  );
}

export function isTaxRefundText(segment: string): boolean {
  return (
    TAX_REFUND_HEADING_RE_SHARED.test(segment) ||
    TAX_REFUND_HEADING_RE_SHARED.test(normalizeContraRevenueText(segment))
  );
}

const CLAUSE_WORD_PART = "(?:[^\\s,;:–—()\\n-]|(?<=\\S)-(?=\\S))+";
const ACTIVITY_OBJECT_MODIFIER_PART =
  "(?:(?:the|our|its|their|customer|client|trade|fixed|current|non[\\s-]?current|short[\\s-]?term|long[\\s-]?term|accounts?)\\s+){0,2}";
const ACTIVITY_OBJECT_NOUN_PART =
  "(?:receivables?|payables?|deposits?|advances?|prepayments?|assets?|liabilit(?:y|ies)|obligations?|reserves?|provisions?|piutang|utang|hutang|aset|liabilitas)";
const ACTIVITY_OBJECT_COORDINATED_PART = `(?:\\s+(?:and|&|or)\\s+${ACTIVITY_OBJECT_MODIFIER_PART}${ACTIVITY_OBJECT_NOUN_PART})?`;
const ACTIVITY_GERUND_HEAD_PART =
  "(?:servicing|managing|collecting|processing|financing|administering|maintaining|funding|acquiring|holding|operating|originating|monitoring|handling|insuring|securiti[sz]ing|hedging|auditing|reconciling|recovering|settling|clearing|factoring|pengelolaan|penagihan|pemrosesan|pembiayaan|administrasi)";
const COST_OF_OPERATING_ACTIVITY_HEAD_PART =
  "(?:servicing|managing|collecting|processing|financing|administering|maintaining|funding|operating|originating|monitoring|handling|insuring|securiti[sz]ing|hedging|auditing|reconciling|recovering|settling|clearing|factoring|distributing|pengelolaan|penagihan|pemrosesan|pembiayaan|administrasi)";
const COST_OF_OPERATING_ACTIVITY_OF_HEAD_PART =
  "(?:custody|safekeeping|storage|warehousing|transport(?:ation)?|shipping|logistics|insurance|insuring|valuation|appraisal|inspection|protection|security|stewardship|servicing|service|collection|collecting|management|managing|processing|administration|administering|maintenance|maintaining|repairs?|operation|operations|operating|origination|originating|monitoring|handling|recovery|recovering|settlement|settling|clearing|factoring|securiti[sz]ation|securiti[sz]ing|financing|funding|hedging|auditing|audit|verification|reconciliation|reconciling|distribution|distributing|fulfillment|delivery|support|disposal|liquidation|leasing|rental|licensing|registration|brokerage|underwriting|compliance|reporting|governance|restructuring|transfers?)";
const REVENUE_ACCOUNT_MODIFIER_END_PART =
  "(?=$|\\s*[,;:–—()]|\\s+(?:to|from|for|of|by|on|in|atas|kepada|dari|balances?|portions?|amounts?|accounts?|revenues?|incomes?|liabilit(?:y|ies)|assets?|payables?|receivables?|provisions?|reserves?|obligations?|pendapatan|liabilitas|kewajiban|aset|saldo)\\b)";
const REVENUE_PREPAID_MODIFIER_END_PART =
  "(?=$|\\s*[,;:–—()]|\\s+(?:to|from|for|of|by|on|atas|dari|balances?|portions?|amounts?|liabilit(?:y|ies)|assets?|payables?|receivables?|provisions?|reserves?|obligations?)\\b)";
const LIABILITY_PROVISION_MODIFIER_PART =
  "(?:onerous(?:\\s+contract)?|contract|returns?|refunds?|warrant(?:y|ies)|loss(?:es)?|credit\\s+loss|impairment|bad\\s+debt|tax(?:es)?|liabilit(?:y|ies)|restructuring|decommissioning|remediation|restoration|rehabilitation|environmental|litigation|legal\\s+(?:claims?|disputes?)|claims?|rebates?|discounts?|severance|pension|bonus|(?:long[\\s-]?service|annual|sick|paid|unpaid|holiday|vacation)?\\s*leave|(?:holiday|vacation)\\s+pay|self[\\s-]?insurance|gratuity|retrenchment|redundancy|dilapidation|make[\\s-]?good|asset\\s+retirement|recall|defect|dispute|arbitration|claim\\s+settlement|(?:pension|retirement|post[\\s-]?employment|employee|staff|termination|severance|defined|long[\\s-]?term|short[\\s-]?term)\\s+benefits?|contingenc(?:y|ies)|contingent|financial\\s+guarantee|indemnit(?:y|ies)|penalt(?:y|ies)|fines?|cost\\s+overrun|overrun)";
const REVENUE_PROVISION_STOP_PART = `(?:provisions?\\s+(?:for|balances?|liabilit(?:y|ies)|accounts?|reserves?|obligations?)\\b|provisions${REVENUE_PREPAID_MODIFIER_END_PART}|${LIABILITY_PROVISION_MODIFIER_PART}\\s+provision${REVENUE_PREPAID_MODIFIER_END_PART})`;
const REVENUE_SOURCE_STOP_PART = `(?:received\\s+in\\s+advance|paid\\s+in\\s+advance|in\\s+advance|diterima[\\s-]+di[\\s-]?muka|dibayar[\\s-]+di[\\s-]?muka|tangguhan|yang\\s+ditangguhkan|belum\\s+ditagih|masih\\s+harus\\s+(?:dibayar|diterima)|contract\\s+(?:liabilit(?:y|ies)|assets?)|refund\\s+(?:liabilit(?:y|ies)|payables?|obligations?)|${REVENUE_PROVISION_STOP_PART}|${COORDINATED_CONTRA_ALLOWANCE_LOOKBEHIND}allowances?\\s+for\\b|reserves?\\s+(?:for|against|on)\\b|provisi\\s+(?:untuk|atas|retur|pengembalian|garansi|jangka\\s+(?:pendek|panjang)|liabilitas|kewajiban)\\b|(?:cadangan|penyisihan)\\s+(?:untuk|atas|retur|pengembalian|kerugian|piutang|garansi)\\b|(?:deferred|unearned|unbilled|accrued|accruals?|unpaid|payables?|receivables?|prepayments?|liabilit(?:y|ies)|liabilitas|kewajiban|utang|hutang|piutang|obligations?)${REVENUE_ACCOUNT_MODIFIER_END_PART}|(?:prepaid|advances?)${REVENUE_PREPAID_MODIFIER_END_PART}|reserves?(?!\\s+(?:bank|management|servicing|services?|operations?|advisory|consulting)\\b)${REVENUE_PREPAID_MODIFIER_END_PART})`;
const REVENUE_ACTIVITY_OBJECT_PHRASE_PART = `(?:advances?\\s+to\\s+(?:(?:the|our|its|their)\\s+)?${CLAUSE_WORD_PART}|(?:${ACTIVITY_GERUND_HEAD_PART}|(?!${REVENUE_SOURCE_STOP_PART}|(?:balances?|portions?|amounts?|values?|totals?|saldo|jumlah)\\b)${CLAUSE_WORD_PART}\\s+of)\\s+(?:atas\\s+)?${ACTIVITY_OBJECT_MODIFIER_PART}${ACTIVITY_OBJECT_NOUN_PART}${ACTIVITY_OBJECT_COORDINATED_PART})`;
const REVENUE_SOURCE_TOKEN_PART = `(?:${REVENUE_ACTIVITY_OBJECT_PHRASE_PART}\\b|(?!${REVENUE_SOURCE_STOP_PART})${CLAUSE_WORD_PART})`;
const OPERATING_ACTIVITY_OBJECT_PHRASE_PART = `(?:(?:${COST_OF_OPERATING_ACTIVITY_HEAD_PART}|${COST_OF_OPERATING_ACTIVITY_OF_HEAD_PART}\\s+of)\\s+(?:atas\\s+)?${ACTIVITY_OBJECT_MODIFIER_PART}${ACTIVITY_OBJECT_NOUN_PART}${ACTIVITY_OBJECT_COORDINATED_PART})`;
const DEDUCTION_OPERATING_ACTIVITY_HEAD_PART = `(?:${COST_OF_OPERATING_ACTIVITY_HEAD_PART}|acquiring|holding)`;
const DEDUCTION_OPERATING_ACTIVITY_NOUN_PART = `(?:${COST_OF_OPERATING_ACTIVITY_OF_HEAD_PART}|acquisition|acquiring|holding|services|advisory|consulting|outsourcing|automation)`;
const DEDUCTION_ACTIVITY_OBJECT_PHRASE_PART = `(?:(?:${DEDUCTION_OPERATING_ACTIVITY_HEAD_PART}|${DEDUCTION_OPERATING_ACTIVITY_NOUN_PART}\\s+of)\\s+(?:atas\\s+)?${ACTIVITY_OBJECT_MODIFIER_PART}${ACTIVITY_OBJECT_NOUN_PART}${ACTIVITY_OBJECT_COORDINATED_PART}|${ACTIVITY_OBJECT_MODIFIER_PART}${ACTIVITY_OBJECT_NOUN_PART}\\s+${DEDUCTION_OPERATING_ACTIVITY_NOUN_PART})`;
const REVENUE_HEAD_RE = /\b(?:revenues?|sales|pendapatan|penjualan)\b/i;
const NET_OR_GROSS_REVENUE_HEAD_RE =
  /^(?:(?:total|jumlah)\s+)?(?:net|gross)\s+(?:revenues?|sales|pendapatan|penjualan)\b/i;
const NET_REVENUE_DEDUCTION_NOUN_PART =
  "(?:discounts?|returns?|refunds?|rebates?|allowances?|chargebacks?|deductions?|credits?|fees?|commissions?|charges?|potongan|retur|diskon|pengembalian|biaya|komisi)";
const NET_REVENUE_DEDUCTION_NOUN_RE = new RegExp(`\\b${NET_REVENUE_DEDUCTION_NOUN_PART}\\b`, "i");
const DEDUCTION_HEAD_AND_PREP_RE = new RegExp(
  `^(.*?\\b${NET_REVENUE_DEDUCTION_NOUN_PART}\\b.*?)\\s+(?:on|for|of|from|atas)\\s+(.+)$`,
  "i",
);
const TRAILING_DEDUCTION_WITH_MODIFIER_RE = new RegExp(
  `\\S+\\s+(?:\\S+\\s+)*${NET_REVENUE_DEDUCTION_NOUN_PART}\\b`,
  "i",
);
const DEDUCTION_ACTIVITY_OBJECT_PHRASE_RE = new RegExp(`\\b${DEDUCTION_ACTIVITY_OBJECT_PHRASE_PART}\\b`, "gi");
const ADVANCE_PAYMENT_IN_ADVANCE_PART =
  "(?:received|paid|billed|invoiced|collected|settled|charged|remitted|funded|due|payable)\\s+(?:(?!(?:placed|booked|reserved|ordered|scheduled|purchased)\\b)[a-z0-9'’-]+\\s+){0,4}in\\s+advance";
const OBJECT_ACCOUNT_BS_STATUS_RE = new RegExp(
  `\\b(?:deferred|unearned|unbilled|accrued|accruals?|unpaid|payables?|receivables?|utang|hutang|piutang|liabilit(?:y|ies)(?!\\s+(?:insurance|coverage|polic(?:y|ies)|claims?)\\b)|liabilitas|kewajiban|obligations?|${ADVANCE_PAYMENT_IN_ADVANCE_PART}|diterima[\\s-]+di[\\s-]?muka|dibayar[\\s-]+di[\\s-]?muka|tangguhan|yang\\s+ditangguhkan|belum\\s+ditagih|masih\\s+harus\\s+(?:dibayar|diterima))\\b`,
  "i",
);
const PREPAID_OR_ADVANCE_PREMODIFIER_RE = /^(?:prepaid|advance(?:\s+payment)?)$/i;
const INDEPENDENT_BS_QUALIFIER_IN_DEDUCTION_RE = new RegExp(
  `\\b(?:deferred|unearned|unbilled|accrued|accruals?|unpaid|payables?|receivables?|liabilit(?:y|ies)|liabilitas|kewajiban|utang|hutang|piutang|obligations?|prepayments?|prepaid(?!\\s+(?:cards?|vouchers?|coupons?|tokens?|tickets?|passes?|pins?|sims?|phones?|mobiles?|wireless|plans?|packages?|bundles?|minutes?|airtime|meters?|tolls?|gift|reloadable|debit)\\b(?!\\s+(?:balances?|liabilit(?:y|ies)|assets?|accounts?|payables?|receivables?|obligations?)\\b))|advances(?=$|\\s+(?:from|by|to|of|on|for|balances?|accounts?|liabilit(?:y|ies)|assets?|received|paid)\\b)|advance(?!\\s+(?:(?:payments?|receipts?|billings?|deposits?|bookings?|orders?|purchases?|tickets?|reservations?|sales|registrations?|renewals?|notice)\\s+)?(?:discounts?|rebates?|allowances?|commissions?|charges?)\\b)(?!\\s+(?:bookings?|orders?|purchases?|tickets?|reservations?|sales|registrations?|shipments?|deliver(?:y|ies)|renewals?|notice)\\b(?!\\s+(?:balances?|liabilit(?:y|ies)|assets?|accounts?|deposits?|payments?|receipts?|billings?|payables?|receivables?|obligations?)\\b))|deposits|deposit(?!\\s+(?:accounts?|banking|services?|products?|cards?|withdrawals?|transfers?|transactions?|processing|activity|operations?|handling|slips?|checks?|cheques?|boxes?|safe)\\b)|assets?(?!\\s+(?:under\\s+management|management|servicing|administration|custody|advisory)\\b)|aset(?!\\s+kelolaan\\b)|provisions?(?!\\s+of\\b)|reserves?(?!\\s+(?:bank|management|servicing|services?|operations?|advisory|consulting)\\b)|provisi\\s+(?:untuk|atas|retur|pengembalian|garansi|jangka\\s+(?:pendek|panjang)|liabilitas|kewajiban)|(?:cadangan|penyisihan)\\s+(?:untuk|atas|retur|pengembalian|kerugian|piutang|garansi)|${ADVANCE_PAYMENT_IN_ADVANCE_PART}|(?<!\\b(?:placed|booked|reserved|ordered|scheduled|purchased|made|given|cancelled|canceled|requested|confirmed|submitted)\\s+(?:[a-z0-9'’-]+\\s+){0,3})in\\s+advance|dibayar[\\s-]+di[\\s-]?muka|diterima[\\s-]+di[\\s-]?muka|tangguhan|yang\\s+ditangguhkan|belum\\s+ditagih|masih\\s+harus\\s+(?:dibayar|diterima))\\b`,
  "i",
);
const NET_REVENUE_DEDUCTION_CLAUSE_RE =
  /\b(?:after|adjusted\s+for|setelah)\s+((?:[^();:–—\n-]|(?<=\S)-(?=\S))+)/gi;
const NET_REVENUE_DEDUCTION_ITEM_SPLIT_RE = /\s*,\s*(?:(?:and|&|dan)\s+)?|\s+(?:and|&|dan)\s+/i;
const REVENUE_SOURCE_STRIP_RE = new RegExp(
  `\\b(?:from|dari)\\s+${REVENUE_SOURCE_TOKEN_PART}(?:\\s+${REVENUE_SOURCE_TOKEN_PART})*`,
  "gi",
);

const COST_OF_ASSET_END_PART =
  "(?=$|\\s*[,;:–—()]|\\s+(?:to|from|for|of|by|on|under|in|at|with|held|classified|acquired|constructed|developed|leased|owned|pledged|carried|dalam|yang|atas|dari|balances?|portions?|amounts?|liabilit(?:y|ies)|assets?|payables?|receivables?|provisions?|reserves?|obligations?)\\b)";
const COST_OF_ACCOUNT_MODIFIER_STOP_PART = `(?:${REVENUE_SOURCE_STOP_PART}|provisions?(?!\\s+of\\b)${REVENUE_PREPAID_MODIFIER_END_PART}|(?:assets?|aset)${COST_OF_ASSET_END_PART})`;
const COST_OF_OBJECT_TOKEN_PART = `(?:${OPERATING_ACTIVITY_OBJECT_PHRASE_PART}\\b|(?!${COST_OF_ACCOUNT_MODIFIER_STOP_PART})${CLAUSE_WORD_PART})`;
const COST_OF_OBJECT_STRIP_RE = new RegExp(
  `^((?:total\\s+)?cost\\s+of\\s+)${COST_OF_OBJECT_TOKEN_PART}(?:\\s+${COST_OF_OBJECT_TOKEN_PART})*`,
  "i",
);

/**
 * Separate a revenue activity/fee-source suffix (`from Asset Management Fees`, `from Prepaid Card
 * Services`, `from Servicing Receivables`, `dari Jasa Pengelolaan Aset`) from a revenue heading so
 * activity nouns (`Asset`, `Prepaid`, `Receivables`, `Liability`) do not trigger balance-sheet
 * vetoes while preserving account-level modifiers on the revenue account itself (`Deferred
 * Revenue`, `Revenue Receivables`, `Revenue from Asset Management Fees (Deferred)`, `Pendapatan
 * dari Jasa Diterima di Muka`, `Revenue from Services Payable`).
 */
export function stripRevenueSourceSuffix(segment: string): string {
  const headMatch = REVENUE_HEAD_RE.exec(segment);
  if (!headMatch) {
    return segment;
  }
  const headEnd = headMatch.index + headMatch[0].length;
  const withoutSource = segment.replace(REVENUE_SOURCE_STRIP_RE, (full, offset: number) =>
    offset >= headEnd ? " " : full,
  );
  const withoutNetDeduction = NET_OR_GROSS_REVENUE_HEAD_RE.test(withoutSource)
    ? withoutSource.replace(PAREN_GROUP_RE, (_full, inner: string) => {
        const cleanedInner = inner
          .replace(NET_REVENUE_DEDUCTION_CLAUSE_RE, (_clause, body: string) => {
            const items = body
              .split(NET_REVENUE_DEDUCTION_ITEM_SPLIT_RE)
              .map((item) => item.trim())
              .filter((item) => item !== "");
            const analyzed = items.map((item) => {
              const isDeduction = NET_REVENUE_DEDUCTION_NOUN_RE.test(item);
              const prepMatch = isDeduction ? DEDUCTION_HEAD_AND_PREP_RE.exec(item) : null;
              const hasIndependentBs = prepMatch
                ? INDEPENDENT_BS_QUALIFIER_IN_DEDUCTION_RE.test(prepMatch[1] ?? "") ||
                  OBJECT_ACCOUNT_BS_STATUS_RE.test(
                    (prepMatch[2] ?? "").replace(DEDUCTION_ACTIVITY_OBJECT_PHRASE_RE, " "),
                  )
                : INDEPENDENT_BS_QUALIFIER_IN_DEDUCTION_RE.test(item);
              return {
                item,
                isDeduction,
                hasTrailingPrep: prepMatch !== null,
                hasIndependentBs,
                isCleanDeduction: isDeduction && !hasIndependentBs,
                isPremodifierCandidate:
                  !isDeduction && (!hasIndependentBs || PREPAID_OR_ADVANCE_PREMODIFIER_RE.test(item)),
              };
            });
            const isCoordinatedDeductionPremodifier = (index: number): boolean => {
              for (let j = index + 1; j < analyzed.length; j += 1) {
                const next = analyzed[j];
                if (!next) {
                  break;
                }
                if (next.isCleanDeduction && TRAILING_DEDUCTION_WITH_MODIFIER_RE.test(next.item)) {
                  return true;
                }
                if (!next.isPremodifierCandidate) {
                  return false;
                }
              }
              return false;
            };
            const kept: string[] = [];
            let inDeductionPrepositionObject = false;
            for (let i = 0; i < analyzed.length; i += 1) {
              const entry = analyzed[i];
              if (!entry) {
                continue;
              }
              if (entry.isCleanDeduction) {
                inDeductionPrepositionObject = entry.hasTrailingPrep;
              } else if (entry.isPremodifierCandidate && isCoordinatedDeductionPremodifier(i)) {
                inDeductionPrepositionObject = false;
              } else if (entry.hasIndependentBs) {
                kept.push(entry.item);
                inDeductionPrepositionObject = false;
              } else if (!inDeductionPrepositionObject) {
                kept.push(entry.item);
              }
            }
            return kept.length > 0 ? kept.join(", ") : " ";
          })
          .replace(/^[\s,;]+|[\s,;]+$/g, "")
          .trim();
        return cleanedInner === "" ? " " : `(${cleanedInner})`;
      })
    : withoutSource;
  return withoutNetDeduction
    .replace(EMPTY_PARENS_RE, " ")
    .replace(/,\s*(?=[);–—]|$)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strip the operating activity object of a `Cost of ...` heading (`Cost of Deposit Services`,
 * `Cost of Receivables Servicing`, `Cost of Servicing Receivables`, `Cost of Prepaid Cards`) when
 * checking for balance-sheet modifiers, while preserving trailing or punctuated account qualifiers
 * (`Cost of Services Payable`, `Cost of Services (Accrued)`, `Cost of Fixed Assets`).
 */
export function stripCostOfActivityObject(segment: string): string {
  return segment.replace(COST_OF_OBJECT_STRIP_RE, "$1");
}
