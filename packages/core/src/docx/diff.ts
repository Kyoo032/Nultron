/**
 * diffDocuments: aligns the paragraphs of two document versions, computes word-level edits for changed pairs,
 * flags changes that carry no tracked-change revisions, and reports definition changes and renumbering.
 */
import { detectNumber, headingText } from "./paragraph-analysis";
import { splitClauses } from "./sections";
import { CONTAINMENT_THRESHOLD, wordDiff, words } from "./similarity";
import type { DocxDiff, DocxDocument, DocxParagraph, ParagraphChange } from "./types";

/** Minimum Dice coefficient (word bigrams) for two paragraphs to count as the same paragraph. */
const SIMILARITY_THRESHOLD = 0.6;
/** Paragraph distance searched on either side of the expected position during similarity alignment. */
const ALIGN_WINDOW = 8;
const WHITESPACE_RUN_RE = /\s+/g;

type Match = { prior: number; next: number };
/** nextToPrior[j] is the prior index aligned with next paragraph j, or null when j was added. */
type Alignment = readonly (number | null)[];

function uniqueNumbers(paragraphs: readonly DocxParagraph[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const paragraph of paragraphs) {
    if (paragraph.number !== "") {
      counts.set(paragraph.number, (counts.get(paragraph.number) ?? 0) + 1);
    }
  }
  return new Map(
    paragraphs.filter((paragraph) => counts.get(paragraph.number) === 1).map((paragraph) => [paragraph.number, paragraph.index]),
  );
}

function hasRevision(paragraph: DocxParagraph): boolean {
  return paragraph.runs.some((run) => run.revision !== undefined);
}

const NUMBER_SEPARATOR_RE = /^[\s:.\u2014\u2013-]+/;

function alignmentWords(text: string): string[] {
  return words(text.toLowerCase());
}

/** Paragraph text with its leading clause number removed, so renumbering alone does not hide a match. */
function withoutNumber(text: string): string {
  const number = detectNumber(text);
  return (number === null ? text : text.slice(number.length)).replace(NUMBER_SEPARATOR_RE, "").trim();
}

/**
 * Text views a next paragraph can be matched against. A tracked deletion whose accepted text is empty must not
 * match an empty prior paragraph vacuously, and a tracked insertion has no original text to match at all.
 */
function comparisonTexts(next: DocxParagraph): readonly string[] {
  if (!hasRevision(next)) {
    return [next.text];
  }
  const acceptedBlank = next.text.trim() === "";
  const originalBlank = next.originalText.trim() === "";
  const candidates = acceptedBlank === originalBlank ? [next.text, next.originalText] : acceptedBlank ? [next.originalText] : [next.text];
  return [...new Set(candidates)];
}

const WORD_JOIN = " ";
const BIGRAM_JOIN = "\u0000";
/** Mirrors the unexported containment floor in similarity.ts so threshold decisions match alignmentScore. */
const MIN_BIGRAMS_FOR_CONTAINMENT = 3;
/** Bigrams rarer than this identify a paragraph; more common ones are ambiguous legal boilerplate. */
const MAX_INDEX_POSTINGS = 50;
/** Conservative floating-point slack for integer overlap upper bounds; it can skip an early exit, never force one. */
const OVERLAP_FLOAT_TOLERANCE = 1e-12;

type TokenProfile = {
  tokens: readonly string[];
  textKey: string;
  bigramCount: number;
  bigrams: ReadonlyMap<string, number>;
};

const EMPTY_TOKEN_PROFILE: TokenProfile = { tokens: [], textKey: "", bigramCount: 0, bigrams: new Map() };

function tokenProfile(text: string): TokenProfile {
  const tokens = alignmentWords(text);
  if (tokens.length === 0) {
    return EMPTY_TOKEN_PROFILE;
  }
  const bigrams = new Map<string, number>();
  for (const [index, token] of tokens.entries()) {
    const following = tokens[index + 1];
    if (following !== undefined) {
      const gram = `${token}${BIGRAM_JOIN}${following}`;
      bigrams.set(gram, (bigrams.get(gram) ?? 0) + 1);
    }
  }
  return {
    tokens,
    textKey: tokens.join(WORD_JOIN),
    bigramCount: Math.max(0, tokens.length - 1),
    bigrams,
  };
}

