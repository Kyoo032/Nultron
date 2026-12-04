/**
 * What counts as a currency code in front of a figure.
 *
 * A three-letter prefix is *not* enough: "Des 2024", "Mei 2024", "Agu 2024" and "Okt 2024" are month
 * headers, and reading them as a currency turned a whole year of columns into the number 2024. A code
 * has to be on the real ISO-4217 list, and a month name in either language is never one.
 */

/** Active ISO-4217 alphabetic codes, including the X* funds and metals we might still see. */
const ISO_4217 = new Set(
  (
    "AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BOV BRL BSD BTN BWP " +
    "BYN BZD CAD CDF CHE CHF CHW CLF CLP CNY COP COU CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR " +
    "FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES " +
    "KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR " +
    "MWK MXN MXV MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF " +
    "SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS " +
    "UAH UGX USD USN UYI UYU UYW UZS VED VES VND VUV WST XAF XAG XAU XCD XCG XDR XOF XPF XPT XSU XUA " +
    "YER ZAR ZMW ZWG"
  ).split(" "),
);

/** Month names in both languages, long and short, so none of them is ever read as a code. */
const MONTH_NAMES = new Set(
  (
    "jan januari january feb februari february mar maret march apr april mei may jun juni june " +
    "jul juli july agu ags agt agustus aug august sep sept september okt oktober oct october " +
    "nov november des desember dec december"
  ).split(" "),
);

/** True for a month name in Indonesian or English, long or short. */
export function isMonthWord(text: string): boolean {
  return MONTH_NAMES.has(text.trim().toLowerCase().replace(/\.$/, ""));
}

/** True only for a code on the ISO-4217 list that is not also a month name. */
export function isCurrencyCode(text: string): boolean {
  const code = text.trim().toUpperCase();
  return code.length === 3 && ISO_4217.has(code) && !isMonthWord(code);
}

/** Dollar-sign currencies other than USD so `Amount ($)` never mislabels them as USD. */
export const NON_USD_DOLLAR_CODES: ReadonlySet<string> = new Set([
  "SGD",
  "AUD",
  "CAD",
  "HKD",
  "NZD",
  "MXN",
  "TWD",
  "BND",
]);

const DOLLAR_SYMBOL_CODES: ReadonlySet<string> = new Set(["USD", ...NON_USD_DOLLAR_CODES]);
const NOTE_PREFIX_RE = /^(?:(?:note|notes|catatan|keterangan(?:\s+tambahan)?)\b(?:\s*\d+)?(?:\s*[:.-]\s*|\s+))+/i;
const DENOMINATION_CODE_PART = "(?:IDR|Rp\\.?|USD|EUR|€|GBP|£|SGD|AUD|CAD|HKD|NZD|MXN|TWD|BND)";
const DENOMINATION_PARENS_PART = `(?:${DENOMINATION_CODE_PART}|\\$)`;
const SCALE_UNIT_PART = "(?:in\\s+)?(?:thousands?|millions?|billions?|ribu|juta|miliar|milyar)";

const DENOMINATION_VALUE_SUFFIX = `(${DENOMINATION_CODE_PART})(?:\\s*\\(\\s*(?:(${DENOMINATION_PARENS_PART})|${SCALE_UNIT_PART})\\s*\\))?(?:\\s+${SCALE_UNIT_PART})?(?=\\s*(?:\\.|,|;|$|\\b(?:unless|except|kecuali)\\b))`;

/**
 * Anchored whole-statement reporting/presentation currency denomination matcher shared by the
 * workbook importer (`layout.ts`, `text.ts`), ratio parser (`read-figures.ts`), and cash-flow
 * parser (`parse-cashflow.ts`).
 *
 * Only matches standalone reporting/presentation declarations (`Reporting currency: EUR`,
 * `Presentation currency: USD`, `All amounts are in SGD`, `Currency: SGD`). Functional/base
 * currency declarations (`Functional currency: EUR`) are parsed separately by
 * {@link parseFunctionalCurrencyStatement} so an entity's functional currency never overrides an
 * explicit reporting or presentation currency regardless of line order.
 */
const WHOLE_STATEMENT_DENOMINATION_RE = new RegExp(
  `^(?:(?:all\\s+)?(?:amounts?|figures?|values?|numbers?|balances?|totals?|entries)\\s+(?:are\\s+)?(?:expressed\\s+|denominated\\s+|reported\\s+|stated\\s+|shown\\s+)?in\\s+|(?:semua\\s+)?(?:angka|nilai|jumlah)\\s+(?:dalam|berbentuk)\\s+|(?:expressed|denominated|reported|stated)\\s+in\\s+|(?:(?:(?:reporting|presentation|statement|accounting|primary|default)\\s+)?(?:currency|unit|denomination)|mata\\s+uang(?:\\s+(?:pelaporan|penyajian|utama))?|satuan(?:\\s+(?:pelaporan|mata\\s+uang))?)\\s*(?::|is|adalah|=)\\s*)${DENOMINATION_VALUE_SUFFIX}`,
  "i",
);

/** Standalone functional/local/home/base currency declaration (lower precedence than reporting/presentation). */
const FUNCTIONAL_CURRENCY_DENOMINATION_RE = new RegExp(
  `^(?:(?:functional|local|home|base)\\s+(?:currency|unit|denomination)|mata\\s+uang\\s+(?:fungsional|dasar))\\s*(?::|is|adalah|=)\\s*${DENOMINATION_VALUE_SUFFIX}`,
  "i",
);

