import type { Decision, OrgGraph, Person, WorkItem } from './types.js';
import { getIndex } from './graph-index.js';
import { normalize, tokens, typoBudget, editDistance, inflectionalMatch } from './text.js';

/**
 * The fuzzy entity layer of the in-house NLU: turns a natural-language
 * question into the person, epic or decision it names — tolerating typos,
 * word reordering and partial names — while staying deterministic and
 * honest:
 *
 *  - every lane has a fixed score and candidates are ranked by (score desc,
 *    id asc), so the same question over the same graph always picks the same
 *    entity regardless of record order (the e2e determinism stage asserts it);
 *  - two candidates within `AMBIGUITY_MARGIN` of each other are reported as
 *    ambiguous instead of guessed ("Sam" with Sam Chen and Samir Gupta);
 *  - weak single-word lanes only fire when the word is distinctive in the
 *    graph AND the question carries a domain word ("trace the auth epic"),
 *    so "tell me about the auth service runbook" matches nobody.
 */

export interface ScoredCandidate<T> {
  item: T;
  score: number;
}

/** Top candidates closer than this are treated as ambiguous. */
export const AMBIGUITY_MARGIN = 0.1;

/** Candidates must score at least this to be considered at all. */
const MIN_SCORE = 0.55;

/* ------------------------------------------------------------------ *
 * The shared matcher index: the token structures every question needs —
 * name-token holders for people, title tokens and distinctive-token sets
 * for epics and decisions — computed once per graph and reused, exactly
 * like the engine's GraphIndex. Before this cache, every question
 * re-tokenized every record title and re-counted distinctiveness across
 * all of them; on a 250-epic org that was the bulk of the per-question
 * matcher cost. Graphs are immutable by contract, so the cached structures
 * can never drift from the data.
 * ------------------------------------------------------------------ */

interface RecordTokens {
  id: string;
  titleTokens: string[];
  titleLower: string;
}

interface MatcherIndex {
  /** Each person-name content token -> the people sharing it (distinctiveness). */
  personTokenHolders: Map<string, Set<Person>>;
  /** Per-person name tokens and lowercased id, precomputed once: matchPerson
   *  used to re-tokenize every person's name on every question (normalize +
   *  split + stop-word filter per person per question) in the hottest NLU
   *  lane. Order follows graph.people, so matchPerson can walk pairs. */
  personProfiles: { person: Person; nameTokens: string[]; idWord: string }[];
  epicRecords: RecordTokens[];
  epicDistinctive: Set<string>[];
  decisionRecords: RecordTokens[];
  decisionDistinctive: Set<string>[];
}

const MATCHER_CACHE = new WeakMap<OrgGraph, MatcherIndex>();

function buildMatcherIndex(graph: OrgGraph): MatcherIndex {
  const personTokenHolders = new Map<string, Set<Person>>();
  const personProfiles: { person: Person; nameTokens: string[]; idWord: string }[] = [];
  for (const person of graph.people) {
    const nameTokens = personNameTokens(person);
    personProfiles.push({ person, nameTokens, idWord: person.id.toLowerCase() });
    for (const token of nameTokens) {
      const holders = personTokenHolders.get(token) ?? new Set<Person>();
      holders.add(person);
      personTokenHolders.set(token, holders);
    }
  }

  const epicRecords = getIndex(graph).epics.map((epic) => ({
    id: epic.ref.id,
    titleTokens: titleTokens(epic.ref.title),
    titleLower: normalize(epic.ref.title),
  }));
  const decisionRecords = graph.decisions.map((decision: Decision) => ({
    id: decision.ref.id,
    titleTokens: titleTokens(decision.ref.title),
    titleLower: normalize(decision.ref.title.replace(/^decision:\s*/i, '')),
  }));

  return {
    personTokenHolders,
    personProfiles,
    epicRecords,
    epicDistinctive: distinctiveTokens(epicRecords.map((r) => r.titleTokens)),
    decisionRecords,
    decisionDistinctive: distinctiveTokens(decisionRecords.map((r) => r.titleTokens)),
  };
}

function getMatcherIndex(graph: OrgGraph): MatcherIndex {
  const cached = MATCHER_CACHE.get(graph);
  if (cached) return cached;
  const index = buildMatcherIndex(graph);
  MATCHER_CACHE.set(graph, index);
  return index;
}