/** Multiset overlap, or -1 once the remaining bigrams cannot possibly reach requiredCommon. */
function bigramOverlap(a: TokenProfile, b: TokenProfile, requiredCommon: number): number {
  const shorter = a.bigramCount <= b.bigramCount ? a : b;
  const longer = shorter === a ? b : a;
  let common = 0;
  let processed = 0;
  for (const [gram, count] of shorter.bigrams) {
    common += Math.min(count, longer.bigrams.get(gram) ?? 0);
    processed += count;
    if (common + shorter.bigramCount - processed + OVERLAP_FLOAT_TOLERANCE < requiredCommon) {
      return -1;
    }
  }
  return common;
}

/**
 * Lengths can rule out a Dice match only while containment cannot apply. Once the shorter side has enough
 * bigrams for containment, a short paragraph can legitimately be contained in a much longer merged clause.
 */
function canReachThreshold(a: TokenProfile, b: TokenProfile): boolean {
  if (a.tokens.length < 2 || b.tokens.length < 2) {
    return true;
  }
  const shorter = Math.min(a.bigramCount, b.bigramCount);
  if (shorter >= MIN_BIGRAMS_FOR_CONTAINMENT) {
    return true;
  }
  return (2 * shorter) / (a.bigramCount + b.bigramCount) >= SIMILARITY_THRESHOLD;
}

/**
 * alignmentScore(a, b) for every pair that can reach SIMILARITY_THRESHOLD, using bigram multisets tokenized once
 * rather than on every comparison. Pairs mathematically unable to reach the threshold return zero early.
 */
function tokenScore(a: TokenProfile, b: TokenProfile): number {
  if (a.tokens.length < 2 || b.tokens.length < 2) {
    return a.textKey === b.textKey ? 1 : 0;
  }
  if (!canReachThreshold(a, b)) {
    return 0;
  }
  const left = a.bigramCount;
  const right = b.bigramCount;
  const shorter = Math.min(left, right);
  const containmentRequired = shorter >= MIN_BIGRAMS_FOR_CONTAINMENT ? CONTAINMENT_THRESHOLD * shorter : Number.POSITIVE_INFINITY;
  const requiredCommon = Math.min((SIMILARITY_THRESHOLD * (left + right)) / 2, containmentRequired);
  const common = bigramOverlap(a, b, requiredCommon);
  if (common < 0) {
    return 0;
  }
  const dice = (2 * common) / (left + right);
  const containment = shorter >= MIN_BIGRAMS_FOR_CONTAINMENT ? common / shorter : 0;
  return Math.max(dice, containment >= CONTAINMENT_THRESHOLD ? containment : 0);
}

type TextProfile = {
  full: TokenProfile;
  numberless: TokenProfile;
  heading: TokenProfile;
  numberlessMatchesFull: boolean;
  indexKeys: readonly string[];
};

function addTokenIndexKeys(target: Set<string>, profile: TokenProfile, representEmpty: boolean) {
  if (profile.tokens.length === 0) {
    // A paragraph consisting only of a clause number has an empty numberless view; keep that view representable.
    if (representEmpty) {
      target.add("numberless|empty");
    }
    return;
  }
  if (profile.tokens.length === 1) {
    target.add(`u|${profile.textKey}`);
    return;
  }
  for (const gram of profile.bigrams.keys()) {
    target.add(`b|${gram}`);
  }
}

function createTextProfile(text: string, includeHeadingIndex = true): TextProfile {
  const full = tokenProfile(text);
  const numberlessText = withoutNumber(text);
  const numberless = numberlessText === text ? full : tokenProfile(numberlessText);
  const heading = tokenProfile(headingText(text));
  const keys = new Set<string>();
  addTokenIndexKeys(keys, full, false);
  addTokenIndexKeys(keys, numberless, true);
  if (includeHeadingIndex) {
    addTokenIndexKeys(keys, heading, false);
  }
  return { full, numberless, heading, numberlessMatchesFull: full.textKey === numberless.textKey, indexKeys: [...keys] };
}

type ParagraphProfile = {
  views: readonly TextProfile[];
  substantive: boolean;
  indexKeys: readonly string[];
};

