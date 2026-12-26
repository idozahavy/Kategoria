import { addLearnedWord, getLearnedWords, removeLearnedWord } from './db';
import { letterRuleFailure, normalizeWord, wordKeys } from './game';
import { getPack } from './i18n';
import type { ValidationMode } from './types';
import { ensureWords, getWords } from './words';

/** Per-request timeout for the quick dictionary/entity lookups. */
const LOOKUP_TIMEOUT_MS = 4000;
/** SPARQL is slower than the entity APIs — give it more room before giving up. */
const SPARQL_TIMEOUT_MS = 8000;

/** Wikidata entity search for a word, matching and answering in the given language. */
function wbSearchUrl(search: string, language: string): string {
  return (
    'https://www.wikidata.org/w/api.php?action=wbsearchentities&type=item&limit=5&format=json&origin=*' +
    `&search=${encodeURIComponent(search)}&language=${language}&uselang=${language}`
  );
}

export type WordVerdict =
  | 'valid' // accepted automatically
  | 'invalid' // rejected automatically (wrong letter / empty)
  | 'vote'; // could not decide — ask the group (or auto-accept solo)

export interface WordCheckOptions {
  categoryId: string;
  letter: string;
  language: string;
  mode: ValidationMode;
  /** Playing alone — only the letter rules apply, no lookups or network calls. */
  solo?: boolean;
  /** Allow the Wikidata category-fit check (games can turn it off). */
  wikidata?: boolean;
}

/**
 * Decide a word according to the game's validation mode.
 * Never throws; network failure degrades to 'vote'.
 *
 * `solo`: playing alone there is no one to fool and no one to vote — only the
 * letter (and lone-letter) rules apply, and no lookups or network calls run.
 */
export async function checkWord(word: string, options: WordCheckOptions): Promise<WordVerdict> {
  const { categoryId, letter, language, mode, solo = false, wikidata = true } = options;
  const trimmed = word.trim();
  if (letterRuleFailure(trimmed, letter) !== null) return 'invalid';
  if (solo || mode === 'none') return 'valid';
  if (mode === 'vote') return 'vote';

  const useBundled = mode === 'hybrid' || mode === 'bundled';
  const useDictionary = mode === 'hybrid' || mode === 'dictionary';

  if (useBundled) {
    await ensureWords(language);
    if (inBundledList(trimmed, categoryId, language)) return 'valid';
    if (await inLearnedList(trimmed, categoryId, language)) return 'valid';
  }

  if (useDictionary) {
    if (wikidata && categoryId in WIKIDATA_CLASS) {
      const fit = await inWikidataCategory(trimmed, categoryId, language);
      if (fit === 'fit') {
        void learnWord(language, categoryId, trimmed);
        return 'valid';
      }
      // Wikidata knows types, the existence check below doesn't — a definitive
      // "doesn't fit" goes to the group instead of auto-passing as "exists".
      if (fit === 'nofit') return 'vote';
      // 'error' (offline/slow/unmapped) — fall through to the existence check.
    }
    const known = await inPublicDictionary(trimmed, language);
    // Existence alone says nothing about the category ("banana" is a real word,
    // not an animal) — accept it for this round, but never learn it: only a
    // category-fit hit or a group vote teaches the list.
    if (known === 'known') return 'valid';
    if (known === 'unknown' && mode === 'dictionary') return 'vote';
  }

  return 'vote';
}

/** The review screen waits at most this long per word — the rest go to the group. */
export const CHECK_DEADLINE_MS = 2000;

/**
 * checkWord with a hard deadline: a check still running when it passes
 * resolves to 'vote'. The lookups keep going in the background and warm the
 * caches for the next round. Never throws.
 */
export function checkWordWithin(
  word: string,
  options: WordCheckOptions,
  deadlineMs = CHECK_DEADLINE_MS,
): Promise<WordVerdict> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve('vote');
    }, deadlineMs);
    checkWord(word, options).then(
      (verdict) => {
        clearTimeout(timer);
        resolve(verdict);
      },
      () => {
        clearTimeout(timer);
        resolve('vote');
      },
    );
  });
}

/**
 * Fire-and-forget check for a just-submitted word: warms the word-list,
 * learned-word, and dictionary caches so the review screen resolves instantly.
 */
export function prefetchWordCheck(word: string, options: WordCheckOptions): void {
  // checkWord never throws by contract; the catch is a belt for future edits.
  void checkWord(word, options).catch(() => undefined);
}

/**
 * The key a word is looked up by: spacing, punctuation and accents ignored.
 * Its full form only, although scoring also compares without the article: with
 * the round letter ה, any listed noun plus "the" (הכלב) would pass unseen. The
 * group votes on those.
 */
