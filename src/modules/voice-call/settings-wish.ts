import { MODEL_FLAG_WORDS } from '../../flag-parser.js';
import { CLAUSE_BREAK, normalizeSpeech, notARequestAt } from './check-in-wish.js';
import { nameMatcher } from './group/attribution.js';

const DIGIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];

const EFFORT_LEVELS: Readonly<Record<string, string>> = {
  'extra high': 'xhigh',
  'x high': 'xhigh',
  'ex high': 'xhigh',
  xhigh: 'xhigh',
  maximum: 'max',
  max: 'max',
  medium: 'medium',
  high: 'high',
  low: 'low',
};

/** A model word as it is said: "opus-5-5", "opus55" and "gpt6.1-sol" are words and single digits. */
const spokenTokens = (word: string) => word.toLowerCase().match(/[a-z]+|\d/g) ?? [];

const SPOKEN_MODELS = new Map<string, string>();
for (const word of MODEL_FLAG_WORDS) {
  const key = spokenTokens(word).join(' ');
  if (!SPOKEN_MODELS.has(key)) SPOKEN_MODELS.set(key, word);
}
const FAMILIES = new Set(MODEL_FLAG_WORDS.flatMap((word) => spokenTokens(word).slice(0, 1)));
const SUFFIXES = new Set(
  MODEL_FLAG_WORDS.flatMap((word) => {
    const tokens = spokenTokens(word);
    const firstDigit = tokens.findIndex((t) => /\d/.test(t));
    return firstDigit < 0 ? [] : tokens.slice(firstDigit + 1).filter((t) => /^[a-z]+$/.test(t));
  }),
);

const anyOf = (words: Iterable<string>) => [...words].sort((a, b) => b.length - a.length).join('|');

const ASK_WORDS = '(?:switch|change|move|go|bump|turn|drop|set|put|use|run|try|make it)';
const LEAD_INS = [
  'please',
  'can you',
  'could you',
  'would you',
  'will you',
  "let's",
  'lets',
  'go ahead and',
  'ok',
  'okay',
  'alright',
  'all right',
  'hey',
  'and',
  'then',
  'also',
  'now',
  'i want you to',
  "i'd like you to",
  'i need you to',
];
const FILLER = '(?: (?:it|yourself|over|back|up|down|to|on|at|with|onto|into))*';
const THE = '(?: (?:the|your))?';
const EFFORT_WORD = '(?:effort|reasoning)';
const LEVEL = `(${anyOf(Object.keys(EFFORT_LEVELS))})`;
const MODEL = `(${anyOf(FAMILIES)})((?: \\d)+(?: (?:${anyOf(SUFFIXES)}))?)?`;
const AXES = '(model|effort|settings)(?: and (model|effort))?';
/** "switch to opus at max effort" or "… and use max effort": an effort that rides on the model request before it. */
const EFFORT_AFTER_MODEL = new RegExp(
  `^ (?:and|at|with|on)(?: ${ASK_WORDS}\\b${FILLER})?${THE} ${LEVEL} ${EFFORT_WORD}\\b`,
);

/** At any word start; `readLeadIns` then keeps only the asks that open their clause. */
const AT_WORD = '(?<=(?:^| ))';
const ASK = `${AT_WORD}${ASK_WORDS}\\b`;
const ASKS = {
  levelThenEffort: new RegExp(`${ASK}${FILLER}${THE} ${LEVEL} ${EFFORT_WORD}\\b`, 'g'),
  effortThenLevel: new RegExp(`${ASK}${FILLER}${THE} ${EFFORT_WORD}(?: level)?${FILLER} ${LEVEL}\\b`, 'g'),
  model: new RegExp(`${ASK}${FILLER}${THE}(?: model${FILLER})? ${MODEL}\\b(?: model\\b)?`, 'g'),
  backToDefault: [
    new RegExp(`${ASK}${FILLER}${THE} default ${AXES}\\b`, 'g'),
    new RegExp(`${AT_WORD}reset${THE} ${AXES}\\b`, 'g'),
    new RegExp(`${AT_WORD}(?:${ASK_WORDS} )?(?:(?:the|your) )?${AXES} back to(?: the)? defaults?\\b`, 'g'),
  ],
};

const LEAD_INS_LONGEST_FIRST = [...LEAD_INS].sort((a, b) => b.length - a.length);

/** Whether `words` are lead-ins and names only, and whether a name is among them. */
function readLeadIns(words: string, isName: (word: string) => boolean): { leadInsOnly: boolean; named: boolean } {
  let rest = words.trim();
  let named = false;
  while (rest) {
    const lead = LEAD_INS_LONGEST_FIRST.find((l) => rest === l || rest.startsWith(`${l} `));
    if (lead) {
      rest = rest.slice(lead.length).trimStart();
      continue;
    }
    const word = rest.split(' ', 1)[0];
    if (!isName(word)) return { leadInsOnly: false, named };
    named = true;
    rest = rest.slice(word.length).trimStart();
  }
  return { leadInsOnly: true, named };
}

/** The clause around `at`, the clause before it and the clause after `end`, split at clause breaks. */
function clausesAround(text: string, at: number, end: number) {
  const opens = text.lastIndexOf(CLAUSE_BREAK, at) + 1;
  const before = text.slice(0, Math.max(0, opens - 1));
  const breakAfter = text.indexOf(CLAUSE_BREAK, end);
  const after = breakAfter < 0 ? '' : text.slice(breakAfter + 1);
  return {
    leading: text.slice(opens, at),
    previous: before.slice(before.lastIndexOf(CLAUSE_BREAK) + 1),
    next: after.slice(0, after.includes(CLAUSE_BREAK) ? after.indexOf(CLAUSE_BREAK) : undefined),
  };
}

