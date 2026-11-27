import test from 'node:test';
import assert from 'node:assert/strict';
import { createBalanceCache, failedProvider } from '../src/service/cache.ts';
import type { BalancesResult, Provider } from '../src/shared/types.ts';

const provider: Provider = { id: 'relay:one', name: 'Fixture', ok: true, plan: null, balance: { value: 12, label: '$12.00', unit: 'USD' }, detail: null, windows: [], updatedAt: 100, stale: false };
const snapshot = (providers = [provider]): BalancesResult => ({ fetchedAt: 200, providers });

test('ordinary loads are cached; concurrent refreshes share the same request', async () => {
  let calls = 0;
  const cache = createBalanceCache(async () => { calls++; return snapshot(); });
  await Promise.all([cache.get(), cache.get(), cache.get(true)]);
  assert.equal(calls, 1);
  await cache.get();
  assert.equal(calls, 1);
  await cache.get(true);
  assert.equal(calls, 2);
});

test('an in-flight result cannot restore a relay deleted during the request', async () => {
  let finish!: (result: BalancesResult) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let calls = 0;
  const cache = createBalanceCache(async () => {
    if (++calls === 1) return new Promise<BalancesResult>((resolve) => { finish = resolve; started(); });
    return snapshot([]);
  });
  const old = cache.get();
  await ready;
  cache.invalidate('relay:one');
  assert.deepEqual((await cache.get()).providers, []);
  finish(snapshot());
  assert.deepEqual((await old).providers, []);
  assert.deepEqual((await cache.get()).providers, []);
  assert.equal(calls, 2);
});

test('configuration changes discard previous balances for the changed account', async () => {
  let previous: Provider[] = [];
  const cache = createBalanceCache(async (value) => { previous = value; return snapshot(); });
  await cache.get();
  cache.invalidate('relay:one');
  await cache.get();
  assert.deepEqual(previous, []);
});

test('obsolete request failures do not hide a successful newer configuration', async () => {
  let reject!: (error: Error) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let calls = 0;
  const cache = createBalanceCache(async () => ++calls === 1 ? new Promise<BalancesResult>((_, fail) => { reject = fail; started(); }) : snapshot([]));
  const old = cache.get();
  await ready;
  cache.invalidate('relay:one');
  await cache.get();
  reject(new Error('obsolete'));
  assert.deepEqual((await old).providers, []);
});

test('failed queries preserve explicitly stale successful data; missing data stays unknown', () => {
  const stale = failedProvider(provider.id, provider.name, 'timeout', provider);
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, true);
  assert.equal(stale.updatedAt, 100);
  assert.equal(stale.balance?.value, 12);
  const unknown = failedProvider('new', 'New', 'timeout');
  assert.equal(unknown.balance, null);
  assert.equal(unknown.stale, false);
});

test('single-provider refresh merges results and coalesces only matching scopes', async () => {
  const other = { ...provider, id: 'relay:two', name: 'Other' };
  const calls: Array<string | undefined> = [];
  const cache = createBalanceCache(async (_previous, id) => {
    calls.push(id);
    return snapshot(id ? [{ ...(id === provider.id ? provider : other), updatedAt: 300 }] : [provider, other]);
  });
  await cache.get();
  const result = await cache.get(true, provider.id);
  assert.equal(result.providers.find(item => item.id === other.id)?.updatedAt, 100);
  await Promise.all([cache.get(true, other.id), cache.get(true, other.id), cache.get(true, provider.id)]);
  assert.deepEqual(calls, [undefined, provider.id, other.id, provider.id]);
  assert.equal((await cache.get()).providers.length, 2);
});

test('full refresh and single refresh serialize without overwriting each other', async () => {
  const calls: Array<string | undefined> = [];
  const cache = createBalanceCache(async (_previous, id) => {
    calls.push(id);
    return snapshot([{ ...provider, updatedAt: calls.length }]);
  });
  await cache.get();
  await Promise.all([cache.get(true), cache.get(true, provider.id)]);
  assert.deepEqual(calls, [undefined, undefined, provider.id]);
  assert.equal((await cache.get()).providers[0].updatedAt, 3);
});

test('credential invalidation clears all history and rejects an old single refresh', async () => {
  let finish!: (result: BalancesResult) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let fullLoads = 0;
  const cache = createBalanceCache(async (previous, id) => {
    if (id) return new Promise<BalancesResult>(resolve => { finish = resolve; started(); });
    assert.deepEqual(previous, []);
    return snapshot(++fullLoads === 1 ? [provider] : []);
  });
  await cache.get();
  const old = cache.get(true, provider.id);
  await ready;
  cache.invalidate();
  await cache.get();
  finish(snapshot());
  assert.deepEqual((await old).providers, []);
});

test('cold or invalidated scoped requests restore a full snapshot including changed and new providers', async () => {
  const other = { ...provider, id: 'relay:two', name: 'Other' };
  const added = { ...provider, id: 'relay:three', name: 'New' };
  let current = [provider, other];
  const scopes: Array<string | undefined> = [];
  const cache = createBalanceCache(async (_previous, id) => {
    scopes.push(id);
    return snapshot(id ? current.filter(item => item.id === id) : current);
  });
  assert.equal((await cache.get(true, provider.id)).providers.length, 2);
  cache.invalidate();
  assert.equal((await cache.get(true, provider.id)).providers.length, 2);
  assert.equal((await cache.get()).providers.length, 2);
  current = [provider, { ...other, name: 'Changed' }, added];
  cache.invalidate(other.id);
  assert.deepEqual((await cache.get(true, provider.id)).providers, current);
  assert.deepEqual((await cache.get()).providers, current);
  assert.deepEqual(scopes, [undefined, undefined, undefined]);
  await cache.get(true, provider.id);
  assert.equal(scopes.at(-1), provider.id);
});
