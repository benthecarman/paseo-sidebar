import type { GitHubTarget } from "../shared/metadata";

/**
 * Runs an async worker across `items` with at most `limit` concurrent invocations.
 */
export async function runBounded<T>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const runWorker = async () => {
    while (index < items.length) {
      const current = items[index++]!;
      await worker(current);
    }
  };
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}

/**
 * Inserts or refreshes an entry in an LRU-ordered `Map`, evicting oldest keys
 * whenever `map.size` exceeds `maxEntries`.
 */
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Inserts or refreshes an entry in a TTL-aware LRU `Map`, purging expired
 * entries first before falling back to oldest-first eviction.
 */
export function setBoundedTimedMapEntry<K, V extends { readonly resolvedAtMs: number }>(
  map: Map<K, V>,
  key: K,
  value: V,
  nowMs: number,
  ttlMs: number,
  maxEntries: number,
): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= maxEntries) return;
  for (const [k, entry] of map) {
    if (nowMs - entry.resolvedAtMs >= ttlMs) {
      map.delete(k);
    }
  }
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Canonical per-host target key (`pr:owner/repo#123` or `issue:owner/repo#45`).
 */
export function gitHubTargetKey(target: GitHubTarget): string {
  return `${target.kind}:${target.owner.toLowerCase()}/${target.repo.toLowerCase()}#${target.number}`;
}

/**
 * Host-qualified PR key (`host:owner/repo#123`) used for cross-host caches.
 */
export function prMergeCacheKey(
  target: Pick<GitHubTarget, "host" | "owner" | "repo" | "number">,
): string {
  return `${target.host.toLowerCase()}:${target.owner.toLowerCase()}/${target.repo.toLowerCase()}#${target.number}`;
}