function listKey(word: string): string {
  return wordKeys(word)[0] ?? '';
}

/** Is the typed word among these list keys? */
function hasWord(keys: Set<string>, word: string): boolean {
  const key = listKey(word);
  return key !== '' && keys.has(key);
}

/**
 * In-memory cache over the persistent learned-words store, one set per
 * lang:category. Holds promises so concurrent callers (review checks all words
 * at once) share one load instead of racing to overwrite each other's set.
 */
const learnedCache = new Map<string, Promise<Set<string>>>();

function learnedSet(language: string, categoryId: string): Promise<Set<string>> {
  const key = `${language}:${categoryId}`;
  let cached = learnedCache.get(key);
  if (!cached) {
    cached = getLearnedWords(language, categoryId).then(
      (words) => new Set(words),
      // storage unavailable — behave as if nothing was learned
      () => new Set<string>(),
    );
    learnedCache.set(key, cached);
  }
  return cached;
}

export async function inLearnedList(
  word: string,
  categoryId: string,
  language: string,
): Promise<boolean> {
  // Keyed per lookup: the list is short, and learning or forgetting changes it.
  const learned = await learnedSet(language, categoryId);
  return hasWord(new Set([...learned].map(listKey)), word);
}

/** Persist a confirmed word (dictionary hit or accepted group vote) for future games. */
export async function learnWord(language: string, categoryId: string, word: string): Promise<void> {
  // Custom categories get a fresh UUID every game — words learned under one
  // could never be looked up again. Only builtin category ids accumulate.
  if (!(categoryId in getPack(language).categoryNames)) return;
  const normalized = normalizeWord(word);
  if (normalized.length < 2) return;
  const set = await learnedSet(language, categoryId);
  if (set.has(normalized)) return;
  set.add(normalized);
  try {
    await addLearnedWord(language, categoryId, normalized);
  } catch {
    // storage unavailable — the in-memory cache still helps this session
  }
}

/** Un-learn a word (bad group vote etc.): drops it from cache and storage. */
export async function forgetWord(
  language: string,
  categoryId: string,
  word: string,
): Promise<void> {
  const normalized = normalizeWord(word);
  const cached = learnedCache.get(`${language}:${categoryId}`);
  if (cached) (await cached).delete(normalized);
  try {
    await removeLearnedWord(language, categoryId, normalized);
  } catch {
    // storage unavailable — the cache removal still applies this session
  }
}

const factCache = new Map<string, string | null>();

/**
 * Wikidata ranks pop culture above the everyday sense ("Elephant" is a White
 * Stripes album before it is an animal). These senses are never what a kid
 * meant by a game word, so they never become a fact.
 */
const MEDIA_SENSES = [
  'album',
  'song',
  'single',
  'film',
  'movie',
  // Any TV/print/art work: descriptions put adjectives between the words
  // ("British television romantic drama series"), so single words, not phrases.
  'television',
  'TV',
  'sitcom',
  'miniseries',
  'drama',
  'comic',
  'magazine',
  'newspaper',
  'painting',
  'poem',
  'video game',
  'band',
  'novel',
  'manga',
  'anime',
  'episode',
  'disambiguation',
  'Wikimedia',
  'EP',
];

/** A kid's "Tiger" or "Rose" is never the surname. */
const PERSON_NAME_SENSES = ['surname', 'family name'];

const FACT_REJECT = new RegExp(
  `\\b(${[...MEDIA_SENSES, ...PERSON_NAME_SENSES].join('|')})\\b`,
  'i',
);

/**
 * Builtin categories whose words never get a fact: for a name, Wikidata only
 * knows "given name" / "surname" or some unrelated place or person.
 */
const NO_FACT_CATEGORIES = new Set(['name']);

export function hasWordFacts(categoryId: string | undefined): boolean {
  return categoryId === undefined || !NO_FACT_CATEGORIES.has(categoryId);
}

/**
 * Descriptions that read like the category, keyed by the builtin ids of
 * `WIKIDATA_CLASS`. English-biased on purpose: these only rank candidates that
 * already passed the reject list, so other languages simply fall back to the
 * first clean hit.
 */
const FACT_HINT: Record<string, RegExp> = {
  animal: /\b(animal|species|genus|mammal|bird|fish|reptile|amphibian|insect|arachnid|breed)\b/i,
  food: /\b(food|dish|dessert|cuisine|snack|meal|edible|beverage|drink|bread|cheese|sauce|fruit|vegetable)\b/i,
  city: /\b(city|town|village|municipality|capital|settlement|commune|borough|county seat)\b/i,
  country: /\b(country|sovereign state|nation|republic|kingdom|federation)\b/i,
  plant: /\b(plant|tree|flower|genus|species|shrub|herb|grass|vegetable|fungus)\b/i,
  profession: /\b(profession|occupation|job|worker|person who|specialist|practitioner)\b/i,
  sport: /\b(sport|game|athletic|olympic|discipline|martial art)\b/i,
  color: /\b(colou?r|shade|hue|pigment|tint)\b/i,
};

