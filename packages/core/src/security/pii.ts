import type { ContentPart } from "../content/types";
import { digitsOnly, passesLuhn, scanIndonesianIds } from "./pii-id";

export { passesLuhn };

export type PiiKind = "email" | "phone" | "id" | "card" | "nik" | "npwp" | "account" | "name";

export const PII_MASK: Record<PiiKind, string> = {
  email: "[email]",
  phone: "[phone]",
  id: "[id]",
  card: "[card]",
  nik: "[nik]",
  npwp: "[npwp]",
  account: "[account]",
  name: "[name]",
};

export type PiiFinding = {
  kind: PiiKind;
  match: string;
  index: number;
};

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

/** Intl-ish phones: optional +, country code, groups of digits with spaces/dashes/parens. */
const PHONE_RE = /(?:(?:\+|00)\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)\d{3,4}[\s.-]?\d{3,4}(?:[\s.-]?\d{1,4})?/g;

/** 13–19 digit runs, allowing common separators. */
const CARD_CANDIDATE_RE = /\b(?:\d[ -]*?){13,19}\b/g;

/** Long ID-like numbers: SSN / national-id style with separators. Bare digit runs are quantities. */
const ID_RE = /\b(?:\d{3}[-\s]\d{2}[-\s]\d{4}|\d{2}[-\s]\d{2}[-\s]\d{2}[-\s]\d{2,4})\b/g;

/**
 * Common non-person capitalized words (days, months, Indonesian/English places, banks, orgs,
 * finance/document headers, product names, common function words). Any token here stops
 * context-cued person-name collection so prose, headers, and finance tables stay intact.
 */
