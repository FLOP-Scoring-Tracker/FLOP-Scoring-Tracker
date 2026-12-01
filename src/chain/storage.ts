/** `api.at(hash).query` as the library types it: pallets holding storage entries, none known in advance. */
export type StorageQuery = Record<string, Record<string, unknown>>;

/**
 * The storage entry `pallet.item`, typed as what the caller uses it for. Throws a plain error if the
 * chain does not have it, rather than a "cannot read properties of undefined".
 */
export function storageEntry<T>(query: StorageQuery, pallet: string, item: string): T {
  const entry = query[pallet]?.[item];
  if (entry === undefined) throw new Error(`The chain has no ${pallet}.${item} storage`);
  return entry as T;
}
