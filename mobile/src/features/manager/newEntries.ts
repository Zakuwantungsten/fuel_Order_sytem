/** Entry count of one list, i.e. one combination of search, stations and sort. */
export interface ListCount {
  key: string;
  total: number;
}

/**
 * How many entries the user has seen: everything loaded while they were at the
 * top. While scrolled down it only moves down (entries deleted), never up.
 */
export function nextSeen(seen: ListCount | null, loaded: ListCount, atTop: boolean): ListCount {
  if (atTop || seen?.key !== loaded.key || loaded.total < seen.total) return loaded;
  return seen;
}

/** True only when this same list has gained entries the user has not seen. */
export function hasNewEntries(seen: ListCount | null, loaded: ListCount, onServer: ListCount | null): boolean {
  if (seen?.key !== loaded.key) return false;
  const latest = onServer?.key === loaded.key ? Math.max(loaded.total, onServer.total) : loaded.total;
  return latest > seen.total;
}