const NAME_STOPLIST: ReadonlySet<string> = new Set([
  // Days & months (EN + ID)
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "senin", "selasa", "rabu", "kamis", "jumat", "sabtu", "minggu", "ahad",
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "januari", "februari", "maret", "mei", "juni", "juli", "agustus", "oktober", "desember",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "agu", "agt", "sep", "sept", "oct", "okt", "nov", "nop", "dec", "des",
  // Honorifics & titles
  "bapak", "bpk", "ibu", "pak", "bu", "sdr", "sdri", "tn", "ny", "nn", "yth",
  "mr", "mrs", "ms", "miss", "dr", "prof", "ir", "haji", "hajjah",
  // Places, cities, regions, countries
  "indonesia", "jakarta", "bandung", "surabaya", "medan", "semarang", "yogyakarta", "jogja",
  "makassar", "palembang", "tangerang", "depok", "bekasi", "bogor", "malang", "bali", "denpasar",
  "batam", "pekanbaru", "padang", "balikpapan", "samarinda", "banjarmasin", "pontianak", "manado",
  "jawa", "sumatra", "sumatera", "kalimantan", "sulawesi", "papua", "nusantara",
  "singapore", "singapura", "malaysia", "kuala", "lumpur", "thailand", "bangkok", "vietnam",
  "philippines", "japan", "tokyo", "china", "beijing", "shanghai", "korea", "seoul", "india",
  "australia", "sydney", "melbourne", "united", "states", "america", "new", "york", "san",
  "francisco", "london", "europe", "asia", "barat", "timur", "utara", "selatan", "tengah", "pusat",
  // Banks, legal entities, orgs, brands, products
  "bank", "bca", "bri", "bni", "mandiri", "bsi", "cimb", "niaga", "danamon", "ocbc", "nisp",
  "btn", "panin", "maybank", "uob", "hsbc", "citibank", "jago", "seabank", "jenius", "blu",
  "gopay", "ovo", "dana", "shopeepay", "linkaja", "qris", "ojk", "kemenkeu", "djp", "bpjs",
  "pt", "cv", "tbk", "ud", "yayasan", "koperasi", "perusahaan", "persero", "inc", "ltd", "llc",
  "corp", "gmbh", "group", "holdings", "ventures", "capital", "partners",
  "nultron", "agentforge", "toko", "token", "enterprise", "personal", "desktop", "web", "api", "sdk",
  "openai", "anthropic", "google", "deepmind", "gemini", "claude", "gpt", "deepseek", "qwen",
  "microsoft", "adobe",
  "minimax", "kimi", "seedance", "suno", "tavily", "brave", "metranet", "aihub", "weknora",
  // Finance, document, business, tech & common nouns/adjectives
  "revenue", "total", "subtotal", "summary", "ringkasan", "laporan", "report", "draft", "memo",
  "brief", "notes", "note", "catatan", "dossier", "finance", "keuangan", "akuntansi", "accounting",
  "budget", "anggaran", "cashflow", "arus", "kas", "saldo", "balance", "amount", "jumlah", "nilai",
  "value", "profit", "laba", "loss", "rugi", "gross", "kotor", "net", "bersih", "ebit", "ebitda",
  "tax", "pajak", "ppn", "pph", "npwp", "nik", "ktp", "rekening", "norek", "account", "accounts",
  "payable", "receivable", "piutang", "hutang", "utang", "aset", "asset", "assets", "equity",
  "ekuitas", "modal", "cost", "costs", "biaya", "beban", "expense", "expenses", "income",
  "pendapatan", "sales", "penjualan", "margin", "ratio", "rasio", "growth", "pertumbuhan",
  "forecast", "proyeksi", "projection", "quarter", "kuartal", "tahun", "year", "bulan", "month",
  "week", "hari", "day", "tanggal", "date", "periode", "period", "table", "tabel", "sheet",
  "lembar", "chart", "grafik", "data", "file", "berkas", "dokumen", "document", "documents",
  "contract", "kontrak", "agreement", "perjanjian", "invoice", "faktur", "receipt", "kwitansi",
  "kuitansi", "payment", "pembayaran", "transfer", "payroll", "gaji", "salary", "tunjangan",
  "bonus", "reimbursement", "project", "proyek", "team", "tim", "divisi", "division",
  "departemen", "department", "unit", "cabang", "branch", "kantor", "office", "headquarters",
  "perihal", "subject", "lampiran", "attachment", "attachments", "status", "active", "aktif",
  "pending", "approved", "rejected", "client", "klien", "customer", "pelanggan", "vendor",
  "supplier", "pemasok", "partner", "mitra", "employee", "karyawan", "pegawai", "staff", "staf",
  "manager", "director", "direktur", "ceo", "cfo", "cto", "coo", "owner", "pemilik", "admin",
  "user", "pengguna", "support", "dukungan", "service", "layanan", "product", "produk", "barang",
  "jasa", "harga", "price", "diskon", "discount", "promo", "order", "pesanan", "shipping",
  "pengiriman", "address", "alamat", "email", "phone", "telepon", "nomor", "number", "kode",
  "code", "id", "section", "bagian", "chapter", "bab", "page", "halaman", "slide", "slides",
  "deck", "presentation", "presentasi", "research", "riset", "market", "pasar", "legal", "hukum",
  "meeting", "rapat", "minutes", "notulen", "knowledge", "pengetahuan", "chat", "obrolan",
  "images", "gambar", "videos", "video", "music", "musik", "edit", "studio", "workspace",
  "workspaces", "settings", "pengaturan", "portal", "server", "app", "system", "platform",
  "engine", "model", "agent", "worker", "bot", "tool", "mode", "plan", "tier", "pack", "desk",
  "card", "list", "grid", "view", "form", "menu", "bar", "tab", "panel", "modal", "dialog",
  "alert", "badge", "tag", "pill", "link", "icon", "logo", "image", "photo", "picture", "audio",
  "clip", "track", "song", "lyrics", "voice", "speech", "text", "copy", "title", "heading",
  "subhead", "bullet", "bullets", "aside", "footer", "header", "sidebar", "rail", "home",
  "inbox", "archive", "trash", "profile", "login", "logout", "signup", "signin", "invite",
  "reset", "verify", "confirm", "cancel", "delete", "remove", "create", "update", "save", "load",
  "send", "submit", "run", "start", "stop", "pause", "resume", "retry", "export", "import",
  "upload", "download", "search", "filter", "sort", "merge", "split", "share", "paste", "print",
  "help", "about", "terms", "privacy", "policy", "security", "audit", "log", "logs", "trace",
  "metric", "metrics", "kpi", "kpis", "roi", "irr", "npv", "wacc", "cagr", "yoy", "mom", "qoq",
  "ytd", "mtd", "gdp", "cpi", "fx", "usd", "idr", "eur", "sgd", "myr", "jpy", "gbp", "aud",
  "cny", "rmb", "info", "warning", "error", "all", "some", "any", "each", "every", "no", "not",
  "and", "or", "but", "for", "from", "with", "without", "into", "onto", "upon", "above", "below",
  "under", "over", "between", "among", "through", "during", "before", "after", "since", "until",
  "while", "where", "when", "who", "whom", "whose", "which", "what", "how", "why", "please",
  "thank", "thanks", "hello", "hi", "dear", "regards", "best", "sincerely", "the", "this",
  "that", "these", "those", "my", "your", "our", "their", "his", "her", "its", "dan", "atau",
  "yang", "di", "ke", "dari", "untuk", "pada", "dengan", "tanpa", "oleh", "sebagai", "adalah",
  "akan", "sudah", "belum", "tidak", "bukan", "ini", "itu", "tersebut", "kami", "kita", "anda",
  "saya", "mereka", "beliau", "terima", "kasih", "hormat", "salam", "mohon", "tolong", "silakan",
  "perhatian", "new", "old", "high", "low", "first", "second", "third", "last", "next",
  "previous", "open", "close", "main", "core", "full", "half", "one", "two", "three", "four",
  "five", "zero", "top", "bottom", "left", "right", "public", "private", "local", "global",
  "internal", "external", "default", "standard", "custom", "auto", "manual", "daily", "weekly",
  "monthly", "quarterly", "annual", "yearly", "fiscal", "final", "initial", "primary",
  "secondary", "general", "special", "executive", "senior", "junior", "chief", "head", "lead",
  "vice", "assistant", "associate", "board", "committee", "council", "ministry", "agency",
  "bureau", "authority", "commission", "central", "national", "international", "federal",
  "state", "city", "town", "village", "street", "road", "avenue", "building", "floor", "room",
  "suite", "tower", "plaza", "mall", "park", "center", "centre", "station", "airport", "port",
  "hospital", "school", "university", "college", "institute", "academy", "hotel", "resort",
  "club", "restaurant", "cafe", "shop", "store", "factory", "plant", "warehouse", "depot", "lab",
]);

