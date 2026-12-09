// Tags of each vault for #tag autocompletion. The first lookup waits for the vault's tags to load
// (so the very first "#" in a session already gets suggestions); later lookups answer from the
// cache at once while a refresh (after the vault changes) runs in the background.

interface Entry {
  tags: string[] | null;
  loading: Promise<string[]> | null;
}

const cache = new Map<string, Entry>();

type Loader = (vaultId: string) => Promise<string[]>;
// api is imported lazily so this module stays importable without a window (unit tests).
const fromApi: Loader = async (vaultId) => (await (await import("./api")).api.tags(vaultId)).map((x) => x.tag);
let loader: Loader = fromApi;

/** Test hook: replace how tags are fetched. */
export function setTagLoader(fn: Loader | null) {
  loader = fn ?? fromApi;
  cache.clear();
}

/** (Re)load a vault's tags. Errors keep the previous list. */
export function refreshTags(vaultId: string): Promise<string[]> {
  const entry = cache.get(vaultId) ?? { tags: null, loading: null };
  cache.set(vaultId, entry);
  const p = loader(vaultId)
    .then((tags) => {
      entry.tags = tags;
      return tags;
    })
    .catch(() => entry.tags ?? [])
    .finally(() => {
      if (entry.loading === p) entry.loading = null;
    });
  entry.loading = p;
  return p;
}

/** Known tags of a vault: the cached list, or a promise for the first load. */
export function tagsFor(vaultId: string): string[] | Promise<string[]> {
  const entry = cache.get(vaultId);
  if (entry?.tags) return entry.tags;
  return entry?.loading ?? refreshTags(vaultId);
}
