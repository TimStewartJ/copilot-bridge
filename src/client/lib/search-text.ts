import { stripMarkdownInline } from "../components/docs/docs-model";
import { findTermRanges, meaningfulSearchTerms } from "../../shared/search-terms";

export function getSearchHighlightTerms(query: string): string[] {
  return meaningfulSearchTerms(query).map((term) => term.text);
}

export function textMatchesSearchQuery(text: string, query: string): boolean {
  const terms = getSearchHighlightTerms(query);
  return terms.length > 0 && terms.every((term) => findTermRanges(text, term).length > 0);
}

/** Notes and docs are Markdown; chat excerpts stay literal so code matches are not rewritten. */
export function formatSearchExcerpt(text: string, query = ""): string {
  const plain = stripMarkdownInline(text
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-+*]\s+(?:\[[ xX]\]\s+)?)/gm, "")
    .replace(/```[^\r\n]*\r?\n/g, "")
    .replace(/(?:^|\s)\|(?:\s*:?-+:?\s*\|)+/g, " "));
  const original = text.toLocaleLowerCase();
  const cleaned = plain.toLocaleLowerCase();
  const removesMatch = getSearchHighlightTerms(query).some((term) => {
    const value = term.toLocaleLowerCase();
    return original.includes(value) && !cleaned.includes(value);
  });
  return removesMatch ? text : plain || text;
}