const HONORIFIC_PART = "(?:bpk|bapak|ibu|pak|bu|sdr|sdri|tn|ny|nn|mr|mrs|ms|miss|dr|prof|ir)\\.?";
const EXPLICIT_SELF_INTRO_PART =
  "(?:nama[ \\t]+(?:lengkap[ \\t]+)?saya(?:[ \\t]+adalah)?|my[ \\t]+(?:full[ \\t]+)?name[ \\t]+is|(?:perkenalkan|kenalkan)[, \\t]+(?:nama[ \\t]+)?saya(?:[ \\t]+adalah)?)";
const BARE_SELF_INTRO_PART = "(?:perkenalkan|kenalkan)";
const SELF_INTRO_CUE_PART = `(?:${EXPLICIT_SELF_INTRO_PART}|${BARE_SELF_INTRO_PART})`;
const EXPLICIT_SELF_INTRO_START_RE = new RegExp(`^${EXPLICIT_SELF_INTRO_PART}`, "i");
const BARE_SELF_INTRO_START_RE = /^(?:perkenalkan|kenalkan)\b/i;
const BARE_INTRO_HONORIFIC_RE = new RegExp(`\\b${HONORIFIC_PART}[ \\t]+$`, "i");
const PERSON_ROLE_PART =
  "(?:teman|rekan|kolega|saudara|karyawan|pegawai|staf|tetangga|kerabat|adik|kakak|kontak|manajer|manager|direktur|director|guru|murid|mahasiswa|dokter|pemilik|owner|ketua|sekretaris|bendahara|engineer|insinyur|developer|analis|consultant|konsultan)";
const AFFILIATION_PART =
  "(?:tim|team|divisi|division|departemen|department|perusahaan|company|kantor|office|cabang|branch|pt|cv|inc|ltd|llc|sekolah|universitas|kampus|komunitas|keluarga)";
const BARE_INTRO_PERSON_CONTEXT_RE = new RegExp(
  `^[ \\t]*[,;]?[ \\t]*(?:(?:dari|from)\\b[^\\n.,;]{0,32}\\b(?:${AFFILIATION_PART})\\b|(?:sebagai[ \\t]+|as[ \\t]+)?(?:${PERSON_ROLE_PART})\\b)`,
  "i",
);
const LABEL_CUE_PART =
  "(?:nama(?:\\s+(?:lengkap|karyawan|pegawai|penerima|pemilik|nasabah|pic|kontak))?|name|full\\s+name|contact\\s+person|a\\.?\\s*n\\.?|atas\\s+nama|penerima|payee|signed\\s+by|ditandatangani\\s+oleh)";
const PREP_CUE_PART =
  "(?:kepada(?:\\s+yth\\.?)?|untuk|dari|ke|hubungi|contact|dear|oleh|by|attention|attn\\.?)";

const NAME_CUE_ONLY_RE = new RegExp(
  `(?:\\b${SELF_INTRO_CUE_PART}(?:[ \\t]*[,:=-])?[ \\t]+(?:${HONORIFIC_PART}[ \\t]+)?|\\b${LABEL_CUE_PART}\\s*[:=-]?[ \\t]*(?:${HONORIFIC_PART}[ \\t]+)?|\\b${PREP_CUE_PART}[,:\\t ]+(?:${HONORIFIC_PART}[ \\t]+)?|\\b${HONORIFIC_PART}[ \\t]+)`,
  "gi",
);

