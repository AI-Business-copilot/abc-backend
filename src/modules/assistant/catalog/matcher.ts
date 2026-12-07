import { periodAllowed } from "./slots";
import type { Intent, Raw } from "./types";

export const normalize = (text: string) =>
  text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/[^a-z0-9%\s]/g, " ").replace(/\s+/g, " ").trim();

const STOP = new Set(["la", "bao", "nhieu", "the", "nao", "cua", "co", "khong", "nhung", "va", "o", "gi", "cho", "toi", "minh", "cac", "mot", "nay", "dang", "ra", "sao", "duoc", "nen", "xem", "hay", "thi", "bi", "tu", "den", "voi", "trong", "tren", "item", "period", "topn", "horizon", "metric", "discount", "days", "roi", "vay", "nhi", "oi", "a", "ha"]);

// Period words fill the period input, so they must not steer which question is meant.
const PERIOD_WORDS = /\b(hom nay|hom qua|tuan (nay|truoc|qua)|thang (nay|truoc|qua)|\d+ ngay( qua| toi| gan day| tiep theo)?)\b/g;
// Asking about the future is what tells a forecast from a report of the past, so it stays as one word.
const FUTURE_WORDS = /\b((\d+ )?ngay (toi|sap toi|tiep theo)|sap toi)\b/g;
// "Hôm nay thế nào?", "so với hôm qua": asking how today is going, not a period for another question, so it stays as one word.
const TODAY_WORDS = /\bhom nay\b(?=.*\b(the nao|ra sao|sao roi)\b)|\bso voi hom qua\b/g;
const tokens = (text: string) => normalize(text).replace(TODAY_WORDS, " homnay tongquan ").replace(FUTURE_WORDS, " tuonglai ").replace(PERIOD_WORDS, " ").replace(/\b\d+\b/g, " ").split(" ").filter((token) => token && !STOP.has(token));

interface Phrase { intent: string; tokens: string[]; bigrams: Set<string>; weight: number }

const bigramsOf = (list: string[]) => new Set(list.slice(1).map((token, index) => `${list[index]} ${token}`));

/** Every way of asking, flattened: the question templates and the keywords of each intent. */
export function phraseBank(intents: Intent[]) {
  const phrases: Phrase[] = [];
  for (const intent of intents) {
    for (const question of intent.questions) {
      const list = tokens(question.replace(/\{[a-z]+\}/gi, " "));
      phrases.push({ intent: intent.id, tokens: list, bigrams: bigramsOf(list), weight: 1 });
    }
    for (const keyword of intent.keywords ?? []) {
      const list = tokens(keyword);
      phrases.push({ intent: intent.id, tokens: list, bigrams: bigramsOf(list), weight: 0.85 });
    }
    const title = tokens(intent.title);
    phrases.push({ intent: intent.id, tokens: title, bigrams: bigramsOf(title), weight: 0.9 });
  }
  const documents = new Map<string, number>();
  for (const phrase of phrases) for (const token of new Set(phrase.tokens)) documents.set(token, (documents.get(token) ?? 0) + 1);
  const idf = (token: string) => Math.log(1 + phrases.length / (documents.get(token) ?? 0.5));
  return { phrases, idf };
}

export interface Scored { intent: string; score: number }

/** Weighted overlap between the question and each phrase (rarer words count more); the best phrase decides an intent's score. */
export function score(question: string, bank: ReturnType<typeof phraseBank>): Scored[] {
  const query = [...new Set(tokens(question))];
  if (!query.length) return [];
  const queryBigrams = bigramsOf(tokens(question));
  const queryWeight = query.reduce((sum, token) => sum + bank.idf(token), 0);
  const best = new Map<string, number>();
  for (const phrase of bank.phrases) {
    if (!phrase.tokens.length) continue;
    const unique = [...new Set(phrase.tokens)];
    const phraseWeight = unique.reduce((sum, token) => sum + bank.idf(token), 0);
    const shared = unique.filter((token) => query.includes(token));
    if (!shared.length) continue;
    const overlap = shared.reduce((sum, token) => sum + bank.idf(token), 0);
    // A phrase that explains only a small part of the question is not a match.
    if (overlap / queryWeight < 0.4) continue;
    const bigramBonus = [...phrase.bigrams].filter((gram) => queryBigrams.has(gram)).length * 0.04;
    const value = Math.min(1, (overlap / Math.sqrt(queryWeight * phraseWeight) + bigramBonus) * phrase.weight);
    best.set(phrase.intent, Math.max(best.get(phrase.intent) ?? 0, value));
  }
  return [...best.entries()].map(([intent, value]) => ({ intent, score: value })).sort((a, b) => b.score - a.score);
}

const PERIODS: Array<[RegExp, string]> = [
  [/\bhom nay\b/, "today"], [/\bhom qua\b/, "yesterday"], [/\btuan (truoc|qua)\b/, "last_week"], [/\btuan nay\b/, "this_week"],
  [/\bthang (truoc|qua)\b/, "last_month"], [/\bthang nay\b/, "this_month"], [/\b(30 ngay|1 thang)( qua| gan day)?\b/, "last_30_days"], [/\b7 ngay( qua| gan day)?\b/, "last_7_days"],
];

