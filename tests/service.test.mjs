import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const project = fileURLToPath(new URL('..', import.meta.url));
test('local HTTP service with isolated files and a synthetic upstream', async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'balance-service-test-'));
  const configDir = path.join(fixture, '.config/openchamber/balance');
  const configFile = path.join(configDir, 'config.json');
  await mkdir(configDir, { recursive: true });
  const prelude = path.join(fixture, 'isolate.cjs');
  // Change only this child process's homedir implementation, never the user's HOME.
  let mode = 'normal';
  let builtinMode = 'normal';
  let requests = 0;
  const counts = new Map();
  let held = null;
  const hold = (route) => {
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const state = { route, started, response: null };
    held = state;
    return { ready, release: () => { held = null; state.response.end(JSON.stringify({ remaining: 777, unit: 'USD' })); } };
  };
  const upstream = http.createServer((req, res) => {
    requests++;
    counts.set(req.url, (counts.get(req.url) ?? 0) + 1);
    res.setHeader('Content-Type', 'application/json');
    if (held?.route === req.url) { held.response = res; held.started(); return; }
    if (req.url === '/builtin/stepfun') {
      if (builtinMode === 'offline') { res.writeHead(503); res.end('{}'); return; }
      res.end(JSON.stringify({ balance: req.headers.authorization?.includes('account-b') ? 88 : 12 }));
      return;
    }
    if (req.url === '/custom/echo' || req.url === '/custom/primitive') {
      const secret = req.headers.authorization?.replace(/^Bearer /, '') ?? req.headers['x-query-key'];
      res.end(JSON.stringify(req.url === '/custom/primitive' ? secret : { balance: 42, plan: `Plan ${secret}`, detail: `Detail ${secret}`, [secret]: [secret] }));
      return;
    }
    if (req.url === '/custom/redirect') { res.writeHead(302, { Location: '/redirect-target' }); res.end('{}'); return; }
    if (req.url === '/custom/balance') {
      res.end(JSON.stringify({ data: { balance: 42.5, used: 10, limit: 50, reset_at: '2026-11-01T00:00:00Z', plan: 'Pro' } }));
      return;
    }
    if (mode === 'offline') { res.writeHead(503); res.end('{}'); return; }
    if (mode === 'no-usage') {
      if (req.url === '/v1/dashboard/billing/subscription') res.end(JSON.stringify({ hard_limit_usd: 100 }));
      else { res.writeHead(404); res.end('{}'); }
      return;
    }
    if (req.url === '/v1/usage') res.end(JSON.stringify({ remaining: 25, unit: 'USD', quota: { used: 75, limit: 100 } }));
    else { res.writeHead(404); res.end('{}'); }
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const base = `http://127.0.0.1:${upstream.address().port}`;
  await writeFile(prelude, `
    require('node:os').homedir = () => ${JSON.stringify(fixture)};
    require('node:module').syncBuiltinESMExports();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = String(input);
      if (url === 'https://api.stepfun.com/v1/accounts') return originalFetch(${JSON.stringify(base + '/builtin/stepfun')}, init);
      if (new URL(url).origin !== ${JSON.stringify(base)}) throw new Error('External network blocked by isolated test');
      return originalFetch(input, init);
    };
  `);
  const reservation = http.createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const token = 'fixture-host-token';
  const child = spawn(process.execPath, ['--require', prelude, path.join(project, 'service/main.js')], {
    env: { ...process.env, HOME: fixture, OPENCODE_CONFIG_DIR: path.join(fixture, '.config/opencode'), XDG_CONFIG_HOME: path.join(fixture, '.config'), OPENCODE_DB: 'opencode.db', OPENCHAMBER_SERVICE_PORT: String(port), OPENCHAMBER_SERVICE_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = ''; child.stdout.on('data', chunk => { logs += chunk; }); child.stderr.on('data', chunk => { logs += chunk; });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
    await rm(fixture, { recursive: true, force: true });
  });
  const call = async (route, method = 'GET', body, authenticated = true) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: authenticated ? { Authorization: `Bearer ${token}` } : {}, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() };
  };
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { ready = (await call('/health')).status === 200; if (ready) break; } catch {}
    if (child.exitCode !== null) throw new Error(`Service exited: ${logs}`);
    await delay(25);
  }
  assert.ok(ready, 'service starts');
  let id;
  let customId;
  await t.test('all routes require host authentication', async () => {
    assert.equal((await call('/health', 'GET', undefined, false)).status, 401);
    assert.equal((await call('/balances', 'GET', undefined, false)).status, 401);
    assert.equal((await call('/quota', 'POST', {}, false)).status, 401);
  });
  await t.test('quota route says where to configure when no source exists', async () => {
    const result = await call('/quota', 'POST', {
      v: 1,
      requestId: 'quota-empty',
      method: 'usage.read',
      provider: 'ext-balance',
      input: { credentials: {} },
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.ok, true);
    assert.equal(result.data.data.configured, true);
    assert.match(result.data.data.error, /余额/);
    assert.equal(result.data.data.usage, null);
  });
  await t.test('connection test does not persist configuration', async () => {
    const result = await call('/relays/test', 'POST', { baseUrl: base + '/v1/', apiKey: 'fixture-only-key' });
    assert.equal(result.data.ok, true);
    assert.equal(result.data.balance.value, 25);
    assert.deepEqual((await call('/relays')).data.relays, []);
  });
  await t.test('saving normalizes the URL and never returns the stored key', async () => {
    const result = await call('/relays', 'POST', { name: 'Fixture', baseUrl: base + '/v1', apiKey: 'fixture-only-key' });
    assert.equal(result.status, 200);
    id = result.data.relays[0].id;
    assert.equal(result.data.relays[0].baseUrl, base);
    assert.equal(result.data.relays[0].hasKey, true);
    assert.equal(JSON.stringify(result.data).includes('fixture-only-key'), false);
    const document = JSON.parse(await readFile(configFile, 'utf8'));
    assert.equal(document.relays[0].apiKey, 'fixture-only-key');
  });
  await t.test('cache reuse avoids upstream calls and refresh failures preserve stale data', async () => {
    const first = await call('/balances');
    assert.equal(first.data.providers[0].balance.value, 25);
    const fetched = requests;
    await call('/balances'); assert.equal(requests, fetched);
    mode = 'offline';
    const result = await call('/balances?refresh=1');
    assert.equal(result.data.providers[0].ok, false);
    assert.equal(result.data.providers[0].stale, true);
    assert.equal(result.data.providers[0].balance.value, 25);
    assert.equal(result.data.providers[0].updatedAt, first.data.providers[0].updatedAt);
    mode = 'normal';
  });
  await t.test('quota route maps configured relays without reading OpenCode credentials', async () => {
    const result = await call('/quota', 'POST', {
      v: 1,
      requestId: 'quota-fixture',
      method: 'usage.read',
      provider: 'ext-balance',
      input: { credentials: {} },
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.ok, true);
    const card = result.data.data;
    assert.equal(card.configured, true);
    const key = Object.keys(card.usage.windows).find((name) => name.startsWith('Fixture · '));
    assert.ok(key, 'relay window is present');
    assert.equal(card.usage.windows[key].usedPercent, 75);
    assert.equal(card.usage.windows[key].valueLabel, '75 / 100');
    assert.equal(JSON.stringify(card).includes('fixture-only-key'), false);
  });
  await t.test('quota route rejects an unsupported wire call', async () => {
    const result = await call('/quota', 'POST', {
      v: 2,
      requestId: 'quota-invalid',
      method: 'usage.read',
      provider: 'ext-balance',
      input: { credentials: {} },
    });
    assert.equal(result.status, 400);
    assert.equal(result.data.ok, false);
  });
  await t.test('blank keys survive edits, but cannot be forwarded to a different site', async () => {
    const result = await call('/relays', 'POST', { id, name: 'Renamed', baseUrl: base, apiKey: '' });
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(await readFile(configFile, 'utf8')).relays[0].apiKey, 'fixture-only-key');
    const denied = await call('/relays/test', 'POST', { id, baseUrl: 'https://different.example.com', apiKey: '' });
    assert.equal(denied.status, 400);
    assert.match(denied.data.error, /重新填写/);
    assert.equal((await call('/balances')).data.providers[0].name, 'Renamed');
  });
  await t.test('a missing usage result does not show the full budget as remaining balance', async () => {
    mode = 'no-usage';
    const result = await call('/relays/test', 'POST', { id, baseUrl: base, apiKey: '' });
    assert.equal(result.data.ok, true);
    assert.equal(result.data.balance, null);
    assert.match(result.data.detail, /无法计算/);
    mode = 'normal';
  });
  await t.test('custom endpoints use their own mapping without exposing the key', async () => {
    const payload = {
      name: 'Custom',
      baseUrl: base + '/custom/balance',
      apiKey: 'custom-key',
      kind: 'custom',
      custom: {
        method: 'GET',
        authHeader: 'Authorization',
        authScheme: 'bearer',
        headers: 'x-fixture: yes',
        body: '',
        mapping: {
          balancePath: 'data.balance',
          unit: 'USD',
          usedPath: 'data.used',
          limitPath: 'data.limit',
          usedPercentPath: '',
          resetAtPath: 'data.reset_at',
          planPath: 'data.plan',
          detailPath: '',
          windowLabel: '额度',
        },
      },
    };
    const saved = await call('/relays', 'POST', payload);
    assert.equal(saved.status, 200);
    customId = saved.data.relays.find(relay => relay.name === 'Custom').id;
    assert.equal(JSON.stringify(saved.data).includes('custom-key'), false);
    assert.equal(saved.data.relays.find(relay => relay.id === customId).kind, 'custom');
    assert.equal(saved.data.relays.find(relay => relay.id === customId).custom.mapping.balancePath, 'data.balance');

    const tested = await call('/relays/test', 'POST', { ...payload, id: customId, apiKey: '' });
    assert.equal(tested.data.ok, true);
    assert.equal(tested.data.balance.value, 42.5);
    assert.equal(tested.data.windows[0].usedPercent, 20);
    assert.equal(tested.data.raw.data.plan, 'Pro');

    const balances = await call('/balances?refresh=1');
    const custom = balances.data.providers.find(provider => provider.id === `relay:${customId}`);
    assert.equal(custom.balance.value, 42.5);
    assert.equal(custom.windows[0].usedPercent, 20);

    const rejected = await call('/relays', 'POST', { ...payload, id: customId, apiKey: '', custom: { ...payload.custom, headers: 'Authorization: custom-key' } });
    assert.equal(rejected.status, 400);
    assert.match(rejected.data.error, /不要/);
    await call('/relays?id=' + customId, 'DELETE');
  });
  await t.test('malformed, oversized and stale edits fail without stopping the service', async () => {
    assert.equal((await call('/relays', 'POST', '{broken')).status, 400);
    assert.equal((await call('/relays', 'POST', 'x'.repeat(66000))).status, 413);
    assert.equal((await call('/relays', 'POST', { id: 'removed', name: 'Unknown', baseUrl: base, apiKey: 'fixture-key' })).status, 404);
    assert.equal((await call('/health')).status, 200);
  });
  await t.test('configuration corruption is not silently replaced with an empty list', async () => {
    const original = await readFile(configFile, 'utf8');
    await writeFile(configFile, '{broken');
    assert.equal((await call('/relays')).status, 500);
    assert.equal((await call('/relays', 'POST', { name: 'New', baseUrl: base, apiKey: 'fixture' })).status, 500);
    assert.equal(await readFile(configFile, 'utf8'), '{broken');
    await writeFile(configFile, original);
  });
  await t.test('deleting invalidates cached balances', async () => {
    assert.equal((await call('/relays?id=' + id, 'DELETE')).status, 200);
    assert.deepEqual((await call('/balances')).data.providers, []);
    assert.equal(logs.includes('fixture-only-key'), false);
  });
  await t.test('discovers OpenCode custom providers, reuses provider credentials without duplicating keys, toggles enabled state, and returns raw JSON on unmapped custom test', async () => {
    const opencodeCfgDir = path.join(fixture, '.config/opencode');
    const opencodeDataDir = path.join(fixture, '.local/share/opencode');
    await mkdir(opencodeCfgDir, { recursive: true });
    await mkdir(opencodeDataDir, { recursive: true });
    await writeFile(path.join(opencodeCfgDir, 'opencode.jsonc'), `{
      // Synthetic custom provider configured on OpenChamber Providers page
      "providers": {
        "synthetic-relay": {
          "name": "合成中转站",
          "settings": { "baseURL": "${base}/v1/" },
        },
      },
    }`);
    await writeFile(path.join(opencodeDataDir, 'auth.json'), JSON.stringify({
      'synthetic-relay': { type: 'api', key: 'provider-reused-secret' },
    }));

    const discovered = await call('/opencode-providers');
    assert.equal(discovered.status, 200);
    assert.equal(JSON.stringify(discovered.data).includes('provider-reused-secret'), false);
    const candidate = discovered.data.providers.find(item => item.id === 'synthetic-relay');
    assert.deepEqual(candidate, {
      id: 'synthetic-relay',
      name: '合成中转站',
      baseUrl: base,
      hasCredential: true,
      isCustomConfig: true,
    });

    // Save relay bound to providerId with empty apiKey — secret never written to config.json!
    const saved = await call('/relays', 'POST', {
      name: '合成中转站',
      baseUrl: base + '/v1',
      apiKey: '',
      providerId: 'synthetic-relay',
      kind: 'auto',
    });
    assert.equal(saved.status, 200);
    const reusedRelay = saved.data.relays[0];
    assert.equal(reusedRelay.providerId, 'synthetic-relay');
    assert.equal(reusedRelay.hasKey, false);
    assert.equal(reusedRelay.enabled, true);
    const persistedDoc = JSON.parse(await readFile(configFile, 'utf8'));
    assert.equal(persistedDoc.relays[0].apiKey, '');
    assert.equal(JSON.stringify(persistedDoc).includes('provider-reused-secret'), false);

    // Balances endpoint resolves the provider's credential read-only at runtime.
    const balances = await call('/balances?refresh=1');
    assert.equal(balances.data.providers[0].ok, true);
    assert.equal(balances.data.providers[0].balance.value, 25);
    assert.equal(JSON.stringify(balances.data).includes('provider-reused-secret'), false);

    // Quota endpoint strictly honors host-provided credentials only and never reads auth.json on its own.
    const quota = await call('/quota', 'POST', {
      v: 1,
      requestId: 'quota-reused-isolated',
      method: 'usage.read',
      provider: 'ext-balance',
      input: { credentials: {} },
    });
    assert.equal(quota.status, 200);
    assert.equal(quota.data.data.usage, null);
    assert.match(quota.data.data.error, /余额/);

    // Toggle enabled=false pauses balance queries without deleting configuration.
    const toggledOff = await call('/relays/toggle', 'POST', { id: reusedRelay.id, enabled: false });
    assert.equal(toggledOff.status, 200);
    assert.equal(toggledOff.data.relays[0].enabled, false);
    assert.deepEqual((await call('/balances')).data.providers, []);

    const toggledOn = await call('/relays/toggle', 'POST', { id: reusedRelay.id, enabled: true });
    assert.equal(toggledOn.data.relays[0].enabled, true);
    assert.equal((await call('/balances')).data.providers.length, 1);

    // Custom test with empty mapping returns raw JSON so the interactive path picker can populate fields.
    const unmappedTest = await call('/relays/test', 'POST', {
      name: '探测接口',
      baseUrl: base + '/custom/balance',
      apiKey: '',
      providerId: 'synthetic-relay',
      kind: 'custom',
      custom: {
        method: 'GET',
        authHeader: 'Authorization',
        authScheme: 'bearer',
        headers: '',
        body: '',
        mapping: {
          balancePath: '',
          unit: 'USD',
          usedPath: '',
          limitPath: '',
          usedPercentPath: '',
          resetAtPath: '',
          planPath: '',
          detailPath: '',
          windowLabel: '额度',
        },
      },
    });
    assert.equal(unmappedTest.status, 200);
    assert.equal(unmappedTest.data.ok, false);
    assert.equal(unmappedTest.data.raw.data.balance, 42.5);

    await call('/relays?id=' + reusedRelay.id, 'DELETE');
    assert.equal(logs.includes('provider-reused-secret'), false);
  });

  const customRequest = (mapping = {}) => ({
    method: 'GET', authHeader: 'Authorization', authScheme: 'bearer', headers: '', body: '',
    mapping: { balancePath: 'balance', unit: 'USD', usedPath: '', limitPath: '', usedPercentPath: '', resetAtPath: '', planPath: 'plan', detailPath: 'detail', windowLabel: '额度', ...mapping },
  });
  const quota = (credentials = {}) => call('/quota', 'POST', { v: 1, requestId: 'quota-regression', method: 'usage.read', provider: 'ext-balance', input: { credentials } });
  const providerConfig = path.join(fixture, '.config/opencode/opencode.jsonc');
  const authFile = path.join(fixture, '.local/share/opencode/auth.json');
  const setProvider = (baseUrl) => writeFile(providerConfig, JSON.stringify({ providers: { 'synthetic-relay': { settings: { baseURL: baseUrl } } } }));

  await t.test('bound configuration responses redact keys across list, save, toggle and delete including encoded URLs', async () => {
    const secret = 'bound+query/fixture-key';
    const encoded = encodeURIComponent(secret);
    await writeFile(authFile, JSON.stringify({ 'synthetic-relay': { type: 'api', key: secret } }));
    const payload = { name: `Bound ${secret}`, baseUrl: `${base}/custom/echo?token=${encoded}`, providerId: 'synthetic-relay', kind: 'custom', custom: customRequest({ planPath: secret }) };
    const saved = await call('/relays', 'POST', payload);
    assert.equal(saved.status, 200);
    const relayId = saved.data.relays[0].id;
    const extra = await call('/relays', 'POST', { name: 'Temporary', baseUrl: base, apiKey: 'temporary-fixture' });
    const extraId = extra.data.relays.find(item => item.name === 'Temporary').id;
    const responses = [saved, extra, await call('/relays'), await call('/relays/toggle', 'POST', { id: relayId, enabled: false }), await call('/relays?id=' + extraId, 'DELETE')];
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.equal(JSON.stringify(response).includes(secret), false);
      assert.equal(JSON.stringify(response).includes(encoded), false);
      const bound = response.data.relays.find(item => item.id === relayId);
      assert.equal(bound.name, 'Bound {key}');
      assert.equal(bound.baseUrl, `${base}/custom/echo?token={key}`);
      assert.equal(bound.custom.mapping.planPath, '{key}');
    }
    const stored = JSON.parse(await readFile(configFile, 'utf8'));
    stored.relays[0].custom.headers = `x-history: ${secret}`;
    await writeFile(configFile, JSON.stringify(stored));
    assert.equal((await call('/relays')).data.relays[0].custom.headers, 'x-history: {key}');
    await call('/relays?id=' + relayId, 'DELETE');
    await writeFile(authFile, JSON.stringify({ 'synthetic-relay': { type: 'api', key: 'provider-reused-secret' } }));
  });

  await t.test('provider binding verifies initial and current origin, rejects cross-origin edits and redirects', async () => {
    const payload = { name: 'Origin', baseUrl: base, providerId: 'synthetic-relay' };
    const saved = await call('/relays', 'POST', payload);
    const relayId = saved.data.relays[0].id;
    const before = requests;
    for (const endpoint of ['/relays', '/relays/test']) {
      for (const target of ['https://different.example', base.replace('http:', 'https:'), 'http://127.0.0.1:1']) {
        assert.equal((await call(endpoint, 'POST', { ...payload, id: relayId, baseUrl: target })).status, 400);
        assert.equal((await call(endpoint, 'POST', { ...payload, baseUrl: target })).status, 400);
      }
      assert.equal((await call(endpoint, 'POST', { ...payload, providerId: 'unverified-provider' })).status, 400);
    }
    assert.equal(requests, before);
    const sameOrigin = await call('/relays/test', 'POST', { ...payload, id: relayId, kind: 'custom', baseUrl: base + '/custom/echo', custom: customRequest() });
    assert.equal(sameOrigin.data.ok, true);
    assert.equal(JSON.stringify(sameOrigin.data).includes('provider-reused-secret'), false);
    const beforeQuota = requests;
    const boundQuota = await quota({ 'synthetic-relay': { type: 'api', key: 'host-synthetic-key' } });
    assert.equal(boundQuota.data.data.usage, null);
    assert.equal(requests, beforeQuota);
    await setProvider('https://different.example/v1');
    const rejected = await call('/balances');
    assert.equal(rejected.data.providers[0].ok, false);
    assert.equal(rejected.data.providers[0].balance, null);
    const blockedAt = requests;
    assert.equal((await call('/relays/test', 'POST', { ...payload, id: relayId })).status, 400);
    assert.equal(requests, blockedAt);
    await setProvider(base);
    const redirected = await call('/relays/test', 'POST', { ...payload, kind: 'custom', baseUrl: base + '/custom/redirect', custom: customRequest() });
    assert.equal(redirected.data.ok, false);
    assert.equal(counts.get('/redirect-target') ?? 0, 0);
    const independent = await call('/relays', 'POST', { id: relayId, name: 'Independent', baseUrl: 'https://new.example', apiKey: 'new-origin-key' });
    assert.equal(independent.status, 200);
    assert.equal(independent.data.relays[0].providerId, undefined);
    await call('/relays?id=' + relayId, 'DELETE');
  });

  await t.test('all custom response surfaces redact stored keys including mapped fields and primitive raw JSON', async () => {
    const secret = 'echo-"quoted"-secret';
    const payload = { name: 'Echo', baseUrl: base + '/custom/echo', apiKey: secret, kind: 'custom', custom: customRequest() };
    const saved = await call('/relays', 'POST', payload);
    const relayId = saved.data.relays[0].id;
    const tested = await call('/relays/test', 'POST', { ...payload, id: relayId, apiKey: '' });
    assert.equal(tested.data.plan, 'Plan {key}');
    assert.equal(tested.data.detail, 'Detail {key}');
    assert.equal(tested.data.raw['{key}'][0], '{key}');
    for (const result of [saved, tested, await call('/relays'), await call('/balances'), await quota()]) {
      assert.equal(JSON.stringify(result).includes(JSON.stringify(secret).slice(1, -1)), false);
    }
    const primitive = await call('/relays/test', 'POST', { ...payload, id: relayId, apiKey: '', baseUrl: base + '/custom/primitive', custom: customRequest({ balancePath: '' }) });
    assert.equal(primitive.data.raw, '{key}');
    assert.equal(primitive.data.ok, false);
    const invalidHeader = await call('/relays/test', 'POST', { ...payload, id: relayId, apiKey: '', custom: { ...customRequest(), authHeader: secret } });
    assert.equal(invalidHeader.data.ok, false);
    assert.equal(JSON.stringify(invalidHeader).includes(JSON.stringify(secret).slice(1, -1)), false);
    assert.equal(logs.includes(secret), false);
    await call('/relays?id=' + relayId, 'DELETE');
  });

  await t.test('single-card refresh queries only its provider and keeps the other cached timestamp', async () => {
    const saved = await call('/relays', 'POST', { name: 'One', baseUrl: base, apiKey: 'one-fixture' });
    const firstId = saved.data.relays[0].id;
    const second = await call('/relays', 'POST', { name: 'Two', baseUrl: base + '/custom/balance', apiKey: 'two-fixture', kind: 'custom', custom: customRequest({ balancePath: 'data.balance' }) });
    const secondId = second.data.relays.find(item => item.name === 'Two').id;
    const initial = await call('/balances');
    const other = initial.data.providers.find(item => item.id === `relay:${secondId}`);
    const otherCalls = counts.get('/custom/balance');
    const firstCalls = counts.get('/v1/usage');
    const refreshed = await call(`/balances?refresh=1&provider=${encodeURIComponent('relay:' + firstId)}`);
    assert.equal(counts.get('/custom/balance'), otherCalls);
    assert.equal(counts.get('/v1/usage'), firstCalls + 1);
    assert.deepEqual(refreshed.data.providers.find(item => item.id === other.id), other);
    await call('/relays?id=' + firstId, 'DELETE');
    await call('/relays?id=' + secondId, 'DELETE');
  });

  await t.test('quota history is independent, stale on partial failure and isolated by host credentials', async () => {
    const saved = await call('/relays', 'POST', { name: 'Live Relay', baseUrl: base, apiKey: 'quota-local-key' });
    const relayId = saved.data.relays[0].id;
    const credentialsA = { stepfun: { type: 'api', key: 'quota-account-a' } };
    const credentialsB = { stepfun: { type: 'api', key: 'quota-account-b' } };
    const first = await quota(credentialsA);
    assert.match(first.data.data.usage.windows['StepFun · 余额'].valueLabel, /12/);
    await call('/balances');
    builtinMode = 'offline';
    const stale = await quota(credentialsA);
    assert.equal(stale.data.data.ok, true);
    assert.match(stale.data.data.usage.windows['StepFun · 余额（历史）'].valueLabel, /上次成功.*12/);
    assert.ok(stale.data.data.usage.windows['Live Relay · 余额']);
    const different = await quota(credentialsB);
    assert.equal(different.data.data.usage.windows['StepFun · 余额（历史）'], undefined);
    assert.equal(different.data.data.usage.windows['StepFun · 余额'], undefined);
    assert.equal(JSON.stringify(different).includes('fingerprint'), false);
    assert.equal(JSON.stringify(stale).includes('quota-account-a'), false);
    builtinMode = 'normal';
    await call('/relays?id=' + relayId, 'DELETE');
  });

  for (const mutation of ['delete', 'disable', 'edit']) {
    await t.test(`quota in-flight ${mutation} cannot restore old configuration`, async () => {
      const saved = await call('/relays', 'POST', { name: 'Pending', baseUrl: base + '/slow', apiKey: 'slow-key' });
      const relayId = saved.data.relays[0].id;
      const gate = hold('/slow/v1/usage');
      const old = quota();
      await gate.ready;
      if (mutation === 'delete') await call('/relays?id=' + relayId, 'DELETE');
      if (mutation === 'disable') await call('/relays/toggle', 'POST', { id: relayId, enabled: false });
      if (mutation === 'edit') await call('/relays', 'POST', { id: relayId, name: 'Changed', baseUrl: base, apiKey: 'changed-key' });
      gate.release();
      const result = await old;
      assert.equal(JSON.stringify(result).includes('Pending'), false);
      assert.equal(JSON.stringify(result).includes('777'), false);
      if (mutation === 'edit') assert.ok(result.data.data.usage.windows['Changed · 余额']);
      else assert.equal(result.data.data.usage, null);
      await call('/relays?id=' + relayId, 'DELETE');
    });
  }

  await t.test('sidebar notices credential changes without refresh and never uses another account history', async () => {
    await writeFile(authFile, JSON.stringify({ stepfun: { type: 'api', key: 'sidebar-account-a' } }));
    const first = await call('/balances');
    assert.equal(first.data.providers[0].balance.value, 12);
    await writeFile(authFile, JSON.stringify({ stepfun: { type: 'api', key: 'sidebar-account-b' } }));
    builtinMode = 'offline';
    const switched = await call('/balances');
    assert.equal(switched.data.providers[0].balance, null);
    assert.equal(switched.data.providers[0].stale, false);
    builtinMode = 'normal';
    assert.equal((await call('/balances?refresh=1')).data.providers[0].balance.value, 88);
    const gate = hold('/builtin/stepfun');
    const old = call('/balances?refresh=1');
    await gate.ready;
    await writeFile(authFile, '{}');
    gate.release();
    assert.deepEqual((await old).data.providers, []);
    assert.deepEqual((await call('/balances')).data.providers, []);
  });

  await t.test('bound custom save reads credentials before taking the synchronous config transaction snapshot', async () => {
    const source = await readFile(path.join(project, 'src/service/main.ts'), 'utf8');
    const branch = source.split("url.pathname === '/relays' && req.method === 'POST'")[1].split("url.pathname === '/relays' && req.method === 'DELETE'")[0];
    assert.ok(branch.indexOf('await readCredentials()') < branch.indexOf('const config = readConfig()'));
    assert.equal(branch.slice(branch.indexOf('const config = readConfig()'), branch.indexOf('writeConfig(config)')).includes('await '), false);
    await writeFile(authFile, JSON.stringify({ 'synthetic-relay': { type: 'api', key: 'concurrent-key' } }));
    const saved = await call('/relays', 'POST', { name: 'Victim', baseUrl: base, apiKey: 'victim-key' });
    const victimId = saved.data.relays[0].id;
    const [bound, deleted] = await Promise.all([
      call('/relays', 'POST', { name: 'Bound', baseUrl: base + '/custom/echo', providerId: 'synthetic-relay', kind: 'custom', custom: customRequest() }),
      call('/relays?id=' + victimId, 'DELETE'),
    ]);
    assert.equal(bound.status, 200);
    assert.equal(deleted.status, 200);
    const final = (await call('/relays')).data.relays;
    assert.equal(final.some(item => item.id === victimId), false);
    assert.equal(final.length, 1);
    assert.equal(final[0].name, 'Bound');
    await call('/relays?id=' + final[0].id, 'DELETE');
  });

  await t.test('synthetic SQLite active-account changes invalidate sidebar cached and stale results', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(fixture, '.local/share/opencode/opencode.db'));
    try {
      db.exec('CREATE TABLE credential (id TEXT, integration_id TEXT, value TEXT, active INTEGER, time_updated INTEGER)');
      const insert = db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?)');
      insert.run('a', 'stepfun', JSON.stringify({ type: 'key', key: 'sqlite-account-a' }), 1, 1);
      insert.run('b', 'stepfun', JSON.stringify({ type: 'key', key: 'sqlite-account-b' }), 0, 2);
      assert.equal((await call('/balances')).data.providers[0].balance.value, 12);
      db.exec("UPDATE credential SET active = CASE WHEN id = 'b' THEN 1 ELSE 0 END");
      builtinMode = 'offline';
      const changed = await call('/balances');
      assert.equal(changed.data.providers[0].balance, null);
      assert.equal(changed.data.providers[0].updatedAt, null);
      assert.equal(changed.data.providers[0].stale, false);
      builtinMode = 'normal';
      assert.equal((await call('/balances?refresh=1')).data.providers[0].balance.value, 88);
      assert.equal(logs.includes('sqlite-account'), false);
    } finally {
      db.close();
    }
  });
});