/** Case-sensitive: each token must genuinely open with an uppercase letter followed by lowercase. */
const TITLE_NAME_SPAN_RE =
  /^([A-Z][a-z'’-]{1,24}(?:[ \t]+(?:[A-Z]\.?|[A-Z][a-z'’-]{1,24})){0,2}[ \t]+[A-Z][a-z'’-]{1,24})(?![A-Za-z])/;

function extractSafePersonName(rawSpan: string): string | null {
  const tokens: Array<{ text: string; end: number }> = [];
  for (const tokenMatch of rawSpan.matchAll(/[^ \t]+/g)) {
    if (tokenMatch.index !== undefined) {
      tokens.push({ text: tokenMatch[0], end: tokenMatch.index + tokenMatch[0].length });
    }
  }
  const kept: typeof tokens = [];
  for (const token of tokens) {
    const normalized = token.text.replace(/\.$/, "").toLowerCase();
    if (NAME_STOPLIST.has(normalized)) {
      break;
    }
    kept.push(token);
  }
  // Require at least two tokens and at least two multi-letter words (no trailing initial-only span).
  while (kept.length > 0) {
    const last = kept[kept.length - 1];
    if (!last || last.text.replace(/\./g, "").length >= 2) {
      break;
    }
    kept.pop();
  }
  const fullWords = kept.filter((token) => token.text.replace(/\./g, "").length >= 2);
  const last = kept[kept.length - 1];
  if (kept.length < 2 || fullWords.length < 2 || !last) {
    return null;
  }
  return rawSpan.slice(0, last.end);
}

function pushUnique(findings: PiiFinding[], finding: PiiFinding): void {
  const exists = findings.some(
    (item) => item.kind === finding.kind && item.index === finding.index && item.match === finding.match,
  );
  if (!exists) {
    findings.push(finding);
  }
}

function overlapsFinding(findings: PiiFinding[], index: number, length: number): boolean {
  return findings.some((item) => index < item.index + item.match.length && index + length > item.index);
}

/** Bare digit runs are quantities (market cap, volume), not phones. Require + / 00 or separators. */
function hasPhoneFormatting(raw: string): boolean {
  return /^(?:\+|00)/.test(raw.trim()) || /[\s().-]/.test(raw);
}

/**
 * A bare digit run that ends in four zeros is a total, not a number to call. It is the same reading
 * {@link CARD_ROUND_TAIL_RE} gives a card-length run, and it is what keeps a signed or bracketed
 * `(1.000.000.000)` out of the phone detector: the wrapper looks like formatting, the digits do not.
 */
const ROUND_TOTAL_RE = /^\d+0{4}$/;

/**
 * Uniform three-digit groups with at most a two-digit decimal tail: `1.250.000`, `1,234,567.89`,
 * `23 960 000 000`. That is how money is written and it is not how a phone is written — phones group
 * by 3-4 and stop at fifteen digits, so no real number reaches four uniform groups.
 */
const GROUPED_THOUSANDS_RE = /^\d{1,3}(?:[.,\u00a0 ]\d{3})+(?:[.,]\d{1,2})?$/;
const PLAIN_DECIMAL_RE = /^\d+[.,]\d{1,2}$/;

/**
 * The wrapper a sheet puts around a figure, taken off before the grouping is judged: accounting
 * brackets, a leading sign, padding. The closing bracket is peeled on its own because the matcher
 * hands over `(23.960.000.000` — it read the opening bracket as phone formatting and stopped at the
 * one it never reached.
 */
function amountBody(raw: string): string {
  return raw
    .trim()
    .replace(/^[(\s]+/, "")
    .replace(/[)\s]+$/, "")
    .replace(/^[-+]\s*/, "")
    .trim();
}

/**
 * `1.250.000.000.000` is a rupiah total, not a phone, and so is `(23.960.000.000)` — the accounting
 * way to write the negative of one. Both used to come back as `[phone]`, which silently rewrote the
 * one thing a Finance brief may not lose: a 2024 cost of sales reached the parser as `[phone])`.
 *
 * Peeling the bracket cannot turn a phone into money: a bracketed phone closes its area code before
 * the rest of the number (`(021) 555-1234`), so the `)` stays inside the body and no uniform
 * grouping survives it. A currency mark never enters the match at all — the phone pattern holds no
 * letters — so `Rp (1.250.000.000)` is judged on its digits like any other figure.
 */
/**
 * `+62 812 345 678` and `+1 212 555 019` group like thousands once the sign is peeled, but the
 * leading `+` and spaces are how an international phone is written. Sign-bearing amounts keep their
 * dots or commas (`+23.960.000.000`, `+1,250,000`), or end in round millions (`+1 250 000 000`),
 * so this veto is deliberately narrow.
 */
function looksLikePlusSpacedPhone(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("+") || !/^\+[\d\s]+$/.test(trimmed) || !/\s/.test(trimmed)) {
    return false;
  }
  if (/\s000\s+000$/.test(trimmed)) {
    return false;
  }
  const digits = digitsOnly(trimmed);
  if (digits.length < 10 || digits.length > 15) {
    return false;
  }
  const groups = trimmed.slice(1).trim().split(/\s+/);
  return groups.length >= 3 && /^\d{1,3}$/.test(groups[0] ?? "") && groups.slice(1).every((part) => /^\d{3,4}$/.test(part));
}