/**
 * Positive allowlist for trailing comma/semicolon clauses after a denomination declaration:
 * only rounding, scale, or explicit exception clauses preserve whole-statement scope; arbitrary
 * scope qualifiers (`prior year only`) or currency lists (`JPY and USD`) stay rejected.
 */
const VALID_TRAILING_CLAUSE_RE =
  /^\s*(?:$|\.|(?:[,;]\s*)?(?:unless|except|kecuali)\b|[,;]\s*(?:(?:rounded|rounding|dibulatkan|pembulatan)\b|(?:to\s+(?:the\s+)?)?nearest\b|(?:(?:in|dalam)\s+)?(?:thousands?|millions?|billions?|ribu(?:an)?|juta(?:an)?|miliar(?:an)?|milyar(?:an)?|000s?)\b))/i;

function normalizeDenominationToken(raw: string): string {
  const token = raw.trim().toUpperCase().replace(/\.$/, "");
  if (token === "RP") {
    return "IDR";
  }
  if (token === "€") {
    return "EUR";
  }
  if (token === "£") {
    return "GBP";
  }
  return token;
}

function matchDenomination(raw: string, pattern: RegExp): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return null;
  }
  const body = trimmed.replace(NOTE_PREFIX_RE, "").trim();
  const match = pattern.exec(body);
  if (!match?.[1]) {
    return null;
  }
  const trailing = body.slice(match.index + match[0].length);
  if (!VALID_TRAILING_CLAUSE_RE.test(trailing)) {
    return null;
  }
  const primary = normalizeDenominationToken(match[1]);
  const rawSecondary = match[2];
  if (!rawSecondary) {
    return primary;
  }
  if (rawSecondary === "$") {
    return DOLLAR_SYMBOL_CODES.has(primary) ? primary : null;
  }
  const secondary = normalizeDenominationToken(rawSecondary);
  return secondary === primary ? primary : null;
}

/**
 * True when a single-cell row is a standalone currency note (either whole-statement such as
 * `All amounts are in SGD.`, functional such as `Functional currency: EUR`, or scoped such as
 * `AMOUNTS IN SGD, PRIOR YEAR ONLY.`), while refusing section headings that merely embed
 * denomination text (`CASH OUT - AMOUNTS IN USD`). Used by `isNoteRow` so scoped uppercase notes
 * stay notes instead of replacing an active section heading.
 */
export function isCurrencyNoteStatement(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return false;
  }
  const body = trimmed.replace(NOTE_PREFIX_RE, "").trim();
  return WHOLE_STATEMENT_DENOMINATION_RE.test(body) || FUNCTIONAL_CURRENCY_DENOMINATION_RE.test(body);
}

/**
 * Returns the explicit ISO currency code declared by a standalone reporting/presentation
 * denomination statement (optionally prefixed with `Note:` / `Catatan:`), or `null` for
 * functional-only declarations, section headings, scoped prior-year notes, multi-currency lists,
 * or incidental currency mentions.
 */
export function parseDenominationStatement(raw: string): string | null {
  return matchDenomination(raw, WHOLE_STATEMENT_DENOMINATION_RE);
}

/**
 * Returns the ISO currency code declared by a standalone functional/base currency statement
 * (`Functional currency: EUR`, `Mata uang fungsional: IDR`), kept separate from
 * {@link parseDenominationStatement} so explicit reporting/presentation declarations always win.
 */
export function parseFunctionalCurrencyStatement(raw: string): string | null {
  return matchDenomination(raw, FUNCTIONAL_CURRENCY_DENOMINATION_RE);
}

/**
 * Picks the declared currency across a set of lines, always preferring explicit reporting or
 * presentation declarations ({@link parseDenominationStatement}) over functional currency
 * declarations ({@link parseFunctionalCurrencyStatement}) regardless of line order.
 */
export function selectDeclaredCurrency(
  lines: readonly string[],
  allowedCodes?: ReadonlySet<string>,
): string | null {
  for (const line of lines) {
    const code = parseDenominationStatement(line);
    if (code !== null && (!allowedCodes || allowedCodes.has(code))) {
      return code;
    }
  }
  for (const line of lines) {
    const code = parseFunctionalCurrencyStatement(line);
    if (code !== null && (!allowedCodes || allowedCodes.has(code))) {
      return code;
    }
  }
  return null;
}

const PRIOR_PERIOD_MENTION_RE =
  /\b(?:prior[\s-]?year|previous[\s-]?year|last[\s-]?year|comparative(?:\s+figures?|\s+period|\s+year)?|tahun\s+(?:lalu|sebelumnya))\b/i;
const CURRENT_CURRENCY_CONTINUITY_RE =
  /\b(?:unchanged\s+from|remains?|still\s+(?:in|reported\s+in|expressed\s+in)|continues?\s+to\s+be|sama\s+dengan|tetap\s+(?:dalam|menggunakan)|tidak\s+berubah)\b/i;

/**
 * True when a note discusses currency only for a narrower scope (such as a scoped currency note
 * rejected by `parseDenominationStatement`, or a historical/comparative note mentioning a prior
 * period without an affirmative current-currency continuity cue such as `remains` / `unchanged
 * from last year`) and must therefore be excluded from generic whole-statement currency fallback.
 */
export function isScopedCurrencyNote(raw: string): boolean {
  if (isCurrencyNoteStatement(raw) && parseDenominationStatement(raw) === null) {
    return true;
  }
  const body = raw.trim().replace(NOTE_PREFIX_RE, "").trim();
  return PRIOR_PERIOD_MENTION_RE.test(body) && !CURRENT_CURRENCY_CONTINUITY_RE.test(body);
}