/** Picks the values the question already states (period, how many rows, metric, discount, days); the item is found separately. */
export function extractSlots(question: string, intent: Intent): Raw {
  const text = normalize(question);
  const has = (key: string) => intent.slots.some((slot) => slot.key === key);
  const slots: Raw = {};
  const days = /\b(\d{1,3}) ngay\b/.exec(text);
  const future = /\b\d{1,3} ngay (toi|sap toi|tiep theo)\b/.test(text);
  if (has("period")) {
    const found = PERIODS.find(([pattern, preset]) => pattern.test(text) && !(future && (preset === "last_7_days" || preset === "last_30_days")));
    // A period the question does not offer is left out, so its default applies.
    if (found && periodAllowed(intent.slots.find((slot) => slot.key === "period"), found[1])) slots.period = found[1];
  }
  if (days && (future || !has("period"))) {
    const value = Number(days[1]);
    if (has("horizon") && [7, 14, 28].includes(value)) slots.horizon = value;
    if (has("days")) { const options = intent.slots.find((slot) => slot.key === "days")?.options?.map((option) => Number(option.value)) ?? []; if (options.includes(value)) slots.days = value; }
  }
  if (has("topN")) {
    const top = /\btop (\d{1,2})\b/.exec(text) ?? /\b(\d{1,2}) (ma|san pham|mat hang|loai|nha cung cap|lo)\b/.exec(text);
    if (top) slots.topN = [3, 5, 10, 20].find((option) => option >= Number(top[1])) ?? 20;
  }
  if (has("metric")) {
    if (/\b(loi nhuan|lai|loi)\b/.test(text)) slots.metric = "grossProfit";
    else if (/\b(so luong|bao nhieu cai|luot ban)\b/.test(text)) slots.metric = "unitsSold";
    else if (/\b(doanh thu|doanh so)\b/.test(text)) slots.metric = "netRevenue";
  }
  if (has("discount")) {
    const discount = /(\d{1,2}(?:[.,]\d)?)\s*%/.exec(text) ?? /\bgiam (\d{1,2})\b/.exec(text);
    if (discount) slots.discount = Number(discount[1].replace(",", "."));
  }
  return slots;
}

export type Matched = { status: "matched"; intent: string; slots: Raw; missing: string[]; score: number };
export type Suggested = { status: "suggest"; candidates: Array<{ intent: string; title: string; slots: Raw; missing: string[] }> };
export type NoMatch = { status: "none" };

const MATCH_SCORE = 0.6;
const MARGIN = 0.07;
const SUGGEST_SCORE = 0.28;
const NO_ITEM_FACTOR = 0.8;
const ONE_WORD_SCORE = 0.8;
const ONE_WORD_MARGIN = 0.2;

/** Decides whether the question clearly asks one thing (run it), a few things (let the owner pick) or nothing known. */
export async function matchByRules(question: string, intents: Intent[], findItem: (question: string) => Promise<{ id: string; mention: string } | null>): Promise<Matched | Suggested | NoMatch> {
  // A product named in the question means the owner is asking about that product, so only questions about one product compete.
  const named = await findItem(question);
  const pool = named ? intents.filter((intent) => intent.slots.some((slot) => slot.key === "item")) : intents;
  const words = named ? normalize(question).replace(normalize(named.mention), " ") : question;
  const byId = new Map(intents.map((intent) => [intent.id, intent]));
  const aboutOne = (id: string) => byId.get(id)?.slots.some((slot) => slot.key === "item" && slot.required) ?? false;
  // A question about one product that names none is less likely than a question about the shop that shares its words.
  const ranked = score(words, phraseBank(pool.length ? pool : intents))
    .map((entry) => (named || !aboutOne(entry.intent) ? entry : { ...entry, score: entry.score * NO_ITEM_FACTOR }))
    .sort((a, b) => b.score - a.score)
    .filter((entry) => entry.score >= SUGGEST_SCORE);
  // Only a product's name ("Áo thun thế nào?"): the first question about one product answers it.
  if (named && pool.length && !tokens(words).length) {
    const intent = pool[0];
    return { status: "matched", intent: intent.id, slots: { ...extractSlots(question, intent), item: named.id }, missing: [], score: 1 };
  }
  if (!ranked.length) return { status: "none" };
  const build = async (id: string) => {
    const intent = byId.get(id)!;
    const slots = extractSlots(question, intent);
    if (named && intent.slots.some((slot) => slot.key === "item")) slots.item = named.id;
    const missing = intent.slots.filter((slot) => slot.required && slots[slot.key] === undefined).map((slot) => slot.key);
    return { intent, slots, missing };
  };
  const [first, second] = ranked;
  const enoughWords = new Set(tokens(words)).size >= 2;
  // One word can be enough when it clearly names one question ("lãi?", "cảnh báo?").
  const clearWord = !enoughWords && first.score >= ONE_WORD_SCORE && (!second || first.score - second.score >= ONE_WORD_MARGIN);
  if ((enoughWords && first.score >= MATCH_SCORE && (!second || first.score - second.score >= MARGIN)) || clearWord) {
    const built = await build(first.intent);
    return { status: "matched", intent: first.intent, slots: built.slots, missing: built.missing, score: first.score };
  }
  const candidates = await Promise.all(ranked.slice(0, 3).map(async (entry) => {
    const built = await build(entry.intent);
    return { intent: entry.intent, title: built.intent.title, slots: built.slots, missing: built.missing };
  }));
  return { status: "suggest", candidates };
}