// Match horizontal Unicode whitespace (including U+00A0 NBSP and U+202F NNBSP) on the SAME line
// only — never across any line break (`\n`, `\r`, `\v`, `\f`, U+0085, U+2028, U+2029) so a
// currency label on the preceding line (`Currency: USD\n+1-212-555-0199`) never suppresses PII.
const HORIZONTAL_SPACE_CLASS = " \\t\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000\\ufeff";
const PRECEDING_CURRENCY_RE = new RegExp(
  `(?:^|[${HORIZONTAL_SPACE_CLASS}(:])(?:rp\\.?|idr|usd|eur|sgd|myr|gbp|aud|jpy|cny|rmb|[$€£¥])[${HORIZONTAL_SPACE_CLASS}]*$`,
  "i",
);
const PLUS_SPACE_THOUSANDS_RE = new RegExp(`^\\+\\d{1,3}(?:[${HORIZONTAL_SPACE_CLASS}]\\d{3})+$`);

function precededByCurrency(text: string, index: number): boolean {
  const start = Math.max(0, index - 16);
  let lineStart = start;
  for (let i = index - 1; i >= start; i -= 1) {
    const ch = text.charCodeAt(i);
    if (ch === 0x0a || ch === 0x0d || ch === 0x0b || ch === 0x0c || ch === 0x85 || ch === 0x2028 || ch === 0x2029) {
      lineStart = i + 1;
      break;
    }
  }
  return PRECEDING_CURRENCY_RE.test(text.slice(lineStart, index));
}

/** A separated Luhn-valid PAN is a card even when its digit groups are uniform enough to resemble money. */
function looksLikeSeparatedPan(raw: string): boolean {
  if (!/[ -]/.test(raw)) {
    return false;
  }
  const digits = digitsOnly(raw);
  return digits.length >= 13 && digits.length <= 19 && passesLuhn(digits) && CARD_PREFIX_RE.test(digits);
}

function looksLikeAmount(raw: string): boolean {
  if (looksLikePlusSpacedPhone(raw) || looksLikeSeparatedPan(raw)) {
    return false;
  }
  const body = amountBody(raw);
  return GROUPED_THOUSANDS_RE.test(body) || ROUND_TOTAL_RE.test(body) || PLAIN_DECIMAL_RE.test(body);
}

/**
 * A phone is a whole token, so a match that begins or ends inside a longer number is a slice of one.
 *
 * A PDF flattens its table to one line and two figures end up side by side: `7.368.000.000
 * 9.004.650.000`. The matcher offers `368.000.000 9`, which is phone-shaped and passes every test
 * above, and masking it took both figures out of an annual report at once.
 *
 * The sentence-ending full stop is not "inside" anything, so only a separator with a digit behind it
 * counts. A match that opens with `+` is exempt on the left: no amount runs into a country code.
 */
function slicedFromNumber(text: string, index: number, raw: string): boolean {
  const after = text[index + raw.length] ?? "";
  if (/\d/.test(after) || (/[.,]/.test(after) && /\d/.test(text[index + raw.length + 1] ?? ""))) {
    return true;
  }
  return !raw.startsWith("+") && /[\d.,-]/.test(text[index - 1] ?? "");
}

/**
 * Issuer prefixes a run has to open with before an unseparated 13-19 digit number is read as a card.
 * Luhn alone passes roughly one bare digit run in ten, so a 16-digit rupiah total was being masked
 * as `[card]` about that often. A card written out by a person keeps its groups (`4111 1111 …`) and
 * still takes the formatted path below; only the bare case has to prove itself.
 */
const CARD_PREFIX_RE = /^(?:4|5[1-5]|2[2-7]|34|37|6011|64[4-9]|65|35|30[0-5]|36|3[89]|62)/;

/** No PAN ends in four zeros; a total nearly always does. */
const CARD_ROUND_TAIL_RE = /0{4}$/;

