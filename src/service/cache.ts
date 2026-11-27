import type { BalancesResult, Provider } from '../shared/types.ts';

/** Explicit-refresh cache. A configuration write invalidates in-flight snapshots too. */
export const createBalanceCache = (load: (previous: Provider[], providerId?: string) => Promise<BalancesResult>) => {
  let cached: BalancesResult | null = null;
  let previous: Provider[] = [];
  let revision = 0;
  const pending = new Map<string, { revision: number; promise: Promise<BalancesResult> }>();
  let tail: Promise<unknown> = Promise.resolve();

  const get = async (force = false, providerId?: string): Promise<BalancesResult> => {
    const started = revision;
    if (!force && cached) return cached;
    if (!cached) providerId = undefined;
    const scope = providerId ?? '*';
    let entry = pending.get(scope);
    if (!entry || entry.revision !== started) {
      const promise = tail.catch(() => undefined).then(async () => {
        if (revision !== started) return { fetchedAt: Date.now(), providers: [] };
        const result = await load(previous, providerId);
        if (revision === started) {
          const providers = providerId
            ? previous.flatMap((provider) => provider.id === providerId ? result.providers.filter((item) => item.id === providerId) : [provider])
            : result.providers;
          if (providerId && !previous.some((provider) => provider.id === providerId)) {
            providers.push(...result.providers.filter((provider) => provider.id === providerId));
          }
          cached = { ...result, providers };
          previous = providers;
          return cached;
        }
        return result;
      });
      entry = { revision: started, promise };
      pending.set(scope, entry);
      tail = promise;
      void promise.finally(() => {
        if (pending.get(scope)?.promise === promise) pending.delete(scope);
      }).catch(() => undefined);
    }
    try {
      const result = await entry.promise;
      // A response started before a save/delete must never resurrect an old relay.
      return revision === started ? result : get();
    } catch (error) {
      if (revision !== started) return get();
      throw error;
    }
  };

  const invalidate = (providerId?: string): void => {
    revision += 1;
    cached = null;
    previous = providerId ? previous.filter((provider) => provider.id !== providerId) : [];
    tail = Promise.resolve();
  };
  return { get, invalidate };
};

export const failedProvider = (id: string, name: string, error: string, previous?: Provider): Provider => ({
  id, name, ok: false,
  plan: previous?.plan ?? null,
  balance: previous?.balance ?? null,
  detail: previous?.detail ?? null,
  windows: previous?.windows ?? [],
  updatedAt: previous?.updatedAt ?? null,
  stale: previous?.updatedAt != null,
  error,
});
