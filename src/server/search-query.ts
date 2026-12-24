import { findTermRanges, splitSearchTerms } from "../shared/search-terms.js";

export interface ParsedSearchQuery {
  fts: string;
  keywords: string[];
}

/** anyWord ORs the words so a spoken query missing one still matches, best matches first. */
export function parseSearchQuery(query: string, options: { anyWord?: boolean } = {}): ParsedSearchQuery {
  const keywords = splitSearchTerms(query).map((term) => term.text);
  return {
    keywords,
    fts: keywords
      .map((keyword) => `"${keyword.replaceAll('"', '""')}"`)
      .join(options.anyWord ? " OR " : " "),
  };
}

const SNIPPET_CANDIDATES_PER_KEYWORD = 50;

/** Up to `maxLength` characters around the place that shows the most keywords, else the start. */
export function createPlainSearchSnippet(content: string, keywords: readonly string[], maxLength = 240): string {
  const plain = content.replace(/\s+/g, " ").trim();
  if (plain.length <= maxLength) return plain;

  const lead = Math.floor(maxLength / 3);
  const matches = keywords.map((keyword) => findTermRanges(plain, keyword).map((range) => range.start));
  let center = 0;
  let mostShown = 0;
  for (const position of matches.flatMap((starts) => starts.slice(0, SNIPPET_CANDIDATES_PER_KEYWORD)).sort((a, b) => a - b)) {
    const shown = matches.filter((starts) => starts.some((start) => start >= position && start < position + maxLength - lead)).length;
    if (shown > mostShown) {
      mostShown = shown;
      center = position;
    }
  }
  const start = Math.max(0, Math.min(center - lead, plain.length - maxLength));
  const end = Math.min(plain.length, start + maxLength);
  return `${start > 0 ? "..." : ""}${plain.slice(start, end)}${end < plain.length ? "..." : ""}`;
}