/** A bare run must look like an issued card, not like money. Separated runs keep the old rule. */
function bareRunLooksLikeCard(raw: string, digits: string): boolean {
  if (/[ -]/.test(raw)) {
    return true;
  }
  return CARD_PREFIX_RE.test(digits) && !CARD_ROUND_TAIL_RE.test(digits);
}

export function scanPii(text: string): PiiFinding[] {
  if (!text) {
    return [];
  }

  // Indonesian identifiers go in first so a NIK that happens to pass Luhn reads as [nik] rather than
  // [card]. Each detector there needs a structure or a label an amount cannot have — see ./pii-id.ts.
  // `scanIndonesianIds` already returns sorted, non-overlapping spans.
  const findings: PiiFinding[] = scanIndonesianIds(text).map((found) => ({
    kind: found.kind,
    match: found.match,
    index: found.index,
  }));

  let addedEmail = false;
  for (const match of text.matchAll(EMAIL_RE)) {
    if (match.index === undefined) {
      continue;
    }
    pushUnique(findings, { kind: "email", match: match[0], index: match.index });
    addedEmail = true;
  }

  // `scanIndonesianIds` returns index-sorted findings; re-sort only when emails were appended so the
  // phone pass below can check overlaps in amortized O(1) via a monotonic cursor.
  if (addedEmail) {
    findings.sort((a, b) => a.index - b.index || a.kind.localeCompare(b.kind));
  }
  const existingBeforePhones = findings.slice();
  let existingPhoneOverlapIdx = 0;
  let lastAddedPhoneEnd = -1;
  const phoneRe = new RegExp(PHONE_RE.source, PHONE_RE.flags);
  for (let match = phoneRe.exec(text); match !== null; match = phoneRe.exec(text)) {
    const raw = match[0];
    const matchEnd = match.index + raw.length;
    while (
      existingPhoneOverlapIdx < existingBeforePhones.length &&
      existingBeforePhones[existingPhoneOverlapIdx].index +
        existingBeforePhones[existingPhoneOverlapIdx].match.length <=
        match.index
    ) {
      existingPhoneOverlapIdx += 1;
    }
    let overlapEnd = -1;
    for (
      let k = existingPhoneOverlapIdx;
      k < existingBeforePhones.length && existingBeforePhones[k].index < matchEnd;
      k += 1
    ) {
      const itemEnd = existingBeforePhones[k].index + existingBeforePhones[k].match.length;
      if (itemEnd > match.index && (overlapEnd === -1 || itemEnd < overlapEnd)) {
        overlapEnd = itemEnd;
      }
    }
    if (overlapEnd !== -1) {
      if (overlapEnd < matchEnd) {
        phoneRe.lastIndex = Math.max(match.index + 1, overlapEnd);
      }
      continue;
    }
    if (match.index < lastAddedPhoneEnd) {
      continue;
    }
    const digits = digitsOnly(raw);
    // Avoid short numbers (years, codes) and unformatted quantities (market cap).
    if (digits.length < 10 || digits.length > 15 || !hasPhoneFormatting(raw) || looksLikeAmount(raw)) {
      continue;
    }
    if (PLUS_SPACE_THOUSANDS_RE.test(raw.trim()) && precededByCurrency(text, match.index)) {
      continue;
    }
    if (slicedFromNumber(text, match.index, raw)) {
      continue;
    }
    findings.push({ kind: "phone", match: raw, index: match.index });
    lastAddedPhoneEnd = matchEnd;
  }

  for (const match of text.matchAll(CARD_CANDIDATE_RE)) {
    if (match.index === undefined) {
      continue;
    }
    const raw = match[0];
    const digits = digitsOnly(raw);
    if (!passesLuhn(digits) || !bareRunLooksLikeCard(raw, digits) || looksLikeAmount(raw)) {
      continue;
    }
    // An Indonesian identifier already claimed these digits; one span never gets two tokens.
    if (overlapsFinding(findings, match.index, raw.length)) {
      continue;
    }
    pushUnique(findings, { kind: "card", match: raw, index: match.index });
  }

  for (const match of text.matchAll(ID_RE)) {
    if (match.index === undefined) {
      continue;
    }
    const raw = match[0];
    const digits = digitsOnly(raw);
    if (digits.length < 9 || looksLikeAmount(raw)) {
      continue;
    }
    // Prefer card classification when Luhn-valid.
    if (passesLuhn(digits) && digits.length >= 13 && digits.length <= 19) {
      continue;
    }
    if (overlapsFinding(findings, match.index, raw.length)) {
      continue;
    }
    // Bare digit runs are quantities (market cap, volume), not IDs. Cards use Luhn.
    // SSN / national-id style needs separators.
    if (!/[-\s]/.test(raw)) {
      continue;
    }
    pushUnique(findings, { kind: "id", match: raw, index: match.index });
  }

  for (const cueMatch of text.matchAll(NAME_CUE_ONLY_RE)) {
    if (cueMatch.index === undefined) {
      continue;
    }
    const start = cueMatch.index + cueMatch[0].length;
    const spanMatch = TITLE_NAME_SPAN_RE.exec(text.slice(start));
    const rawCandidate = spanMatch?.[1];
    if (!rawCandidate) {
      continue;
    }
    const candidate = extractSafePersonName(rawCandidate);
    if (!candidate) {
      continue;
    }
    const cueText = cueMatch[0];
    const isBareIntro = BARE_SELF_INTRO_START_RE.test(cueText) && !EXPLICIT_SELF_INTRO_START_RE.test(cueText);
    if (
      isBareIntro &&
      !BARE_INTRO_HONORIFIC_RE.test(cueText) &&
      !BARE_INTRO_PERSON_CONTEXT_RE.test(text.slice(start + candidate.length))
    ) {
      continue;
    }
    if (overlapsFinding(findings, start, candidate.length)) {
      continue;
    }
    pushUnique(findings, { kind: "name", match: candidate, index: start });
  }

  findings.sort((a, b) => a.index - b.index || a.kind.localeCompare(b.kind));
  return findings;
}