/** Questions and conditions about a switch, which ask for none: "did you switch to max effort?". */
const NOT_A_SWITCH_IN_CLAUSE =
  /\b(?:did|do|does|are|is|was|were|have you|has it|should we|should i|what if|whether|wonder|if)\b/;

/** A version that may still be arriving: "opus 5" can become "opus 5.5", and "opus five." "opus five five". */
const VERSION_SO_FAR = new RegExp(`(?:\\d|\\b(?:${DIGIT_WORDS.join('|')}))[.,]?\\s*$`, 'i');

/** Speech as the patterns read it: "5.5", "five point five" and "55" are all "5 5". */
function normalize(said: string): string {
  return normalizeSpeech(said.replace(/(\d)[.,](\d)/g, '$1 $2'))
    .replace(new RegExp(`\\b(?:${DIGIT_WORDS.join('|')})\\b`, 'g'), (word) => String(DIGIT_WORDS.indexOf(word)))
    .replace(/(\d) (?:point|dot) (?=\d)/g, '$1 ')
    .replace(/\d{2,}/g, (digits) => digits.split('').join(' '));
}

/** The `-m` value a spoken model names: its own alias when the parser knows one, else words the parser will refuse. */
function modelFlag(family: string, rest: string | undefined): string {
  const tokens = [family, ...(rest ?? '').trim().split(' ').filter(Boolean)];
  const known = SPOKEN_MODELS.get(tokens.join(' '));
  if (known) return known;
  const digits = tokens.filter((t) => /^\d$/.test(t));
  const suffix = tokens.slice(1).find((t) => !/^\d$/.test(t));
  return `${family}${digits.join('.')}${suffix ? `-${suffix}` : ''}`;
}

/** One spoken switch, as the `-m` and `-e` values typed in the thread would carry it; `''` clears. */
export interface SettingsWish {
  model?: string;
  effort?: string;
}

const clearing = (axes: Array<string | undefined>): SettingsWish => {
  const named = new Set(axes.filter(Boolean));
  return {
    ...(named.has('model') || named.has('settings') ? { model: '' } : {}),
    ...(named.has('effort') || named.has('settings') ? { effort: '' } : {}),
  };
};

const flagValue = (value: string) => (value === '' ? "''" : value);

/** The flag text a wish stands for: what typing it in the thread would be. */
export function wishFlags(wish: SettingsWish): string {
  return [
    wish.model === undefined ? null : `-m ${flagValue(wish.model)}`,
    wish.effort === undefined ? null : `-e ${flagValue(wish.effort)}`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** A switch heard on a call, and whether the words around it named the agent. */
export interface HeardSwitch extends SettingsWish {
  named: boolean;
}

/**
 * The model and effort switches a caller asked for in what they have said so far, in order. A switch is an ask that
 * opens its clause, after nothing but lead-ins ("please", "can you", "let's") and the agent's name: "use opus" is one,
 * "we use opus for reviews" is not. It is `named` when the agent's name (as the group call's own matcher hears it) is
 * among those lead-ins, or is a clause of its own just before or after it ("Atlas, use opus", "use opus, Atlas"). An
 * ask is dropped when its clause holds a negation or a question word ("don't", "did", "is", "should we"). Mid-turn, an
 * ask counts once a whole word or a clause break follows it, and a model whose version may still be arriving ("opus
 * 5", "opus five.") waits; `final` says the turn is over and counts one at the very end too. A model the parser has no
 * alias for still comes back, so the parser's refusal is what the caller hears.
 */
export function settingsWishes(said: string, final: boolean, agentName = ''): HeardSwitch[] {
  const text = normalize(final ? said : said.replace(VERSION_SO_FAR, (tail) => tail.replace(/[.,]/, '')));
  const isName = nameMatcher(agentName);
  const found: Array<{ at: number; end: number; askAt: number; wish: SettingsWish }> = [];
  const add = (at: number, end: number, wish: SettingsWish, askAt = at) => found.push({ at, end, askAt, wish });
  for (const pattern of [ASKS.levelThenEffort, ASKS.effortThenLevel])
    for (const m of text.matchAll(pattern)) add(m.index, m.index + m[0].length, { effort: EFFORT_LEVELS[m[1]] });
  for (const m of text.matchAll(ASKS.model)) {
    const end = m.index + m[0].length;
    add(m.index, end, { model: modelFlag(m[1], m[2]) });
    const effort = EFFORT_AFTER_MODEL.exec(text.slice(end));
    if (effort) add(end, end + effort[0].length, { effort: EFFORT_LEVELS[effort[1]] }, m.index);
  }
  for (const pattern of ASKS.backToDefault)
    for (const m of text.matchAll(pattern)) add(m.index, m.index + m[0].length, clearing([m[1], m[2]]));

  const isVocative = (clause: string) => {
    const read = readLeadIns(clause, isName);
    return read.leadInsOnly && read.named;
  };
  const wishes: HeardSwitch[] = [];
  let taken = -1;
  for (const { at, end, askAt, wish } of found.sort((a, b) => a.at - b.at || b.end - a.end)) {
    const { leading, previous, next } = clausesAround(text, askAt, end);
    const opening = readLeadIns(leading, isName);
    if (!opening.leadInsOnly || at < taken) continue;
    taken = end;
    if (notARequestAt(text, askAt, NOT_A_SWITCH_IN_CLAUSE)) continue;
    if (!final && !/^ (?:\||[^ |]+ )/.test(text.slice(end))) continue;
    wishes.push({ ...wish, named: opening.named || isVocative(previous) || isVocative(next) });
  }
  return wishes;
}