function rank<T>(
  candidates: ScoredCandidate<T>[],
  keyOf: (item: T) => string,
): ScoredCandidate<T>[] {
  return candidates
    .filter((c) => c.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score || keyOf(a.item).localeCompare(keyOf(b.item)));
}

/** The leader plus everyone tied within the ambiguity margin. */
function tiedLeaders<T>(ranked: ScoredCandidate<T>[]): ScoredCandidate<T>[] {
  const top = ranked[0]!.score;
  return ranked.filter((c) => top - c.score <= AMBIGUITY_MARGIN);
}

/**
 * Dash-preserving words of a question, lowercased: record ids like "PAY-1"
 * and "acc-12" survive here (the content tokenizer would split them).
 */
function rawWords(question: string): string[] {
  return question
    .split(/[^A-Za-z0-9-]+/)
    .filter((w) => w.length > 0)
    .map((w) => w.toLowerCase());
}

/**
 * Word-boundary containment: `needle` appears in `lower` as a whole word
 * (or several), never as the inside of a longer word. The full-name and
 * full-title lanes (0.95) must not fire from substrings: a person named
 * "Sam" once matched inside "at the same time", and an epic titled
 * "Payments" inside "the payments service is slow", because plain
 * includes() has no edges. A boundary is the string start/end or a
 * non-alphanumeric neighbour; the dash counts as a boundary both ways
 * ("same" still does not match, "PAY-1" still does when matched whole).
 */
function containsAsWord(lower: string, needle: string): boolean {
  if (needle.length === 0) return false;
  let at = lower.indexOf(needle);
  while (at !== -1) {
    const before = at > 0 && /[A-Za-z0-9]/.test(lower.charAt(at - 1));
    const after = at + needle.length < lower.length && /[A-Za-z0-9]/.test(lower.charAt(at + needle.length));
    if (!before && !after) return true;
    at = lower.indexOf(needle, at + 1);
  }
  return false;
}

/**
 * Prefix containment, DIRECTIONAL: a short query fragment may extend into
 * a longer name ("sam" -> "samir", "alx" -> "alex", "pri" -> "priya"),
 * and a name of at least 4 characters may be extended by a longer query
 * word ("alexandra" -> "alex"). But a 3-character name never absorbs a
 * longer word that starts with it: "same" and "sample" are different
 * words than Sam, not truncations of it — "at the same time" once matched
 * Sam Chen through the symmetric prefix lane and produced a phantom
 * person-risk answer. The fragment direction is enough for real traffic:
 * nobody types "samuel" meaning a recorded "Sam Chen".
 */
function prefixMatch(word: string, candidate: string): boolean {
  if (candidate.startsWith(word) && word.length >= 3) return true;
  if (word.startsWith(candidate) && candidate.length >= 4) return true;
  return false;
}

/**
 * Name-token equality: exact, inflectional (singular/plural), prefix, or
 * within the typo budget — with one exception: a 3-character query token
 * may sit 1 edit from a longer name token ("alx" -> "alex").
 * Three-character words get no general fuzzy budget ("sam" vs "sat" are
 * different words), but a 3-letter fragment next to a 4+ letter name is
 * almost always a truncated or mistyped name.
 *
 * The inflectional lane (text.ts `inflectionalMatch`) is what lets
 * "the retry mechanism" anchor the "queue vs cron for retries" decision:
 * "retry" -> "retries" is a y->ies plural, three edits apart — beyond every
 * typo budget — yet the same word to any reader.
 */
function nameTokenMatches(word: string, candidate: string): boolean {
  if (word === candidate) return true;
  if (inflectionalMatch(word, candidate)) return true;
  if (prefixMatch(word, candidate)) return true;
  const shortFragment = word.length === 3 && candidate.length >= 4 ? 1 : 0;
  const budget = Math.max(Math.min(typoBudget(word), typoBudget(candidate)), shortFragment);
  if (budget === 0) return false;
  return editDistance(word, candidate, budget) <= budget;
}

/* ------------------------------------------------------------------ *
 * People
 * ------------------------------------------------------------------ */

export interface PersonMatch {
  person?: Person;
  /** All people the mention could mean; set when person is undefined. */
  ambiguous?: Person[];
  /** A name-like word is present but matched nobody (typo, empty graph). */
  unmatchedMention?: string;
}