const KIND_LABEL: Record<PiiKind, string> = {
  email: "email addresses",
  phone: "phone numbers",
  id: "ID numbers",
  card: "card numbers",
  nik: "NIK numbers",
  npwp: "NPWP numbers",
  account: "bank account numbers",
  name: "names",
};

/** Replace findings with stable tokens. The original string is not mutated. */
export function maskPii(text: string): string {
  const findings = scanPii(text);
  if (findings.length === 0) {
    return text;
  }
  const ordered = [...findings].sort((left, right) => {
    if (left.index !== right.index) {
      return left.index - right.index;
    }
    return right.match.length - left.match.length;
  });
  const parts: string[] = [];
  let cursor = 0;
  for (const finding of ordered) {
    if (finding.index < cursor) {
      continue;
    }
    const end = finding.index + finding.match.length;
    parts.push(text.slice(cursor, finding.index), PII_MASK[finding.kind]);
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return parts.join("");
}

const SKIP_JSON_MASK_KEYS: ReadonlySet<string> = new Set([
  "url",
  "href",
  "path",
  "id",
  "mediaId",
  "artifactId",
  "toolKey",
  "sourceId",
  "source_id",
]);

const STANDALONE_LINK_RE = /^(?:https?:\/\/|\/api\/|data:)\S+$/i;
const MAX_TEXT_DATA_URI_BASE64_CHARS = 65_536;

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Mask PII in a URL `?query` or `#fragment` body (without the leading `?` or `#`). Decodes
 * percent-encoded parameter values (`email=alice%40example.com`) so encoded PII cannot slip past,
 * while leaving clean segments byte-for-byte identical.
 */
function maskUrlParamsSegment(segment: string): { text: string; changed: boolean } {
  if (!segment) {
    return { text: segment, changed: false };
  }
  let changed = false;
  const parts = segment.split("&").map((part) => {
    const eq = part.indexOf("=");
    if (eq < 0) {
      const decoded = safeDecodeUriComponent(part);
      if (scanPii(decoded).length === 0 && scanPii(part).length === 0) {
        return part;
      }
      changed = true;
      return maskPii(decoded);
    }
    const keyPart = part.slice(0, eq);
    const valPart = part.slice(eq + 1);
    const decodedKey = safeDecodeUriComponent(keyPart);
    const decodedVal = safeDecodeUriComponent(valPart);
    const keyDirty = scanPii(decodedKey).length > 0 || scanPii(keyPart).length > 0;
    const valDirty = scanPii(decodedVal).length > 0 || scanPii(valPart).length > 0;
    if (!keyDirty && !valDirty) {
      return part;
    }
    changed = true;
    return `${keyDirty ? maskPii(decodedKey) : keyPart}=${valDirty ? maskPii(decodedVal) : valPart}`;
  });
  return changed ? { text: parts.join("&"), changed: true } : { text: segment, changed: false };
}

/**
 * Links stay technically intact, but a query string, fragment, or textual `data:` payload is still
 * text a person can write PII into. Binary `data:*;base64,...` media URIs are left untouched so
 * image/audio bytes are never corrupted; clean URLs and UUID paths pass through byte-for-byte.
 */
function maskStandaloneLinkPii(value: string): string {
  const trimmed = value.trim();
  if (!STANDALONE_LINK_RE.test(trimmed)) {
    return maskPii(value);
  }
  if (/^data:/i.test(trimmed)) {
    const comma = trimmed.indexOf(",");
    if (comma < 0) {
      return value;
    }
    const meta = trimmed.slice(5, comma).toLowerCase();
    const isBase64 = /(?:^|;)base64(?:$|;)/.test(meta);
    const mediaType = meta.split(";")[0]?.trim() ?? "";
    const isTextual =
      mediaType === "" ||
      mediaType.startsWith("text/") ||
      mediaType === "application/json" ||
      mediaType === "application/x-www-form-urlencoded" ||
      mediaType === "image/svg+xml";
    const payload = trimmed.slice(comma + 1);
    if (isBase64) {
      if (!isTextual || payload.length > MAX_TEXT_DATA_URI_BASE64_CHARS) {
        return value;
      }
      const decoded = Buffer.from(payload, "base64").toString("utf8");
      if (scanPii(decoded).length === 0) {
        return value;
      }
      const masked = maskPii(decoded);
      return `${trimmed.slice(0, comma + 1)}${Buffer.from(masked, "utf8").toString("base64")}`;
    }
    const decoded = safeDecodeUriComponent(payload);
    if (scanPii(decoded).length === 0 && scanPii(payload).length === 0) {
      return value;
    }
    return `${trimmed.slice(0, comma + 1)}${maskPii(decoded)}`;
  }
  const queryAt = trimmed.indexOf("?");
  const hashAt = trimmed.indexOf("#");
  const hasQuery = queryAt >= 0 && (hashAt < 0 || queryAt < hashAt);
  const hasHash = hashAt >= 0;
  if (!hasQuery && !hasHash) {
    return value;
  }
  const baseEnd = hasQuery ? queryAt : hashAt;
  const queryRaw = hasQuery ? trimmed.slice(queryAt + 1, hasHash ? hashAt : trimmed.length) : "";
  const hashRaw = hasHash ? trimmed.slice(hashAt + 1) : "";
  const queryMasked = hasQuery ? maskUrlParamsSegment(queryRaw) : { text: "", changed: false };
  const hashMasked = hasHash ? maskUrlParamsSegment(hashRaw) : { text: "", changed: false };
  if (!queryMasked.changed && !hashMasked.changed) {
    return value;
  }
  const base = trimmed.slice(0, baseEnd);
  return `${base}${hasQuery ? `?${queryMasked.text}` : ""}${hasHash ? `#${hashMasked.text}` : ""}`;
}

function maskPiiJsonWalk(value: unknown, key: string | undefined, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    if (STANDALONE_LINK_RE.test(value.trim())) {
      return maskStandaloneLinkPii(value);
    }
    if (key && SKIP_JSON_MASK_KEYS.has(key)) {
      return value;
    }
    return maskPii(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => maskPiiJsonWalk(item, undefined, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of Object.entries(value)) {
    out[entryKey] = maskPiiJsonWalk(entryValue, entryKey, seen);
  }
  return out;
}

/**
 * Recursively masks PII in string values of a JSON-shaped tool output while keeping technical
 * references (`url`, `href`, `path`, `id`, `mediaId`, `artifactId`, `toolKey`, `/api/...`, `http(s)://...`) intact.
 */
export function maskPiiInJson<T>(value: T): T {
  return maskPiiJsonWalk(value, undefined, new WeakSet()) as T;
}

export function maskPiiInParts(parts: ContentPart[]): ContentPart[] {
  return parts.map((part) => {
    if (part.type === "text" || part.type === "thinking") {
      return { ...part, text: maskPii(part.text) };
    }
    return part;
  });
}

export function maskOutboundRunInput<
  T extends {
    version: { systemPrompt: string };
    history: Array<{ role: "user" | "assistant"; parts: ContentPart[] }>;
  },
>(input: T): T {
  return {
    ...input,
    version: { ...input.version, systemPrompt: maskPii(input.version.systemPrompt) },
    history: input.history.map((item) => ({ ...item, parts: maskPiiInParts(item.parts) })),
  };
}

export function piiWarning(findings: PiiFinding[]): string | null {
  if (findings.length === 0) {
    return null;
  }
  const kinds = [...new Set(findings.map((item) => item.kind))];
  const labels = kinds.map((kind) => KIND_LABEL[kind]);
  if (labels.length === 1) {
    return `This prompt may contain ${labels[0]}. Remove personal data before sending.`;
  }
  if (labels.length === 2) {
    return `This prompt may contain ${labels[0]} and ${labels[1]}. Remove personal data before sending.`;
  }
  const head = labels.slice(0, -1).join(", ");
  const last = labels[labels.length - 1];
  return `This prompt may contain ${head}, and ${last}. Remove personal data before sending.`;
}