function createParagraphProfile(texts: readonly string[], includeHeadingIndex = true): ParagraphProfile {
  const views = texts.map((text) => createTextProfile(text, includeHeadingIndex));
  const keys = new Set<string>();
  for (const view of views) {
    for (const key of view.indexKeys) {
      keys.add(key);
    }
  }
  return {
    views,
    substantive: texts.some((text) => text.trim() !== ""),
    indexKeys: [...keys],
  };
}

type AlignmentProfiles = {
  prior: ReadonlyMap<DocxParagraph, ParagraphProfile>;
  next: ReadonlyMap<DocxParagraph, ParagraphProfile>;
};

/**
 * True when a paragraph may pair on a matching run-in heading alone. Tracked-revision paragraphs
 * (including fully tracked insertions) must corroborate alignment via body or original-revision
 * similarity (`full` / `numberless`), never via heading alone, so `pairChange` cannot mark an
 * unrelated replacement `marked: true` and hide the silent removal of the prior clause.
 */
function allowsHeadingOnlyMatch(next: DocxParagraph): boolean {
  return !hasRevision(next);
}

/** Tokenize every paragraph view once, before any of the alignment passes begin. */
function createAlignmentProfiles(prior: readonly DocxParagraph[], next: readonly DocxParagraph[]): AlignmentProfiles {
  return {
    prior: new Map(prior.map((paragraph) => [paragraph, createParagraphProfile([paragraph.text])])),
    next: new Map(
      next.map((paragraph) => [paragraph, createParagraphProfile(comparisonTexts(paragraph), allowsHeadingOnlyMatch(paragraph))]),
    ),
  };
}

function profileFor(profiles: ReadonlyMap<DocxParagraph, ParagraphProfile>, paragraph: DocxParagraph): ParagraphProfile {
  return profiles.get(paragraph) as ParagraphProfile;
}

/**
 * Similarity of a prior paragraph to a next paragraph. The comparison is case-insensitive, ignores the leading
 * clause number (renumbering is reported separately), considers run-in headings, and compares a redline's
 * original view too: that original view is what the prior paragraph looked like.
 *
 * Tracked-revision paragraphs (including fully tracked insertions) must corroborate alignment via body or
 * original-revision text (`full` / `numberless`), never via a run-in heading alone — otherwise a tracked
 * insertion that reuses a heading pairs with a silently deleted prior clause as `marked: true` and hides
 * the unmarked removal from `diff.unmarked`.
 */
function paragraphScore(profiles: AlignmentProfiles, prior: DocxParagraph, next: DocxParagraph): number {
  const before = profileFor(profiles.prior, prior).views[0] as TextProfile;
  const allowHeadingOnly = allowsHeadingOnlyMatch(next);
  let best = 0;
  for (const view of profileFor(profiles.next, next).views) {
    const full = tokenScore(before.full, view.full);
    best = Math.max(best, full);
    if (best === 1) {
      break;
    }
    const numberless =
      before.numberlessMatchesFull && view.numberlessMatchesFull ? full : tokenScore(before.numberless, view.numberless);
    best = Math.max(best, numberless);
    if (best === 1) {
      break;
    }
    if (allowHeadingOnly) {
      const heading = before.heading.tokens.length > 0 && view.heading.tokens.length > 0 ? tokenScore(before.heading, view.heading) : 0;
      best = Math.max(best, heading);
      if (best === 1) {
        break;
      }
    }
  }
  return best;
}

function similar(profiles: AlignmentProfiles, a: DocxParagraph, b: DocxParagraph): boolean {
  return paragraphScore(profiles, a, b) >= SIMILARITY_THRESHOLD;
}

/** Pass 1: paragraphs whose number token is unique in both documents and whose heading or text is similar. */
function matchByNumber(prior: readonly DocxParagraph[], next: readonly DocxParagraph[], profiles: AlignmentProfiles): readonly Match[] {
  const priorNumbers = uniqueNumbers(prior);
  return [...uniqueNumbers(next).entries()].flatMap(([number, j]) => {
    const i = priorNumbers.get(number);
    return i !== undefined && similar(profiles, prior[i] as DocxParagraph, next[j] as DocxParagraph) ? [{ prior: i, next: j }] : [];
  });
}

