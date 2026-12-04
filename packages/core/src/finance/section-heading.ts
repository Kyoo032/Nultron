/**
 * Shared heading normalization helpers for balance-sheet import (`block-rows.ts`) and ratio
 * classification (`classify-rules.ts` / `classify.ts`) so both agree on collateral and deduction
 * clause boundaries.
 */

const COLLATERAL_INTRO_PART =
  "(?:(?:secured|collaterali[sz]ed|backed|pledged|guaranteed)\\s+(?:by|against|with|on)\\b|(?:secured|collaterali[sz]ed|collateral)\\s*:|pledged\\s+(?:as\\s+collateral(?:\\s+for)?|to\\s+secure|for\\b)|dijamin(?:\\s+(?:dengan|oleh))?\\b|dengan\\s+jaminan\\b)";

export const INVESTMENT_CLASS_QUALIFIER_PART =
  "held\\s+(?:to\\s+maturity|for\\s+trading|as\\s+investments?)|available\\s+for\\s+sale|dimiliki\\s+hingga\\s+jatuh\\s+tempo|tersedia\\s+untuk\\s+dijual";

export const MATURITY_QUALIFIER_AFTER_LIST_PART =
  "(?:(?:(?:net\\s+of|less(?!\\s+than\\b)\\s*:?|exclud(?:ing|ed)|minus|after\\s+deducting|setelah\\s+dikurangi|dikurangi|tidak\\s+termasuk)\\s+(?:(?:the|its|their|any|all)\\s+)?)?(?:(?:non[\\s-]?current|current|long[\\s-]?term|short[\\s-]?term)\\s+(?:portion|maturit)|bagian\\s+(?:lancar|jangka)))";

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
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Match a deduction clause (`Net of Current Portion`, `Less Current Portion and Current Maturities`,
 * `Less Current Portion of Leases`, `Excluding Current Portion`) before punctuation is flattened so
 * coordinated deductions are removed together while positive qualifiers before or in a separate
 * clause (`Current Portion, Less Current Portion of Leases`, `Net of Discount – Current Portion`,
 * `Net of Discount, Current Portion`) remain intact.
 */
const DEDUCTION_CLAUSE_RE =
  /\b(?:net\s+of|less(?!\s+than\b)\s*:?|exclud(?:ing|ed)|minus|after\s+deducting|setelah\s+dikurangi|dikurangi|tidak\s+termasuk)\b(?:[^();–—\n-]|(?<=\S)-(?=\S))*/gi;
const TRAILING_POSITIVE_MATURITY_RE =
  /,\s*(?:(?:non[\s-]?current|current|long[\s-]?term|short[\s-]?term)\s+(?:portion|maturit(?:y|ies))|bagian\s+(?:lancar|jangka\s+(?:pendek|panjang)))(?:\b[^,]*)?$/i;
const HAS_MATURITY_WORD_RE = /\b(?:portion|maturit(?:y|ies)|bagian\s+(?:lancar|jangka))\b/i;

export function stripDeductionClauses(segment: string): string {
  return segment
    .replace(DEDUCTION_CLAUSE_RE, (match) => {
      const trailing = TRAILING_POSITIVE_MATURITY_RE.exec(match);
      if (trailing && !HAS_MATURITY_WORD_RE.test(match.slice(0, trailing.index))) {
        return trailing[0];
      }
      return " ";
    })
    .replace(EMPTY_PARENS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}
