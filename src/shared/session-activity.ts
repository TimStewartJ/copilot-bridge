export function maxIsoTime(...values: Array<string | null | undefined>): string | undefined {
  let latest: { value: string; time: number } | undefined;
  for (const value of values) {
    if (!value) continue;
    const time = Date.parse(value);
    if (!Number.isFinite(time)) continue;
    if (!latest || time > latest.time) latest = { value, time };
  }
  return latest?.value;
}

type RecordedActivity = { lastActivityAt?: string; lastVisibleActivityAt?: string; lastAttentionAt?: string };

/** What unread checks compare with the read time; undefined when a chat has nothing to read. */
export function getUnreadActivityTime(session: RecordedActivity): string | undefined {
  return session.lastActivityAt ?? maxIsoTime(session.lastVisibleActivityAt, session.lastAttentionAt);
}