/**
 * Pass 2: exact text equality, but only for text that is unique in both documents. Repeated boilerplate and
 * whitespace-only paragraphs are left to the positional passes; matching them globally can move the window far
 * away from the surrounding content.
 */
function matchByText(prior: readonly DocxParagraph[], next: readonly DocxParagraph[], taken: Alignment, usedPrior: ReadonlySet<number>): readonly Match[] {
  const priorCounts = new Map<string, number>();
  const priorIndex = new Map<string, number>();
  for (const paragraph of prior) {
    if (!usedPrior.has(paragraph.index) && paragraph.text.trim() !== "") {
      priorCounts.set(paragraph.text, (priorCounts.get(paragraph.text) ?? 0) + 1);
      priorIndex.set(paragraph.text, paragraph.index);
    }
  }
  const nextCounts = new Map<string, number>();
  for (const paragraph of next) {
    for (const text of comparisonTexts(paragraph)) {
      if (text.trim() !== "") {
        nextCounts.set(text, (nextCounts.get(text) ?? 0) + 1);
      }
    }
  }
  return next.flatMap((paragraph) => {
    if (taken[paragraph.index] !== null) {
      return [];
    }
    const key = comparisonTexts(paragraph).find(
      (candidate) => candidate.trim() !== "" && priorCounts.get(candidate) === 1 && nextCounts.get(candidate) === 1,
    );
    const i = key === undefined ? undefined : priorIndex.get(key);
    return key === undefined || i === undefined ? [] : [{ prior: i, next: paragraph.index }];
  });
}

/** Pass 3: greedy similarity within ±ALIGN_WINDOW of the position implied by the previous match. */
function matchBySimilarity(
  prior: readonly DocxParagraph[],
  next: readonly DocxParagraph[],
  initial: Alignment,
  usedPrior: ReadonlySet<number>,
  profiles: AlignmentProfiles,
): Alignment {
  const nextToPrior = [...initial];
  const used = new Set(usedPrior);
  let previousMatchedNext = -1;
  let previousMatchedPrior = 0;
  for (const paragraph of next) {
    const j = paragraph.index;
    const alreadyMatched = nextToPrior[j];
    if (alreadyMatched !== null) {
      previousMatchedNext = j;
      previousMatchedPrior = alreadyMatched;
      continue;
    }
    const centre = previousMatchedNext === -1 ? j : previousMatchedPrior + (j - previousMatchedNext);
    const low = Math.max(0, centre - ALIGN_WINDOW);
    const high = Math.min(prior.length - 1, centre + ALIGN_WINDOW);
    let best: { i: number; score: number } | null = null;
    for (let i = low; i <= high; i += 1) {
      if (used.has(i)) {
        continue;
      }
      const score = paragraphScore(profiles, prior[i] as DocxParagraph, paragraph);
      const closer = best !== null && score === best.score && Math.abs(i - centre) < Math.abs(best.i - centre);
      if (score >= SIMILARITY_THRESHOLD && (best === null || score > best.score || closer)) {
        best = { i, score };
      }
    }
    if (best) {
      nextToPrior[j] = best.i;
      used.add(best.i);
      previousMatchedNext = j;
      previousMatchedPrior = best.i;
    }
  }
  return nextToPrior;
}

type InvertedIndex = ReadonlyMap<string, readonly number[]>;

/**
 * Maps each substantive word bigram (or the token of a one-word view) to the unused prior paragraphs containing
 * it. Frequencies cover the whole prior document, so boilerplate does not become "rare" merely because the local
 * passes already claimed most of its occurrences.
 */
function buildInvertedIndex(prior: readonly DocxParagraph[], usedPrior: ReadonlySet<number>, profiles: AlignmentProfiles): InvertedIndex {
  const postings = new Map<string, number[]>();
  const frequency = new Map<string, number>();
  for (const candidate of prior) {
    const profile = profileFor(profiles.prior, candidate);
    if (!profile.substantive) {
      continue;
    }
    for (const key of profile.indexKeys) {
      frequency.set(key, (frequency.get(key) ?? 0) + 1);
      if (!usedPrior.has(candidate.index)) {
        const existing = postings.get(key);
        if (existing === undefined) {
          postings.set(key, [candidate.index]);
        } else {
          existing.push(candidate.index);
        }
      }
    }
  }
  for (const [key, count] of frequency) {
    if (count > MAX_INDEX_POSTINGS) {
      postings.delete(key);
    }
  }
  return postings;
}

