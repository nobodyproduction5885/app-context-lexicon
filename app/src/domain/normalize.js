const COMMON_PREFIXES = [
  "anti", "auto", "bio", "cardio", "chrono", "counter", "de", "dis", "electro",
  "endo", "epi", "extra", "geo", "hemo", "hetero", "homo", "hyper", "hypo",
  "inter", "intra", "macro", "meta", "micro", "multi", "neuro", "non", "peri",
  "poly", "post", "pre", "pseudo", "re", "sub", "super", "trans", "ultra"
];

const COMMON_SUFFIXES = [
  "ability", "aceous", "algia", "ation", "ectomy", "emia", "ence", "genic",
  "genesis", "graphy", "iasis", "icity", "ification", "ism", "itis", "logy",
  "lysis", "metry", "opathy", "osis", "phobia", "plasty", "scopy", "tomy"
];

export function clamp(value, minimum = 0, maximum = 1) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return minimum;
  return Math.min(maximum, Math.max(minimum, numeric));
}

export function normalizeLabel(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .replace(/[‐‑‒–—−]/g, "-")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("en-US");
}

export function tokenizeText(value) {
  const normalized = normalizeLabel(value)
    .replace(/[^\p{L}\p{N}+#.-]+/gu, " ")
    .replace(/(^|\s)[-+.]+|[-+.]+($|\s)/g, " ");
  return [...new Set(normalized.split(/\s+/).filter((token) => token.length > 1))];
}

export function estimateTokenCount(value) {
  const text = String(value ?? "").trim();
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateSyllables(value) {
  const words = String(value ?? "")
    .normalize("NFKD")
    .replace(/[^A-Za-z\s-]/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean);

  if (!words.length) return 0;

  return words.reduce((total, rawWord) => {
    const word = rawWord.toLowerCase();
    if (word.length <= 3) return total + 1;

    let prepared = word
      .replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/i, "")
      .replace(/^y/, "");
    let groups = prepared.match(/[aeiouy]{1,2}/g)?.length ?? 0;

    if (/ia|io|eo|ua|iu/.test(prepared)) groups += 1;
    if (/ism$|ology$|opathy$|genesis$|metry$|itis$/.test(prepared)) groups += 1;
    if (/le$/.test(word) && !/[aeiouy]le$/.test(word)) groups += 1;

    return total + Math.max(1, groups);
  }, 0);
}

export function inferNodeKind(label, explicitKind = null) {
  if (explicitKind) return explicitKind;
  const text = String(label ?? "").trim();
  if (!text) return "lexeme";
  if (text.endsWith("-") && !text.startsWith("-")) return "prefix";
  if (text.startsWith("-") && !text.endsWith("-")) return "suffix";
  if (/^[A-Z0-9][A-Z0-9/&.+-]{1,10}$/.test(text)) return "acronym";
  if (/\s/.test(text)) return "phrase";
  return "lexeme";
}

export function deriveAffixes(label) {
  const normalized = normalizeLabel(label).replace(/[^a-z-]/g, "");
  const bare = normalized.replace(/^-|-$/g, "");
  const prefixes = COMMON_PREFIXES.filter((prefix) => bare.startsWith(prefix) && bare.length > prefix.length + 2);
  const suffixes = COMMON_SUFFIXES.filter((suffix) => bare.endsWith(suffix) && bare.length > suffix.length + 2);
  return { prefixes, suffixes };
}

export function deriveLexicalFeatures(label, overrides = {}) {
  const text = String(label ?? "").trim();
  const letters = [...text.normalize("NFKD")].filter((character) => /\p{L}/u.test(character)).length;
  const characters = [...text].filter((character) => !/\s/u.test(character)).length;
  const words = text.split(/\s+/).filter(Boolean).length;
  const affixes = deriveAffixes(text);

  return {
    letterCount: overrides.letterCount ?? letters,
    characterCount: overrides.characterCount ?? characters,
    wordCount: overrides.wordCount ?? words,
    tokenEstimate: overrides.tokenEstimate ?? estimateTokenCount(text),
    syllableCount: overrides.syllableCount ?? estimateSyllables(text),
    syllableMethod: overrides.syllableMethod ?? "heuristic-en-v1",
    syllableConfidence: clamp(overrides.syllableConfidence ?? 0.62),
    technicality: clamp(overrides.technicality ?? 0.5),
    rarity: clamp(overrides.rarity ?? 0.5),
    specificity: clamp(overrides.specificity ?? 0.5),
    ambiguity: clamp(overrides.ambiguity ?? 0.25),
    academicRegister: clamp(overrides.academicRegister ?? 0.5),
    prefixes: overrides.prefixes ?? affixes.prefixes,
    suffixes: overrides.suffixes ?? affixes.suffixes
  };
}

export function levenshteinDistance(a, b) {
  const left = normalizeLabel(a);
  const right = normalizeLabel(b);
  if (left === right) return 0;
  if (!left.length) return right.length;
  if (!right.length) return left.length;

  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  const current = new Array(right.length + 1);

  for (let i = 1; i <= left.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1)
      );
    }
    for (let j = 0; j <= right.length; j += 1) previous[j] = current[j];
  }

  return previous[right.length];
}

export function textSimilarity(a, b) {
  const left = normalizeLabel(a);
  const right = normalizeLabel(b);
  if (!left && !right) return 1;
  const longest = Math.max(left.length, right.length, 1);
  return 1 - levenshteinDistance(left, right) / longest;
}

export function tokenJaccard(a, b) {
  const left = new Set(tokenizeText(a));
  const right = new Set(tokenizeText(b));
  if (!left.size && !right.size) return 1;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection += 1;
  const union = new Set([...left, ...right]).size;
  return union ? intersection / union : 0;
}
