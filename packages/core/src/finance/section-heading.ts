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

export const LENDER_LOAN_VETO_PART = `\\bloans?\\s+(?:(?:(?:extended|granted|advanced|made)\\s+)?(?:\\(\\s*)?(?:to|receivable)\\b|(?:extended|granted|advanced|made)\\s+by\\s+${SELF_ENTITY_PART}\\b|(?:granted|advanced|made)\\b(?!\\s+(?:by|under|pursuant)\\b))|\\bpinjaman(?:\\s+(?:bank|jangka\\s+(?:pendek|panjang)|usaha|komersial|sindikasi))?\\s+(?:(?:yang\\s+diberikan\\s+)?(?:\\(\\s*)?kepada\\b|yang\\s+diberikan\\s+oleh\\s+${SELF_ENTITY_PART}\\b|yang\\s+diberikan\\b(?!\\s+oleh\\b))|\\badvances?\\s+to\\b|\\bdue\\s+from\\b`;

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
 * `Less Current Portion of Leases`, `Excluding Current Portion`) before punctuation is flattened so
 * coordinated deductions are removed together while standalone investment qualifiers (`Held to
 * Maturity`) and positive maturity qualifiers before or after an unrelated deduction (`Current
 * Portion, Less Current Portion of Leases`, `Net of Discount, Current Portion`) remain intact.
 */
const DEDUCTION_CLAUSE_RE = new RegExp(
  `\\b${DEDUCTION_INTRO_PART}(?:[^();–—\\n-]|(?<=\\S)-(?=\\S))*`,
  "gi",
);
const STANDALONE_INVESTMENT_CLAUSE_RE = new RegExp(`^\\s*(?:${INVESTMENT_CLASS_QUALIFIER_PART})\\b`, "i");
const STANDALONE_MATURITY_CLAUSE_RE =
  /^\s*(?:(?:non[\s-]?current|current|long[\s-]?term|short[\s-]?term)\s+(?:portion|maturit(?:y|ies))|bagian\s+(?:lancar|jangka\s+(?:pendek|panjang)))\b/i;
const COLON_DEDUCTION_RE =
  /^\s*(?:net[\s-]+of|less|exclud(?:ing|ed)|minus|after[\s-]+deducting|setelah[\s-]+dikurangi|dikurangi|tidak[\s-]+termasuk)\s*:/i;
const HAS_MATURITY_WORD_RE = /\b(?:portion|maturit(?:y|ies)|bagian\s+(?:lancar|jangka))\b/i;

export function stripDeductionClauses(segment: string): string {
  return segment
    .replace(DEDUCTION_CLAUSE_RE, (match) => {
      const parts = match.split(",");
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
        if (STANDALONE_INVESTMENT_CLAUSE_RE.test(part)) {
          inDeduction = false;
          kept.push(part);
          continue;
        }
        const nextPart = parts.slice(i + 1).find((entry) => entry.trim() !== "") ?? "";
        const isPositiveMaturity =
          !isColonList &&
          STANDALONE_MATURITY_CLAUSE_RE.test(part) &&
          !deductionMentionsMaturity &&
          (nextPart === "" || STANDALONE_INVESTMENT_CLAUSE_RE.test(nextPart));
        if (isPositiveMaturity) {
          inDeduction = false;
          kept.push(part);
          continue;
        }
        if (HAS_MATURITY_WORD_RE.test(part)) {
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