/**
 * Editors' notes to each other, pointing at another item by its id:
 * "(for the taxon use Q223044)". Meaningless to a player.
 */
const WIKIDATA_NOTE = /\s*[(（][^()（）]*\bQ\d+\b[^()（）]*[)）]/gu;
const WIKIDATA_ID = /\bQ\d+\b/u;

/**
 * Wikidata descriptions are terse fragments, often with a second clause after
 * a semicolon ("large metal pot for cooking…; hanging or standing"), and read
 * as cut off. Drop editors' notes, keep the first clause and make it a sentence.
 */
export function tidyFact(description: string, language: string): string {
  const clause = (description.replace(WIKIDATA_NOTE, '').split(/[;；؛]/u)[0] ?? '')
    .trim()
    .replace(/[,،:]+$/u, '');
  if (clause === '') return description.trim();
  const sentence = clause.charAt(0).toLocaleUpperCase(language) + clause.slice(1);
  return /[.!?…。]$/u.test(sentence) ? sentence : `${sentence}.`;
}

/**
 * A one-line "did you know" description of the word from Wikidata, in the
 * given language. Never throws; null when nothing kid-worthy is found.
 *
 * `categoryId` (a builtin id) steers which sense of the word is described:
 * media senses are dropped and a description that reads like the category wins
 * over the search engine's own ranking.
 */