/**
 * Candidate prior paragraphs sharing at least one sufficiently rare key with this next paragraph. Any nonzero
 * bigram score must share a bigram, and a one-word exact match must share its only token, so the indexed set is
 * the complete high-quality candidate set apart from deliberately ambiguous ultra-common boilerplate keys.
 */
function indexedPriorCandidates(index: InvertedIndex, profile: ParagraphProfile): ReadonlySet<number> {
  const candidates = new Set<number>();
  for (const key of profile.indexKeys) {
    const posting = index.get(key);
    if (posting !== undefined) {
      for (const i of posting) {
        candidates.add(i);
      }
    }
  }
  return candidates;
}

/**
 * Pass 4: one-to-one best matches anywhere in the document for paragraphs still unmatched after the positional
 * pass. Whole sections in a negotiated document can move much further than ALIGN_WINDOW. The highest-scoring
 * pairs are claimed first so a moved clause does not steal a better local match; whitespace-only paragraphs stay
 * positional because they carry no identifying text.
 */
function matchByGlobalSimilarity(
  prior: readonly DocxParagraph[],
  next: readonly DocxParagraph[],
  initial: Alignment,
  usedPrior: ReadonlySet<number>,
  profiles: AlignmentProfiles,
): Alignment {
  const nextToPrior = [...initial];
  const used = new Set(usedPrior);
  const index = buildInvertedIndex(prior, usedPrior, profiles);
  const candidates: (Match & { score: number; distance: number })[] = [];
  for (const paragraph of next) {
    const j = paragraph.index;
    const profile = profileFor(profiles.next, paragraph);
    if (nextToPrior[j] !== null || !profile.substantive) {
      continue;
    }
    for (const i of indexedPriorCandidates(index, profile)) {
      if (used.has(i)) {
        continue;
      }
      const score = paragraphScore(profiles, prior[i] as DocxParagraph, paragraph);
      if (score >= SIMILARITY_THRESHOLD) {
        candidates.push({ prior: i, next: j, score, distance: Math.abs(i - j) });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.distance - b.distance || a.next - b.next || a.prior - b.prior);
  for (const candidate of candidates) {
    if (!used.has(candidate.prior) && nextToPrior[candidate.next] === null) {
      nextToPrior[candidate.next] = candidate.prior;
      used.add(candidate.prior);
    }
  }
  return nextToPrior;
}

function applyMatches(alignment: Alignment, matches: readonly Match[]): Alignment {
  const updated = [...alignment];
  for (const match of matches) {
    updated[match.next] = match.prior;
  }
  return updated;
}

function usedPriorIndices(alignment: Alignment): ReadonlySet<number> {
  return new Set(alignment.filter((i): i is number => i !== null));
}

function alignParagraphs(prior: readonly DocxParagraph[], next: readonly DocxParagraph[]): Alignment {
  const profiles = createAlignmentProfiles(prior, next);
  const empty: Alignment = next.map(() => null);
  const byNumber = applyMatches(empty, matchByNumber(prior, next, profiles));
  const byText = applyMatches(byNumber, matchByText(prior, next, byNumber, usedPriorIndices(byNumber)));
  const nearby = matchBySimilarity(prior, next, byText, usedPriorIndices(byText), profiles);
  return matchByGlobalSimilarity(prior, next, nearby, usedPriorIndices(nearby), profiles);
}

function pairChange(before: DocxParagraph, after: DocxParagraph, clause: string | null): ParagraphChange {
  // Word edits are whitespace-insensitive, so a whitespace-only difference cannot be represented as a change.
  const changed = normalizeText(before.text) !== normalizeText(after.text);
  return {
    kind: changed ? "changed" : "unchanged",
    prior: before.anchor,
    next: after.anchor,
    before: before.text,
    after: after.text,
    edits: changed ? wordDiff(words(before.text), words(after.text)) : [],
    marked: hasRevision(after),
    clause,
  };
}

function addedChange(after: DocxParagraph, clause: string | null): ParagraphChange {
  return { kind: "added", prior: null, next: after.anchor, before: "", after: after.text, edits: [], marked: hasRevision(after), clause };
}

function removedChange(before: DocxParagraph): ParagraphChange {
  return { kind: "removed", prior: before.anchor, next: null, before: before.text, after: "", edits: [], marked: false, clause: null };
}

/** Changes in next-document order, with removed prior paragraphs slotted in before the pair that follows them. */
function buildChanges(prior: DocxDocument, next: DocxDocument, alignment: Alignment): readonly ParagraphChange[] {
  const clauseOf = new Map(splitClauses(next).flatMap((clause) => clause.paragraphs.map((anchor) => [anchor, clause.id] as const)));
  const used = usedPriorIndices(alignment);
  const removed = prior.paragraphs.filter((paragraph) => !used.has(paragraph.index));
  let nextRemoved = 0;
  const changes: ParagraphChange[] = [];
  for (const paragraph of next.paragraphs) {
    const i = alignment[paragraph.index] ?? null;
    const clause = clauseOf.get(paragraph.anchor) ?? null;
    if (i === null) {
      changes.push(addedChange(paragraph, clause));
      continue;
    }
    while (nextRemoved < removed.length && (removed[nextRemoved] as DocxParagraph).index < i) {
      changes.push(removedChange(removed[nextRemoved] as DocxParagraph));
      nextRemoved += 1;
    }
    changes.push(pairChange(prior.paragraphs[i] as DocxParagraph, paragraph, clause));
  }
  return [...changes, ...removed.slice(nextRemoved).map(removedChange)];
}

function normalizeText(text: string): string {
  return text.replace(WHITESPACE_RUN_RE, " ").trim();
}

function firstDefinitions(doc: DocxDocument): ReadonlyMap<string, string> {
  const definitions = new Map<string, string>();
  for (const term of doc.definedTerms) {
    if (!definitions.has(term.term)) {
      definitions.set(term.term, term.definition);
    }
  }
  return definitions;
}

function definitionChanges(prior: DocxDocument, next: DocxDocument): DocxDiff["definitionChanges"] {
  const after = firstDefinitions(next);
  return [...firstDefinitions(prior).entries()].flatMap(([term, before]) => {
    const updated = after.get(term);
    return updated !== undefined && normalizeText(updated) !== normalizeText(before) ? [{ term, before, after: updated }] : [];
  });
}

type NumberedHeading = { number: string; heading: string };

/** Heading key -> number, for headings that occur exactly once with a number in the document. */
function headingNumbers(doc: DocxDocument): ReadonlyMap<string, NumberedHeading> {
  const entries = doc.paragraphs
    .filter((paragraph) => paragraph.number !== "")
    .map((paragraph) => ({ number: paragraph.number, heading: headingText(paragraph.text) }))
    .filter((entry) => entry.heading !== "");
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const key = normalizeText(entry.heading).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Map(
    entries.filter((entry) => counts.get(normalizeText(entry.heading).toLowerCase()) === 1).map((entry) => [normalizeText(entry.heading).toLowerCase(), entry]),
  );
}

function renumbered(prior: DocxDocument, next: DocxDocument): DocxDiff["renumbered"] {
  const after = headingNumbers(next);
  return [...headingNumbers(prior).entries()].flatMap(([key, before]) => {
    const updated = after.get(key);
    const moved = updated !== undefined && normalizeText(updated.number).toLowerCase() !== normalizeText(before.number).toLowerCase();
    return moved ? [{ before: before.number, after: updated.number, heading: before.heading }] : [];
  });
}

export function diffDocuments(prior: DocxDocument, next: DocxDocument): DocxDiff {
  const changes = buildChanges(prior, next, alignParagraphs(prior.paragraphs, next.paragraphs));
  return {
    changes,
    unmarked: changes.filter((change) => change.kind !== "unchanged" && !change.marked),
    definitionChanges: definitionChanges(prior, next),
    renumbered: renumbered(prior, next),
  };
}
