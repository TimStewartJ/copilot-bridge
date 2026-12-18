/** Contiguous slice of text marked as matching or non-matching a search query. */
export interface HighlightSpan {
  text: string;
  match: boolean;
}

/** Split a raw filter string into lowercase whitespace-delimited search terms. */
export function parseTaskSearchTerms(query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  return trimmed ? trimmed.split(/\s+/) : [];
}

/** Return true when every search term appears in the combined task fields. */
export function matchesTaskSearch(terms: readonly string[], fields: readonly string[]): boolean {
  if (terms.length === 0) return true;
  const haystack = fields.join(" ").toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/** Partition text into matching and non-matching spans for case-insensitive search terms. */
export function splitHighlightSpans(text: string, terms: readonly string[]): HighlightSpan[] {
  if (!text || terms.length === 0) return [{ text, match: false }];
  const lower = text.toLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const term of terms) {
    if (!term) continue;
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(term, from);
      if (idx === -1) break;
      ranges.push([idx, idx + term.length]);
      from = idx + 1;
    }
  }
  if (ranges.length === 0) return [{ text, match: false }];
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const [start, end] = ranges[i];
    const last = merged[merged.length - 1];
    if (start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  const spans: HighlightSpan[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) spans.push({ text: text.slice(cursor, start), match: false });
    spans.push({ text: text.slice(start, end), match: true });
    cursor = end;
  }
  if (cursor < text.length) spans.push({ text: text.slice(cursor), match: false });
  return spans;
}

/** Resolve which selectable task is currently armed for Enter confirmation. */
export function resolveActiveTaskId(
  selectableIds: readonly string[],
  preferredId: string | null,
  autoSelectFirst: boolean,
): string | null {
  if (selectableIds.length === 0) return null;
  if (preferredId !== null && selectableIds.includes(preferredId)) return preferredId;
  return autoSelectFirst ? selectableIds[0] : null;
}

/** Step forward (+1) or backward (-1) across selectable tasks with wraparound. */
export function stepActiveTaskId(
  selectableIds: readonly string[],
  currentId: string | null,
  direction: 1 | -1,
): string | null {
  if (selectableIds.length === 0) return null;
  const index = currentId === null ? -1 : selectableIds.indexOf(currentId);
  if (index === -1) {
    return direction === 1 ? selectableIds[0] : selectableIds[selectableIds.length - 1];
  }
  return selectableIds[(index + direction + selectableIds.length) % selectableIds.length];
}

/** True while an IME composition key should not trigger picker navigation or selection. */
export function isPickerCompositionKey(
  event: { key?: string; keyCode?: number; nativeEvent?: { isComposing?: boolean } },
  composing: boolean,
): boolean {
  return composing
    || Boolean(event.nativeEvent?.isComposing)
    || event.keyCode === 229
    || event.key === "Process"
    || event.key === "Unidentified";
}

/** Scroll only the picker list container so the active row stays clear of sticky headers. */
export function scrollRowIntoListView(
  list: HTMLElement | null,
  row: HTMLElement | null,
  stickyTopPx = 0,
): void {
  if (!list || !row) return;
  if (typeof list.getBoundingClientRect !== "function" || typeof row.getBoundingClientRect !== "function") return;
  const listRect = list.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  if (!listRect || !rowRect || listRect.height <= 0 || rowRect.height <= 0) return;
  const topBound = listRect.top + stickyTopPx;
  if (rowRect.top < topBound) {
    list.scrollTop = Math.max(0, list.scrollTop - (topBound - rowRect.top));
  } else if (rowRect.bottom > listRect.bottom) {
    list.scrollTop += rowRect.bottom - listRect.bottom;
  }
}
