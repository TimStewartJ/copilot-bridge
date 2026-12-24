export interface SearchTerm {
  text: string;
  /** Written in quotes: the words must appear together, in this order. */
  quoted: boolean;
}

const STOP_WORDS = new Set((
  "a an and are about as at be by can could did do does for from had has have how i in is it me my of on or our "
  + "should so that the then there this to was we were what when where which who why will with would you your"
).split(" "));

const MIN_STEM_LENGTH = 4;
/** How much of a word its other forms must share, so "station" does not mark "statue". */
const MIN_SHARED_PART = 0.6;

/** The words and quoted phrases of a query, in order. */
export function splitSearchTerms(query: string): SearchTerm[] {
  const terms: SearchTerm[] = [];
  for (const match of query.matchAll(/"([^"]+)"|(\S+)/g)) {
    const text = (match[1] ?? match[2] ?? "").trim();
    if (text) terms.push({ text, quoted: match[1] !== undefined });
  }
  return terms;
}

/** Terms that say what is being looked for: no bare punctuation, no filler unless that is all. */
export function meaningfulSearchTerms(query: string): SearchTerm[] {
  const seen = new Set<string>();
  const terms = splitSearchTerms(query).filter(({ text, quoted }) => {
    const key = `${quoted}:${text.toLowerCase()}`;
    if (!/[\p{L}\p{N}]/u.test(text) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const specific = terms.filter(({ text, quoted }) => quoted || !STOP_WORDS.has(text.toLowerCase()));
  return specific.length > 0 ? specific : terms;
}

export interface TextRange {
  start: number;
  end: number;
}

/** Where `term` is in `text`, else words with another ending ("deploys" for "deployed"). */
export function findTermRanges(text: string, term: string): TextRange[] {
  const lowerText = text.toLocaleLowerCase();
  const lowerTerm = term.toLocaleLowerCase();
  const ranges: TextRange[] = [];
  if (!lowerTerm) return ranges;
  for (let start = lowerText.indexOf(lowerTerm); start >= 0; start = lowerText.indexOf(lowerTerm, start + lowerTerm.length)) {
    ranges.push({ start, end: start + lowerTerm.length });
  }
  if (ranges.length > 0 || !/^\p{L}+$/u.test(lowerTerm)) return ranges;
  const shortest = Math.max(MIN_STEM_LENGTH, Math.ceil(lowerTerm.length * MIN_SHARED_PART));
  for (let length = lowerTerm.length - 1; length >= shortest; length -= 1) {
    const words = new RegExp(`(?<!\\p{L})${lowerTerm.slice(0, length)}\\p{L}*`, "gu");
    for (const match of lowerText.matchAll(words)) ranges.push({ start: match.index, end: match.index + match[0].length });
    if (ranges.length > 0) return ranges;
  }
  return ranges;
}