export async function wordFact(
  word: string,
  language: string,
  categoryId?: string,
): Promise<string | null> {
  if (!hasWordFacts(categoryId)) return null;
  const w = normalizeWord(word);
  const key = `${language}:${categoryId ?? ''}:${w}`;
  const cached = factCache.get(key);
  if (cached !== undefined) return cached;
  try {
    const res = await fetch(wbSearchUrl(w, language), {
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      search?: {
        description?: string;
        match?: { text?: string };
        display?: { description?: { language?: string } };
      }[];
    };
    const candidates: string[] = [];
    for (const s of data.search ?? []) {
      const description = s.description;
      if (s.match?.text?.toLowerCase() !== w) continue;
      if (typeof description !== 'string' || description === '') continue;
      // Items with no description in `language` come back with a fallback
      // (usually English): "גור" -> "province of Afghanistan".
      const descLanguage = s.display?.description?.language;
      if (descLanguage !== undefined && descLanguage !== language) continue;
      if (FACT_REJECT.test(description)) continue;
      // An item id outside a parenthesized note can't be tidied away.
      if (WIKIDATA_ID.test(description.replace(WIKIDATA_NOTE, ''))) continue;
      candidates.push(description);
    }
    const hint = categoryId === undefined ? undefined : FACT_HINT[categoryId];
    const preferred = hint === undefined ? undefined : candidates.find((d) => hint.test(d));
    const raw = preferred ?? candidates[0];
    const fact = raw === undefined ? null : tidyFact(raw, language);
    factCache.set(key, fact);
    return fact;
  } catch {
    return null;
  }
}

/** Comparison keys of the loaded lists, built on first lookup. */
const bundledKeys = new Map<string, Set<string>>();

/**
 * Lists must be loaded first via ensureWords(); unloaded languages match
 * nothing. As lenient as the same-word rule: "elephant" finds "éléphant",
 * "polar-bear" finds "polar bear", "הכלב" finds "כלב".
 */
export function inBundledList(word: string, categoryId: string, language: string): boolean {
  const list = getWords(language)[categoryId];
  if (!list) return false;
  const key = `${language}:${categoryId}`;
  let keys = bundledKeys.get(key);
  if (!keys) {
    keys = new Set(list.map(listKey));
    bundledKeys.set(key, keys);
  }
  return hasWord(keys, word);
}

/**
 * Wikidata class per builtin category, for the category-fit check.
 * `object` is deliberately unmapped — "physical object" is too broad to help.
 */
const WIKIDATA_CLASS: Record<string, string> = {
  animal: 'Q729',
  food: 'Q2095',
  city: 'Q486972', // human settlement — covers cities, towns, villages
  country: 'Q6256',
  name: 'Q202444', // given name
  plant: 'Q756',
  profession: 'Q28640',
  sport: 'Q349',
  color: 'Q1075',
};

const wikidataCache = new Map<string, 'fit' | 'nofit'>();

/** WDQS throttles bursty anonymous clients — run at most one check at a time. */
let wikidataQueue: Promise<unknown> = Promise.resolve();

/**
 * After a failure (timeout/429), skip Wikidata for a minute instead of letting
 * every queued check burn its full timeout — words fall through to the
 * existence check immediately.
 */
let wikidataDownUntil = 0;
const WIKIDATA_COOLDOWN_MS = 60_000;

/**
 * Resolve a word to Wikidata item ids in the given language. The search API is
 * case-insensitive and knows aliases, but matches prefixes too — keep only
 * results whose matched label/alias is exactly the word.
 */
async function searchWikidataIds(word: string, language: string): Promise<string[]> {
  const res = await fetch(wbSearchUrl(word, language), {
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`wbsearchentities ${String(res.status)}`);
  const data = (await res.json()) as {
    search?: { id: string; match?: { text?: string } }[];
  };
  return (data.search ?? [])
    .filter((s) => s.match?.text?.toLowerCase() === word)
    .map((s) => s.id)
    .filter((id) => /^Q\d+$/.test(id));
}

/**
 * Ask Wikidata whether the word names something of the category's class, in
 * the given language. Two steps: entity search (fast), then one ASK query from
 * the fixed candidate ids walking instance-of/subclass-of plus parent-taxon
 * (animals and plants live in the biology taxonomy, not the ontology).
 * Never throws; timeouts and unmapped categories come back as 'error'.
 */
export async function inWikidataCategory(
  word: string,
  categoryId: string,
  language: string,
): Promise<'fit' | 'nofit' | 'error'> {
  const target = WIKIDATA_CLASS[categoryId];
  if (target === undefined) return 'error';
  const w = normalizeWord(word);
  const key = `${language}:${categoryId}:${w}`;
  const cached = wikidataCache.get(key);
  if (cached) return cached;
  if (Date.now() < wikidataDownUntil) return 'error';
  const run = wikidataQueue.then(async (): Promise<'fit' | 'nofit' | 'error'> => {
    // An identical check queued ahead of us may have already resolved.
    const settled = wikidataCache.get(key);
    if (settled) return settled;
    if (Date.now() < wikidataDownUntil) return 'error';
    try {
      const ids = await searchWikidataIds(w, language);
      if (ids.length === 0) {
        wikidataCache.set(key, 'nofit'); // Wikidata doesn't know the word at all
        return 'nofit';
      }
      const query = `ASK { VALUES ?item { ${ids.map((id) => `wd:${id}`).join(' ')} } ?item (wdt:P31|wdt:P279|wdt:P171)* wd:${target} . }`;
      const res = await fetch(
        `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(query)}`,
        {
          signal: AbortSignal.timeout(SPARQL_TIMEOUT_MS),
          headers: { Accept: 'application/sparql-results+json' },
        },
      );
      if (!res.ok) {
        wikidataDownUntil = Date.now() + WIKIDATA_COOLDOWN_MS;
        return 'error';
      }
      const data = (await res.json()) as { boolean?: boolean };
      const verdict = data.boolean === true ? 'fit' : 'nofit';
      wikidataCache.set(key, verdict);
      return verdict;
    } catch {
      wikidataDownUntil = Date.now() + WIKIDATA_COOLDOWN_MS;
      return 'error';
    }
  });
  // Keep the queue alive after a failed run — the next lookup must still chain.
  wikidataQueue = run.catch(() => undefined);
  return run;
}

/**
 * Holds promises so concurrent checks of one word share a single request;
 * an 'error' verdict is evicted on settle so a later check retries.
 */
const dictCache = new Map<string, Promise<'known' | 'unknown' | 'error'>>();

/**
 * Check word existence in Wiktionary (public dictionary, no key needed).
 * Category fit is NOT verified — only that the word exists in the language.
 */
export function inPublicDictionary(
  word: string,
  language: string,
): Promise<'known' | 'unknown' | 'error'> {
  const key = `${language}:${word.toLowerCase()}`;
  let cached = dictCache.get(key);
  if (!cached) {
    cached = lookupWiktionary(word, language).then((verdict) => {
      if (verdict === 'error') dictCache.delete(key);
      return verdict;
    });
    dictCache.set(key, cached);
  }
  return cached;
}

async function lookupWiktionary(
  word: string,
  language: string,
): Promise<'known' | 'unknown' | 'error'> {
  try {
    const url = `https://${language}.wiktionary.org/w/api.php?action=query&titles=${encodeURIComponent(
      word.toLowerCase(),
    )}&format=json&origin=*`;
    const res = await fetch(url, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (!res.ok) return 'error';
    const data = (await res.json()) as { query?: { pages?: Record<string, { missing?: string }> } };
    const pages = data.query?.pages ?? {};
    const found = Object.entries(pages).some(([id, page]) => id !== '-1' && !('missing' in page));
    return found ? 'known' : 'unknown';
  } catch {
    return 'error';
  }
}