/** Lowercased content tokens of a person's name, e.g. "Alex Rivera" -> alex, rivera. */
function personNameTokens(person: Person): string[] {
  return tokens(person.name);
}

/**
 * Match a person mentioned in a question. Lanes, strongest first (a person
 * can hit several lanes; the best one wins):
 *  1.00 the whole question is the person id;
 *  0.95 the full name appears in the question;
 *  0.90+ every name token appears (typo-tolerant, any order) — "rivera alex";
 *  0.80 the id appears as a bare word ("about alex") — above the single-token
 *        lanes but below full-name evidence, so a first-name-plus-someone-
 *        else's-surname question stays ambiguous instead of silently winning;
 *  0.75 one distinctive name token — "rivera", "priya" — when unique;
 *  0.60 any single name token when only one person matches it.
 */
export function matchPerson(graph: OrgGraph, question: string): PersonMatch {
  const q = question.trim();
  const lower = normalize(q);
  const qTokens = tokens(q);
  const words = new Set(rawWords(q));

  const index = getMatcherIndex(graph);
  // Uniqueness of each name token across people, for the distinctive lane.
  const tokenHolders = index.personTokenHolders;

  const scored: ScoredCandidate<Person>[] = [];
  for (const { person, nameTokens, idWord } of getMatcherIndex(graph).personProfiles) {
    if (q === person.id) {
      scored.push({ item: person, score: 1 });
      continue;
    }
    let score = 0;

    // 0.95 requires the full name as whole word(s): "Sam" must not match
    // inside "at the same time" — the same phantom-person class the
    // directional prefix lane already fixed for itself.
    if (containsAsWord(lower, normalize(person.name))) score = 0.95;
    else {
      if (words.has(idWord) && idWord.length >= 3) score = 0.8;
      const matched = nameTokens.filter((t) => qTokens.some((w) => nameTokenMatches(w, t)));
      const allMatched = nameTokens.length > 0 && matched.length === nameTokens.length;
      if (allMatched) {
        const exact = nameTokens.filter((t) => qTokens.includes(t)).length;
        score = Math.max(score, 0.9 + 0.02 * Math.min(exact, 2));
      } else if (matched.length > 0) {
        // Single-token lanes: distinctive when unique, weak otherwise.
        const distinctive = matched.some((t) => tokenHolders.get(t)?.size === 1);
        score = Math.max(score, distinctive ? 0.75 : 0.6);
      }
    }

    if (score > 0) scored.push({ item: person, score });
  }

  const ranked = rank(scored, (p) => p.id);
  if (ranked.length === 0) return unmatchedPersonMention(question);
  const leaders = tiedLeaders(ranked);
  if (leaders.length > 1) return { ambiguous: leaders.map((c) => c.item) };
  return { person: ranked[0]!.item };
}

/**
 * A name-like mention that matched nobody: a capitalized word that is not
 * the first word (usually just the sentence start) and not a record key like
 * PAY-1. Reported so the engine says "no such person" instead of silently
 * answering a different question.
 *
 * The first word IS scanned when it is not a question word, article or
 * common auxiliary: "Zed's risk profile?" leads with the unknown name
 * itself, and skipping the first token unconditionally let it fall
 * through to the free-question arbitration (which answered a ranking of
 * the whole org instead of refusing). Grammar words are whitelisted
 * because they legitimately open a sentence about somebody else:
 * "What breaks if Mars leaves?" flags Mars, not "What".
 */
const SENTENCE_START_GRAMMAR = new Set([
  'what', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how',
  'which', 'the', 'a', 'an', 'is', 'are', 'was', 'were', 'does', 'do',
  'did', 'can', 'could', 'should', 'would', 'will', 'shall', 'may', 'have',
  'has', 'had', 'in', 'on', 'at', 'for', 'about', 'list', 'show', 'give',
  'tell', 'get', 'find', 'trace', 'rank',
]);

function unmatchedPersonMention(question: string): PersonMatch {
  const raw = question.split(/\s+/);
  for (const [i, token] of raw.entries()) {
    const word = token.replace(/[^A-Za-z'-]/g, '');
    if (/^[A-Z][a-z']{2,}$/.test(word)) {
      if (i === 0 && SENTENCE_START_GRAMMAR.has(word.toLowerCase())) continue;
      return { unmatchedMention: word };
    }
  }
  return {};
}

/* ------------------------------------------------------------------ *
 * Epics and decisions (title-carrying records)
 * ------------------------------------------------------------------ */

/** Words that anchor a question to the epic domain. */
const EPIC_DOMAIN_WORDS = new Set([
  'epic', 'lineage', 'trace', 'behind', 'impact', 'breaks', 'changes',
  'cancel', 'descoped', 'risks', 'risk', 'work',
]);
/**
 * Phrase signals that anchor a question to the epic domain when no single
 * content token does: "who is the payments single point of failure?" has no
 * "epic" word, yet the scoped ranking phrase clearly asks for that epic's
 * blast radius, so the distinctive title token ("payments") may anchor.
 * "bottleneck" is the same shape ("who is the payments bottleneck?") —
 * session 9 already treats it as impact wording on a named epic. Like the
 * decision phrases, these are tested against the raw question because the
 * signal spans several words the tokenizer would scatter.
 */
const EPIC_DOMAIN_PHRASES: RegExp[] = [
  /\bsingle\s+points?\s+of\s+failure\b/i,
  /\bbottlenecks?\b/i,
  // "backbone" (session 12) is the same shape: "who is the payments
  // backbone?" asks for that epic's blast radius, so the distinctive token
  // ("payments") may anchor. "who is the team's backbone?" carries no epic
  // token and stays the people ranking.
  /\bbackbones?\b/i,
  // "weak spot" and "lynchpin" (session 13) complete the scoped-risk-idiom
  // family: "who is the payments weak spot?" and "who is the payments
  // lynchpin?" anchor that epic's blast radius like bottleneck/SPOF, while
  // the unscoped forms stay the people ranking.
  /\bweak\s+spots?\b/i,
  /\bl(?:in|yn)chpins?\b/i,
  // Session 21: the scoped authority shapes — "who has the final say on
  // the auth design?", "who owns the payments architecture?", "who guards
  // the payments kingdom?", "who is the keeper of the auth flame?", "who
  // is the memory of the payments team?" — anchor that epic's blast
  // radius exactly like bottleneck/SPOF: the distinctive title token
  // ("auth", "payments") may fire because the authority phrase carries
  // the domain. The unscoped forms ("who has the final say?", "who owns
  // the architecture?") carry no epic token and stay the people ranking.
  /\bfinal\s+says?\s+on\b/i,
  // The owns-lane requires a possessive domain token between the verb and
  // the head noun, the head noun at the question's end ("owns the
  // payments architecture?") — the bare "who owns that service?" is
  // ordinary running text (the session-17 boundary), and "who owns the
  // auth service runbook?" is an org question about a page: a trailing
  // noun after the head noun disqualifies the phrase.
  /\bowns?\s+(?:the|our|this)\s+[a-z]+\s+(?:architecture|design|system|code|domain)\s*\??\s*$/i,
  /\bguards?\s+(?:the\s+)?[a-z]+\s+kingdom\b/i,
  /\bkeepers?\s+of\s+(?:the\s+)?[a-z]+(?:\s+[a-z]+)?\s+flame\b/i,
  /\bmemory\s+of\s+the\b/i,
  /\bdomain\s+experts?\s+(?:on|for|of)\b/i,
  /\bsubject[- ]matter\s+experts?\s+(?:on|for|of)\b/i,
  /\bsmes?\s+(?:for|on)\b/i,
  /\bpower\s+users?\s+(?:of\b|on\s+(?:the\s+)?[a-z])/i,
  /\b[a-z]+\s+power\s+users?\b/i,
];
/** Words that anchor a question to the decision domain. */
const DECISION_DOMAIN_WORDS = new Set([
  'decision', 'decisions', 'adr', 'status', 'trace', 'impact', 'breaks',
  'changes', 'supersede', 'superseded', 'superseding', 'reverse', 'reversed',
  'cancel', 'approved', 'approval',
]);

/**
 * Phrase signals that anchor a question to the decision domain when no
 * single content token does: "what did we decide on retries?" has no
 * decision noun, but the decide-verb carries the domain just as strongly
 * (it only ever introduces decision talk). "move away from" is the same:
 * asking why the team abandoned an approach asks about the recorded
 * decision behind it. Phrase-tested against the raw question, because the
 * signal spans several words the tokenizer would scatter.
 */
const DECISION_DOMAIN_PHRASES: RegExp[] = [
  /\bdecid(?:e|es|ed|ing)\b/i,
  /\bmade\s+the\s+call\b/i,
  /\bmov(?:e|es|ed|ing)\s+away\s+from\b/i,
];

/** Content tokens of a record title, with noise ("Decision:") removed. */
export function titleTokens(title: string): string[] {
  return tokens(title.replace(/^decision:\s*/i, ''));
}

interface RecordScorerInput {
  /** Lowercased question. */
  lower: string;
  /** Question content tokens. */
  qTokens: string[];
  /** Dash-preserving lowercased question words, for id matching. */
  words: Set<string>;
  /** The record id (issue key), lowercased. */
  idLower: string;
  /** Title content tokens of the candidate. */
  titleTokens: string[];
  /** The full title, lowercased, "Decision:" prefix removed. */
  titleLower: string;
  /** Tokens unique to this record among its siblings. */
  distinctive: Set<string>;
  /** Domain words present in the question. */
  hasDomainWord: boolean;
}

/**
 * Shared lane scoring for titled records (epics, decisions):
 *  1.00 the record key appears verbatim (any case: "PAY-1", "pay-1");
 *  0.95 the full title appears in the question;
 *  0.88 every title token appears, typo-tolerant, any order
 *        ("reliability payments", "payments reliablity");
 *  0.75 one distinctive title token ("idempotency", "payments") and the
 *        question carries a domain word ("trace the auth epic"). A
 *        distinctive token WITHOUT a domain word matches nothing: "the
 *        payments service" is not an epic question.
 */
function scoreRecord(input: RecordScorerInput): number {
  const { words, idLower, lower, qTokens, titleTokens, titleLower, distinctive, hasDomainWord } = input;
  if (words.has(idLower)) return 1;
  // 0.95 requires the full title as whole word(s): an epic titled
  // "Payments" is not the same word as "payments" inside "the payments
  // service is slow" — substring containment produced phantom epic
  // answers there.
  if (titleLower.length >= 3 && containsAsWord(lower, titleLower)) return 0.95;

  const matched = titleTokens.filter((t) => qTokens.some((w) => nameTokenMatches(w, t)));
  if (titleTokens.length > 0 && matched.length === titleTokens.length) return 0.88;
  // A single distinctive title token only carries the question when it is
  // substantial (>= 4 chars): "auth" anchors an epic, but "key" (from
  // "idempotency key scope") must not make every "key decision" question
  // match that record.
  const anchor = matched.find((t) => distinctive.has(t) && t.length >= 4);
  if (hasDomainWord && anchor) return 0.75;
  return 0;
}

/** For each record, the title tokens no sibling record shares. */
function distinctiveTokens(titleTokenLists: string[][]): Set<string>[] {
  const count = new Map<string, number>();
  for (const ts of titleTokenLists) {
    for (const t of new Set(ts)) count.set(t, (count.get(t) ?? 0) + 1);
  }
  return titleTokenLists.map((ts) => {
    const set = new Set<string>();
    for (const t of new Set(ts)) if (count.get(t) === 1) set.add(t);
    return set;
  });
}

export interface EpicMatch {
  epicId?: string;
  ambiguous?: boolean;
}

export interface RecordMatchOptions {
  /**
   * Treat the input as a direct reference rather than a natural-language
   * question: the distinctive-token lane then fires without a domain word.
   * Tool arguments (MCP resolvers) want this; prose questions do not —
   * "the payments service" must not match the Payments epic, but a tool
   * argument "payments" clearly means it.
   */
  assumeDomain?: boolean;
}

export function matchEpic(graph: OrgGraph, question: string, options: RecordMatchOptions = {}): EpicMatch {
  const q = question.trim();
  const lower = normalize(q);
  const qTokens = tokens(q);
  const words = new Set(rawWords(q));
  const hasDomainWord =
    options.assumeDomain === true ||
    qTokens.some((t) => EPIC_DOMAIN_WORDS.has(t)) ||
    EPIC_DOMAIN_PHRASES.some((re) => re.test(q));

  const matcherIndex = getMatcherIndex(graph);
  const records = matcherIndex.epicRecords;
  const distinctive = matcherIndex.epicDistinctive;

  const scored: ScoredCandidate<string>[] = [];
  records.forEach((record, i) => {
    const score = scoreRecord({
      lower,
      qTokens,
      words,
      idLower: record.id.toLowerCase(),
      titleTokens: record.titleTokens,
      titleLower: record.titleLower,
      distinctive: distinctive[i]!,
      hasDomainWord,
    });
    if (score > 0) scored.push({ item: record.id, score });
  });

  const ranked = rank(scored, (id) => id);
  if (ranked.length === 0) return {};
  if (tiedLeaders(ranked).length > 1) return { ambiguous: true };
  return { epicId: ranked[0]!.item };
}

export interface DecisionMatch {
  decisionId?: string;
  ambiguous?: boolean;
}

export function matchDecision(graph: OrgGraph, question: string, options: RecordMatchOptions = {}): DecisionMatch {
  const q = question.trim();
  const lower = normalize(q);
  const qTokens = tokens(q);
  const words = new Set(rawWords(q));
  const hasDomainWord =
    options.assumeDomain === true ||
    qTokens.some((t) => DECISION_DOMAIN_WORDS.has(t)) ||
    DECISION_DOMAIN_PHRASES.some((re) => re.test(q));

  const matcherIndex = getMatcherIndex(graph);
  const records = matcherIndex.decisionRecords;
  const distinctive = matcherIndex.decisionDistinctive;

  const scored: ScoredCandidate<string>[] = [];
  records.forEach((record, i) => {
    const score = scoreRecord({
      lower,
      qTokens,
      words,
      idLower: record.id.toLowerCase(),
      titleTokens: record.titleTokens,
      titleLower: record.titleLower,
      distinctive: distinctive[i]!,
      hasDomainWord,
    });
    if (score > 0) scored.push({ item: record.id, score });
  });

  const ranked = rank(scored, (id) => id);
  if (ranked.length === 0) return {};
  if (tiedLeaders(ranked).length > 1) return { ambiguous: true };
  return { decisionId: ranked[0]!.item };
}

/* ------------------------------------------------------------------ *
 * Resolver API for tool surfaces (MCP, check gate, future connectors)
 * ------------------------------------------------------------------ */

export interface ResolveError extends Error {
  code: 'ambiguous' | 'not-found';
  candidates: string[];
}

const resolveError = (code: ResolveError['code'], message: string, candidates: string[]): ResolveError =>
  Object.assign(new Error(message), { code, candidates });

/** Resolve a person reference for a tool argument: id, name, prefix or close typo. */
export function resolvePerson(graph: OrgGraph, query: string): Person {
  const match = matchPerson(graph, query);
  if (match.person) return match.person;
  const known = graph.people.map((p) => `${p.name} (${p.id})`).join(', ') || 'none';
  if (match.ambiguous) {
    throw resolveError(
      'ambiguous',
      `Multiple people match '${query}': ${match.ambiguous.map((p) => p.name).join(', ')}. Use the exact name or id.`,
      match.ambiguous.map((p) => p.name),
    );
  }
  throw resolveError('not-found', `No person matches '${query}'. Known people: ${known}.`, []);
}

/** Resolve an epic reference for a tool argument: key (any case), title, or distinctive token. */
export function resolveEpic(graph: OrgGraph, query: string): WorkItem {
  const index = getIndex(graph);
  const match = matchEpic(graph, query, { assumeDomain: true });
  if (match.epicId) {
    const epic = index.workById.get(match.epicId);
    if (epic) return epic;
  }
  const known = index.epics.map((e) => e.ref.id).join(', ') || 'none';
  if (match.ambiguous) {
    throw resolveError('ambiguous', `Multiple epics match '${query}'. Known epics: ${known}.`, []);
  }
  throw resolveError('not-found', `No epic matches '${query}'. Known epics: ${known}.`, []);
}

/** Resolve a decision reference for a tool argument: id, title, or distinctive token. */
export function resolveDecisionId(graph: OrgGraph, query: string): string {
  const match = matchDecision(graph, query, { assumeDomain: true });
  if (match.decisionId) return match.decisionId;
  const known = graph.decisions.map((d) => d.ref.id).join(', ') || 'none';
  if (match.ambiguous) {
    throw resolveError('ambiguous', `Multiple decisions match '${query}'. Known decisions: ${known}.`, []);
  }
  throw resolveError('not-found', `No decision matches '${query}'. Known decisions: ${known}.`, []);
}
