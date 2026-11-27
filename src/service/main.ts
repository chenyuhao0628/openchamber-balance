// OpenChamber "余额" extension — local service.
//
// Runs under the app's own Node runtime (ELECTRON_RUN_AS_NODE), bound to
// 127.0.0.1, reachable only through the OpenChamber host proxy. It is the only
// part that talks to the network or reads credentials; the sandboxed panel
// only submits newly entered keys; stored keys are never returned to the panel.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BalancesResult, CustomRequest, Provider, Relay, UsageWindow } from '../shared/types.ts';
import { changesEndpointOrigin, changesRelayOrigin, normalizeEndpointUrl, normalizeRelayUrl } from '../shared/relay-url.ts';
import { createBalanceCache, failedProvider } from './cache.ts';
import type { Contribution } from './contribution.ts';
import { asNumber, makeBalance, makeWindow, shortPlanLabel, windowFromCounts } from './normalize.ts';
import { hasAnyCustomMapping, parseCustomContribution, validateCustomRequest } from './custom.ts';
import {
  VALID_PROVIDER_ID,
  listOpencodeProviderCandidates,
  readOpencodeProviderConfigs,
  resolveOpencodeConfigDir,
} from './opencode-config.ts';
import { buildQuotaUsage, quotaCredential, readQuotaRequest, type QuotaUsageData } from './quota.ts';
import { sanitizeSecrets } from './secrets.ts';

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
if (!port || !token) {
  console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}

const HOME = os.homedir();
const OPENCODE_DATA_DIR = path.join(HOME, '.local', 'share', 'opencode');
const OPENCODE_DB_FILE = path.join(
  OPENCODE_DATA_DIR,
  process.env.OPENCODE_DB && process.env.OPENCODE_DB !== ':memory:' ? process.env.OPENCODE_DB : 'opencode.db',
);
const CONFIG_DIR = path.join(HOME, '.config', 'openchamber', 'balance');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const REQUEST_TIMEOUT_MS = 8_000;
const responseSecrets = new AsyncLocalStorage<Set<string>>();
const rememberSecret = (secret: string): void => { if (secret) responseSecrets.getStore()?.add(secret); };
const safeResponse = <T>(value: T): T => sanitizeSecrets(value, responseSecrets.getStore() ?? []);
let configRevision = 0;

// ---------------------------------------------------------------------------
// Credentials (read-only mirror of OpenChamber's opencode/credential-db.js)
// ---------------------------------------------------------------------------

type Credential = { key: string; kind: 'api' | 'oauth' };

const projectCredential = (raw: unknown): Credential | null => {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.type === 'key' && typeof record.key === 'string' && record.key) return { key: record.key, kind: 'api' };
  if (record.type === 'oauth' && typeof record.access === 'string' && record.access) return { key: record.access, kind: 'oauth' };
  // Legacy auth.json shape: { type: 'api', key } or { type: 'oauth', access, refresh }.
  if (typeof record.key === 'string' && record.key) return { key: record.key, kind: 'api' };
  if (typeof record.access === 'string' && record.access) return { key: record.access, kind: 'oauth' };
  return null;
};

type SqliteRow = { integration_id?: unknown; value?: unknown; active?: unknown; time_updated?: unknown };

let databaseSyncPromise: Promise<unknown> | null = null;
const loadDatabaseSync = (): Promise<unknown> => {
  if (!databaseSyncPromise) {
    databaseSyncPromise = import('node:sqlite')
      .then((module) => (module as { DatabaseSync?: unknown }).DatabaseSync ?? null)
      .catch(() => null);
  }
  return databaseSyncPromise;
};

const readStoreCredentials = async (): Promise<Record<string, Credential>> => {
  const result: Record<string, Credential> = {};
  const DatabaseSync = (await loadDatabaseSync()) as
    | (new (file: string, options: { readOnly: boolean }) => {
        prepare: (sql: string) => { all: () => SqliteRow[] };
        close: () => void;
      })
    | null;

  if (DatabaseSync && fs.existsSync(OPENCODE_DB_FILE)) {
    let db: { prepare: (sql: string) => { all: () => SqliteRow[] }; close: () => void } | null = null;
    try {
      db = new DatabaseSync(OPENCODE_DB_FILE, { readOnly: true });
      const rows = db
        .prepare(
          'SELECT integration_id, value, active, time_updated FROM credential ' +
            'WHERE integration_id IS NOT NULL ORDER BY integration_id, active DESC, time_updated DESC',
        )
        .all();
      for (const row of rows) {
        const id = typeof row.integration_id === 'string' ? row.integration_id : '';
        if (!id || id in result) continue;
        const credential = projectCredential(row.value);
        if (credential) result[id] = credential;
      }
      return result;
    } catch {
      console.warn('balance service: could not read OpenCode credentials database');
    } finally {
      try {
        db?.close();
      } catch {
        // read-only connection; a failed close changes nothing
      }
    }
  }

  // Fallback: the legacy auth.json, for an OpenCode old enough to still use it.
  try {
    const legacy = JSON.parse(fs.readFileSync(path.join(OPENCODE_DATA_DIR, 'auth.json'), 'utf8')) as Record<string, unknown>;
    for (const [id, entry] of Object.entries(legacy)) {
      const credential = projectCredential(entry);
      if (credential) result[id] = credential;
    }
  } catch {
    // no legacy file either; provider simply shows as not configured
  }
  return result;
};

/**
 * Read-only merge of OpenCode's credential store (`opencode.db` / `auth.json`)
 * plus any literal `apiKey` in `opencode.json(c)` provider entries.
 * Used ONLY by `/balances`, `/relays/test`, and sanitized `/opencode-providers` —
 * NEVER by `/quota`.
 */
const readCredentials = async (): Promise<Record<string, Credential>> => {
  const result = await readStoreCredentials();
  const configs = readOpencodeProviderConfigs(resolveOpencodeConfigDir(HOME));
  for (const [id, cfg] of configs.entries()) {
    if (!(id in result) && cfg.inlineApiKey) {
      result[id] = { key: cfg.inlineApiKey, kind: 'api' };
    }
  }
  for (const credential of Object.values(result)) rememberSecret(credential.key);
  return result;
};

const firstCredential = (credentials: Record<string, Credential>, ids: string[]): Credential | null => {
  for (const id of ids) {
    const found = credentials[id];
    if (found?.key) return found;
  }
  return null;
};

// ---------------------------------------------------------------------------
// Relay (OpenAI/NewAPI/Sub2API compatible) config
// ---------------------------------------------------------------------------

const storedText = (value: unknown, max: number, fallback = ''): string => {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > max) throw new Error();
  return value;
};

const parseStoredCustom = (value: unknown): CustomRequest => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
  const record = value as Record<string, unknown>;
  const mappingRecord = record.mapping;
  if (!mappingRecord || typeof mappingRecord !== 'object' || Array.isArray(mappingRecord)) throw new Error();
  const mapping = mappingRecord as Record<string, unknown>;
  const method = record.method === 'POST' ? 'POST' : 'GET';
  const authScheme = record.authScheme === 'raw' ? 'raw' : 'bearer';
  return {
    method,
    authHeader: storedText(record.authHeader, 100),
    authScheme,
    headers: storedText(record.headers, 8_000),
    body: storedText(record.body, 16_000),
    mapping: {
      balancePath: storedText(mapping.balancePath, 300),
      unit: storedText(mapping.unit, 20, 'USD') || 'USD',
      usedPath: storedText(mapping.usedPath, 300),
      limitPath: storedText(mapping.limitPath, 300),
      usedPercentPath: storedText(mapping.usedPercentPath, 300),
      resetAtPath: storedText(mapping.resetAtPath, 300),
      planPath: storedText(mapping.planPath, 300),
      detailPath: storedText(mapping.detailPath, 300),
      windowLabel: storedText(mapping.windowLabel, 40, '额度') || '额度',
    },
  };
};

const parseStoredRelay = (value: unknown): Relay => {
  if (!value || typeof value !== 'object') throw new Error();
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    typeof record.name !== 'string' ||
    typeof record.baseUrl !== 'string' ||
    typeof record.apiKey !== 'string'
  ) throw new Error();
  const providerId = record.providerId === undefined || record.providerId === ''
    ? undefined
    : (typeof record.providerId === 'string' && VALID_PROVIDER_ID.test(record.providerId) ? record.providerId : (() => { throw new Error(); })());
  const enabled = record.enabled === undefined ? true : Boolean(record.enabled);
  const kind = record.kind === 'custom' ? 'custom' : 'auto';
  const base: Relay = {
    id: record.id,
    name: record.name,
    baseUrl: record.baseUrl,
    apiKey: record.apiKey,
    ...(providerId ? { providerId } : {}),
    enabled,
    kind,
  };
  if (kind === 'auto') return base;
  return {
    ...base,
    custom: parseStoredCustom(record.custom),
  };
};

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

class CustomMappingTestError extends Error {
  constructor(message: string, readonly raw: unknown) { super(message); }
}

const readConfig = (): { relays: Relay[] } => {
  let raw: string;
  try {
    raw = fs.readFileSync(CONFIG_FILE, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { relays: [] };
    throw new RequestError(500, '无法读取接口配置，请检查文件权限');
  }
  try {
    const parsed = JSON.parse(raw) as { relays?: unknown };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const relays = parsed.relays ?? [];
    if (!Array.isArray(relays)) throw new Error();
    const parsedRelays = relays.map(parseStoredRelay);
    for (const relay of parsedRelays) rememberSecret(relay.apiKey);
    return { relays: parsedRelays };
  } catch {
    throw new RequestError(500, '接口配置格式有误，请修复 config.json 后重试；现有文件未修改');
  }
};

const writeConfig = (config: { relays: Relay[] }): void => {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const temporary = `${CONFIG_FILE}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(config, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, CONFIG_FILE);
  } catch {
    try { fs.unlinkSync(temporary); } catch { /* No temporary file to remove. */ }
    throw new RequestError(500, '保存失败，请检查配置目录的写入权限');
  }
};

// ---------------------------------------------------------------------------
// Fetching helpers
// ---------------------------------------------------------------------------

type JsonAnswer = { status: number; ok: boolean; body: unknown };

const fetchJson = async (
  url: string,
  headers: Record<string, string>,
  signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  init: { method?: 'GET' | 'POST'; body?: string } = {},
): Promise<JsonAnswer> => {
  const response = await fetch(url, { headers, signal, method: init.method, body: init.body, redirect: 'error' });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, ok: response.ok, body };
};

// ---------------------------------------------------------------------------
// Provider fetchers — each returns a normalized contribution
// ---------------------------------------------------------------------------

const COMMAND_CODE_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'command-code/0.40.0',
  'x-cli-environment': 'production',
  'x-command-code-version': '0.40.0',
};

const fetchCommandCode = async (credential: Credential | null): Promise<Contribution> => {
  if (!credential) return { configured: false };
  const headers = {
    ...COMMAND_CODE_HEADERS,
    Authorization: `Bearer ${credential.key}`,
    'x-api-key': credential.key,
  };

  const whoami = await fetchJson('https://api.commandcode.ai/alpha/whoami', headers);
  if (!whoami.ok) throw new Error(`Command Code whoami 返回 HTTP ${whoami.status}`);
  const org = (whoami.body as { org?: { id?: unknown } | null } | null)?.org ?? null;
  const orgId = org && typeof org.id === 'string' ? org.id : null;

  const creditsUrl = orgId
    ? `https://api.commandcode.ai/alpha/billing/credits?orgId=${encodeURIComponent(orgId)}`
    : 'https://api.commandcode.ai/alpha/billing/credits';
  const [credits, subscriptions, summary] = await Promise.all([
    fetchJson(creditsUrl, headers),
    fetchJson('https://api.commandcode.ai/alpha/billing/subscriptions', headers).catch(() => null),
    fetchJson('https://api.commandcode.ai/alpha/usage/summary', headers).catch(() => null),
  ]);
  if (!credits.ok) throw new Error(`Command Code 账单接口返回 HTTP ${credits.status}`);

  const body = credits.body as
    | {
        credits?: { monthlyCredits?: unknown };
        windowLimits?: { fiveHour?: { used?: unknown; cap?: unknown; resetAt?: unknown }; weekly?: { used?: unknown; cap?: unknown; resetAt?: unknown } };
      }
    | null;

  const subscriptionData = subscriptions?.ok
    ? ((subscriptions.body as { data?: Record<string, unknown> } | null)?.data ?? null)
    : null;
  const periodEnd = subscriptionData?.currentPeriodEnd ?? subscriptionData?.expiresAt ?? null;
  const periodSpent = summary?.ok
    ? asNumber((summary.body as { totalCredits?: unknown; totalCost?: unknown } | null)?.totalCredits) ??
      asNumber((summary.body as { totalCredits?: unknown; totalCost?: unknown } | null)?.totalCost)
    : null;

  const monthlyCredits = asNumber(body?.credits?.monthlyCredits);
  const windows: UsageWindow[] = [];
  const fiveHour = windowFromCounts('5h', '5 小时', body?.windowLimits?.fiveHour?.used, body?.windowLimits?.fiveHour?.cap, body?.windowLimits?.fiveHour?.resetAt);
  const weekly = windowFromCounts('weekly', '每周', body?.windowLimits?.weekly?.used, body?.windowLimits?.weekly?.cap, body?.windowLimits?.weekly?.resetAt);
  if (fiveHour) windows.push(fiveHour);
  if (weekly) windows.push(weekly);

  if (periodSpent !== null && monthlyCredits !== null && periodSpent >= 0 && monthlyCredits >= 0) {
    const cap = periodSpent + monthlyCredits;
    if (cap > 0) {
      const round = (value: number): string => (Math.round(value * 100) / 100).toString();
      windows.push(makeWindow('monthly', '每月', (periodSpent / cap) * 100, periodEnd, `${round(periodSpent)} / ${round(cap)}`));
    }
  }

  const planId = typeof subscriptionData?.planId === 'string' ? subscriptionData.planId : null;
  return {
    plan: shortPlanLabel(planId) ?? (org ? '组织' : null),
    windows,
    balance: makeBalance(monthlyCredits, '积分'),
  };
};

const fetchStepfun = async (credential: Credential | null): Promise<Contribution> => {
  if (!credential) return { configured: false };
  const answer = await fetchJson('https://api.stepfun.com/v1/accounts', {
    Accept: 'application/json',
    Authorization: `Bearer ${credential.key}`,
  });
  if (!answer.ok) throw new Error(`StepFun 账户接口返回 HTTP ${answer.status}`);
  const body = answer.body as { balance?: unknown; total_cash_balance?: unknown; total_voucher_balance?: unknown } | null;
  const total = asNumber(body?.balance);
  const cash = asNumber(body?.total_cash_balance);
  const voucher = asNumber(body?.total_voucher_balance);
  const parts: string[] = [];
  if (cash !== null) parts.push(`现金 ¥${cash.toFixed(2)}`);
  if (voucher !== null) parts.push(`代金券 ¥${voucher.toFixed(2)}`);
  return {
    plan: '预付费',
    balance: makeBalance(total, 'CNY'),
    detail: parts.length > 0 ? parts.join(' · ') : null,
  };
};

const parseSub2Api = (body: Record<string, unknown>): Contribution => {
  const unit = typeof body.unit === 'string' ? body.unit : 'USD';
  const plan = typeof body.planName === 'string' ? body.planName : null;
  const remaining = asNumber(body.remaining) ?? asNumber(body.balance);
  const windows: UsageWindow[] = [];

  const quota = body.quota as { used?: unknown; limit?: unknown; reset_at?: unknown } | undefined;
  if (quota && typeof quota === 'object') {
    const window = windowFromCounts('quota', '额度', quota.used, quota.limit, quota.reset_at);
    if (window) windows.push(window);
  }

  const subscription = body.subscription as { used?: unknown; limit?: unknown; reset_at?: unknown; used_percent?: unknown } | undefined;
  if (subscription && typeof subscription === 'object') {
    const percent = asNumber(subscription.used_percent);
    if (percent !== null) windows.push(makeWindow('subscription', '订阅', percent, subscription.reset_at));
  }

  return {
    plan,
    balance: makeBalance(remaining, unit),
    windows,
  };
};

const parseDashboardBilling = (subscription: Record<string, unknown>, usage: Record<string, unknown> | null): Contribution => {
  const limit = asNumber(subscription.hard_limit_usd) ?? asNumber(subscription.system_hard_limit_usd);
  if (limit === null) throw new Error('无法读取 hard_limit_usd');
  const usedCents = usage ? asNumber(usage.total_usage) : null;
  const used = usedCents === null ? null : usedCents / 100;
  const windows: UsageWindow[] = used === null ? [] : [makeWindow('billing', '额度', limit > 0 ? (used / limit) * 100 : 0, null, `$${used.toFixed(2)} / $${limit.toFixed(2)}`)];
  return { plan: '按量付费', balance: makeBalance(used === null ? null : limit - used, 'USD'), windows, detail: used === null ? '接口未提供已用量，暂无法计算剩余余额' : null };
};

const fetchRelay = async (relay: Relay, apiKey: string): Promise<Contribution> => {
  const base = normalizeRelayUrl(relay.baseUrl);
  const deadline = AbortSignal.timeout(12_000);
  const headers = { Accept: 'application/json', Authorization: `Bearer ${apiKey}` };
  const query = async (url: string): Promise<JsonAnswer> => {
    try { return await fetchJson(url, headers, deadline); }
    catch (error) {
      if (deadline.aborted) throw error;
      return { ok: false, status: 0, body: null };
    }
  };

  const usage = await query(`${base}/v1/usage`);
  if (usage.ok && usage.body && typeof usage.body === 'object') {
    const record = usage.body as Record<string, unknown>;
    if ('remaining' in record || 'balance' in record || 'subscription' in record || 'quota' in record) {
      return parseSub2Api(record);
    }
  }

  const subscription = await query(`${base}/v1/dashboard/billing/subscription`);
  if (subscription.ok && subscription.body && typeof subscription.body === 'object' && 'hard_limit_usd' in (subscription.body as Record<string, unknown>)) {
    const usageDetail = await query(`${base}/v1/dashboard/billing/usage`);
    return parseDashboardBilling(
      subscription.body as Record<string, unknown>,
      usageDetail.ok && usageDetail.body && typeof usageDetail.body === 'object' ? (usageDetail.body as Record<string, unknown>) : null,
    );
  }

  const newApi = await query(`${base}/api/usage/token/`);
  if (newApi.ok && newApi.body && typeof newApi.body === 'object') {
    const data = ((newApi.body as { data?: Record<string, unknown> }).data ?? newApi.body) as Record<string, unknown>;
    const remaining = asNumber(data.total_available);
    const used = asNumber(data.total_used);
    const granted = asNumber(data.total_granted);
    if (remaining !== null) {
      const total = granted ?? (used !== null ? remaining + used : null);
      return {
        plan: 'New API',
        balance: makeBalance(remaining / 500_000, 'USD'),
        detail: total !== null ? `总额度 $${(total / 500_000).toFixed(2)}` : null,
      };
    }
  }

  throw new Error(
    [usage.status, subscription.status, newApi.status].includes(401)
      ? '认证失败，请检查 API Key 是否有效'
      : [usage.status, subscription.status, newApi.status].includes(403)
        ? '当前 Key 没有查询余额的权限（部分中转站推理密钥与账单查询令牌分离，可在编辑中单独填写查询密钥）'
        : '无法识别余额接口，请检查服务地址及站点是否支持余额查询',
  );
};

const parseHeaderLines = (raw: string): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf(':');
    if (separator <= 0) throw new Error('额外请求头格式应为 Name: value');
    const name = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || /[\r\n]/.test(value)) {
      throw new Error('额外请求头格式不正确');
    }
    headers[name] = value;
  }
  return headers;
};

const redact = (text: string, secret: string): string => (
  secret ? text.split(secret).join('{key}') : text
);

const sanitizeRawBody = (raw: unknown, secret: string): unknown => {
  return sanitizeSecrets(raw, [secret, ...(responseSecrets.getStore() ?? [])]);
};

const fetchCustom = async (
  relay: Relay,
  apiKey: string,
  options: { testMode?: boolean } = {},
): Promise<Contribution & { raw?: unknown }> => {
  const custom = relay.custom;
  if (!custom) throw new Error('自定义接口缺少请求配置');
  validateCustomRequest(custom, { allowEmptyMapping: options.testMode === true });
  if (apiKey && (custom.headers.includes(apiKey) || custom.body.includes(apiKey))) {
    throw new Error('不要把 API Key 写进额外请求头或请求体');
  }
  const headers: Record<string, string> = { Accept: 'application/json', ...parseHeaderLines(custom.headers) };
  const authHeader = custom.authHeader.trim();
  if (authHeader && apiKey) headers[authHeader] = custom.authScheme === 'bearer' ? `Bearer ${apiKey}` : apiKey;
  if (custom.method === 'POST' && custom.body.trim() && !Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = 'application/json';
  }
  const answer = await fetchJson(relay.baseUrl, headers, undefined, {
    method: custom.method,
    body: custom.method === 'POST' && custom.body.trim() ? custom.body : undefined,
  });
  if (!answer.ok) throw new Error(`自定义接口返回 HTTP ${answer.status}`);
  const safeRaw = sanitizeRawBody(answer.body, apiKey);
  if (options.testMode && !hasAnyCustomMapping(custom.mapping)) {
    throw new CustomMappingTestError('已获取接口响应，请在下方点选字段或填写 JSON 路径后保存', safeRaw);
  }
  try {
    return sanitizeSecrets({ ...parseCustomContribution(safeRaw, custom.mapping), raw: safeRaw }, [apiKey]);
  } catch (error) {
    if (options.testMode && safeRaw && typeof safeRaw === 'object') {
      throw new CustomMappingTestError(describeError(error), safeRaw);
    }
    throw error;
  }
};

const assertProviderOrigin = (providerId: string, baseUrl: string): void => {
  const configured = readOpencodeProviderConfigs(resolveOpencodeConfigDir(HOME)).get(providerId)?.baseUrl;
  if (!configured || changesEndpointOrigin(configured, baseUrl)) {
    throw new RequestError(400, '复用密钥仅限供应商已配置的同源地址；请核对供应商地址或改用独立 API Key');
  }
};

const resolveRelayApiKey = (
  relay: Relay,
  credentials: Record<string, Credential>,
  options: { quotaMode?: boolean } = {},
): string | null => {
  if (relay.apiKey) return relay.apiKey;
  if (relay.providerId) {
    if (options.quotaMode) return null;
    const found = credentials[relay.providerId];
    if (found?.key) {
      assertProviderOrigin(relay.providerId, relay.baseUrl);
      return found.key;
    }
    throw new Error(`未在供应商页面找到“${relay.providerId}”的密钥，请先在 OpenChamber 供应商页面配置或改用单独密钥`);
  }
  if (options.quotaMode) return null;
  throw new Error('请填写 API Key');
};

const fetchConnection = async (
  relay: Relay,
  credentials: Record<string, Credential>,
  options: { quotaMode?: boolean; testMode?: boolean } = {},
): Promise<Contribution & { raw?: unknown }> => {
  const apiKey = resolveRelayApiKey(relay, credentials, options);
  if (apiKey === null) return { configured: false };
  return relay.kind === 'custom'
    ? fetchCustom(relay, apiKey, { testMode: options.testMode })
    : fetchRelay(relay, apiKey);
};

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

type BuiltinProvider = {
  id: string;
  name: string;
  credentialIds: string[];
  fetch: (credential: Credential | null) => Promise<Contribution>;
};

/** Add a built-in provider here; no credentials means it is not shown. */
const BUILTIN_PROVIDERS: BuiltinProvider[] = [
  { id: 'command-code', name: 'Command Code', credentialIds: ['command-code', 'commandcode'], fetch: fetchCommandCode },
  { id: 'stepfun', name: 'StepFun', credentialIds: ['stepfun-step-plan', 'stepfun'], fetch: fetchStepfun },
];

const buildProviders = async (
  previous: Provider[],
  credentials: Record<string, Credential>,
  options: { quotaMode?: boolean; providerId?: string } = {},
): Promise<Provider[]> => {
  const relays = readConfig().relays.filter((relay) => relay.enabled !== false);

  const jobs: Array<{ id: string; name: string; run: () => Promise<Contribution> }> = [
    ...BUILTIN_PROVIDERS.map((provider) => ({
      id: provider.id,
      name: provider.name,
      run: () => provider.fetch(firstCredential(credentials, provider.credentialIds)),
    })),
    ...relays.map((relay) => ({
      id: `relay:${relay.id}`,
      name: relay.name,
      run: () => fetchConnection(relay, credentials, { quotaMode: options.quotaMode }),
    })),
  ];

  const providers = await Promise.all(
    jobs.filter((job) => !options.providerId || job.id === options.providerId).map(async (job): Promise<Provider | null> => {
      try {
        const contribution = await job.run();
        if (contribution.configured === false) return null;
        return safeResponse({
          id: job.id,
          name: job.name,
          ok: true,
          plan: contribution.plan ?? null,
          balance: contribution.balance ?? null,
          detail: contribution.detail ?? null,
          windows: contribution.windows ?? [],
          updatedAt: Date.now(),
          stale: false,
        });
      } catch (error) {
        return safeResponse(failedProvider(job.id, job.name, describeError(error), previous.find((provider) => provider.id === job.id)));
      }
    }),
  );

  return providers.filter((provider) => provider !== null);
};

let balanceCredentials: Record<string, Credential> = {};
let balanceFingerprint = '';
const fingerprint = (credentials: Record<string, Credential>, extra: unknown = null): string => createHash('sha256')
  .update(JSON.stringify([Object.entries(credentials).sort(([a], [b]) => a.localeCompare(b)), extra])).digest('hex');
const balanceCache = createBalanceCache(async (previous, providerId) => ({
  fetchedAt: Date.now(), providers: await buildProviders(previous, balanceCredentials, { providerId }),
}));
const syncBalanceCredentials = async (): Promise<void> => {
  const credentials = await readCredentials();
  const origins = [...readOpencodeProviderConfigs(resolveOpencodeConfigDir(HOME))].map(([id, config]) => [id, config.baseUrl]);
  const current = fingerprint(credentials, origins);
  if (current !== balanceFingerprint) {
    balanceCredentials = credentials;
    balanceFingerprint = current;
    balanceCache.invalidate();
  }
};
const getBalances = async (force: boolean, providerId?: string): Promise<BalancesResult> => {
  await syncBalanceCredentials();
  const started = balanceFingerprint;
  const result = await balanceCache.get(force, providerId);
  const returned = balanceFingerprint;
  await syncBalanceCredentials();
  return started === balanceFingerprint && returned === balanceFingerprint ? result : getBalances(false);
};
const quotaCaches = new Map<string, ReturnType<typeof createBalanceCache>>();
const invalidateConfig = (providerId: string): void => {
  configRevision += 1;
  balanceCache.invalidate(providerId);
  for (const cache of quotaCaches.values()) cache.invalidate(providerId);
};

/**
 * The Usage page calls this while it is open. It must use only the credentials
 * OpenChamber approved for the providers listed in `contributes.quota`, not
 * the service's own read of OpenCode's credential store.
 */
const buildQuotaData = async (raw: Record<string, unknown>): Promise<QuotaUsageData> => {
  const started = configRevision;
  try {
    const credentials: Record<string, Credential> = {};
    for (const [id, value] of Object.entries(raw)) {
      const credential = quotaCredential(value);
      if (credential) {
        credentials[id] = credential;
        rememberSecret(credential.key);
      }
    }
    const activeRelays = readConfig().relays.filter((relay) => relay.enabled !== false);
    const quotaRelays = activeRelays.filter((relay) => relay.apiKey.length > 0);
    const configured = quotaRelays.length > 0 || BUILTIN_PROVIDERS.some(
      (provider) => firstCredential(credentials, provider.credentialIds) !== null,
    );
    if (!configured) {
      return {
        ok: false,
        configured: true,
        error: activeRelays.some((relay) => Boolean(relay.providerId))
          ? '复用供应商密钥的接口已在「余额」侧栏与工作状态中生效'
          : '在「余额」面板添加接口，或在 OpenChamber Providers 登录 Command Code/StepFun',
        usage: null,
      };
    }
    const identity = fingerprint(credentials);
    let cache = quotaCaches.get(identity);
    if (!cache) {
      cache = createBalanceCache(async (previous) => ({
        fetchedAt: Date.now(), providers: await buildProviders(previous, credentials, { quotaMode: true }),
      }));
      if (quotaCaches.size >= 8) quotaCaches.delete(quotaCaches.keys().next().value!);
      quotaCaches.set(identity, cache);
    }
    const { providers } = await cache.get(true);
    if (started !== configRevision) return buildQuotaData(raw);
    return safeResponse(buildQuotaUsage({ providers, configured }));
  } catch (error) {
    if (started !== configRevision) return buildQuotaData(raw);
    return { ok: false, configured: true, error: describeError(error), usage: null };
  }
};

function describeError(error: unknown): string {
  if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) return '查询超时，请稍后刷新';
  if (error instanceof TypeError) return '无法连接服务，请检查网络或服务地址';
  return error instanceof Error ? error.message : '查询失败，请稍后重试';
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const json = (res: http.ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(safeResponse(body)));
};

const readBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > 64 * 1024) {
        failed = true;
        chunks.length = 0;
        reject(new RequestError(413, '提交内容过大，请缩短字段后重试'));
      } else chunks.push(chunk);
    });
    req.on('error', () => reject(new RequestError(400, '请求中断，请重试')));
    req.on('end', () => {
      if (failed) return;
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        resolve(parsed as Record<string, unknown>);
      } catch { reject(new RequestError(400, '请求内容必须是有效的 JSON 对象')); }
    });
  });

const publicRelay = (relay: Relay) => ({
  id: relay.id,
  name: relay.name,
  baseUrl: relay.baseUrl,
  hasKey: relay.apiKey.length > 0,
  ...(relay.providerId ? { providerId: relay.providerId } : {}),
  enabled: relay.enabled !== false,
  kind: relay.kind ?? 'auto',
  ...(relay.kind === 'custom' && relay.custom ? {
    custom: {
      ...relay.custom,
      headers: redact(relay.custom.headers, relay.apiKey),
      body: redact(relay.custom.body, relay.apiKey),
    },
  } : {}),
});

const field = (body: Record<string, unknown>, key: string, max: number): string => {
  const value = typeof body[key] === 'string' ? body[key].trim() : '';
  if (value.length > max) throw new RequestError(400, `${key} 长度超出限制`);
  return value;
};

const nestedText = (record: Record<string, unknown>, key: string, max: number, fallback = ''): string => {
  const value = record[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw new RequestError(400, `${key} 必须是文本`);
  if (value.length > max) throw new RequestError(400, `${key} 长度超出限制`);
  return value;
};

const customRequest = (
  body: Record<string, unknown>,
  apiKey: string,
  options: { allowEmptyMapping?: boolean } = {},
): CustomRequest => {
  const raw = body.custom;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RequestError(400, '缺少自定义接口配置');
  const record = raw as Record<string, unknown>;
  const rawMapping = record.mapping;
  if (!rawMapping || typeof rawMapping !== 'object' || Array.isArray(rawMapping)) throw new RequestError(400, '缺少响应字段映射');
  const mapping = rawMapping as Record<string, unknown>;
  const request: CustomRequest = {
    method: record.method === 'POST' ? 'POST' : 'GET',
    authHeader: nestedText(record, 'authHeader', 100, 'Authorization').trim(),
    authScheme: record.authScheme === 'raw' ? 'raw' : 'bearer',
    headers: nestedText(record, 'headers', 8_000),
    body: nestedText(record, 'body', 16_000),
    mapping: {
      balancePath: nestedText(mapping, 'balancePath', 300).trim(),
      unit: nestedText(mapping, 'unit', 20, 'USD').trim() || 'USD',
      usedPath: nestedText(mapping, 'usedPath', 300).trim(),
      limitPath: nestedText(mapping, 'limitPath', 300).trim(),
      usedPercentPath: nestedText(mapping, 'usedPercentPath', 300).trim(),
      resetAtPath: nestedText(mapping, 'resetAtPath', 300).trim(),
      planPath: nestedText(mapping, 'planPath', 300).trim(),
      detailPath: nestedText(mapping, 'detailPath', 300).trim(),
      windowLabel: nestedText(mapping, 'windowLabel', 40, '额度').trim() || '额度',
    },
  };
  try { validateCustomRequest(request, options); }
  catch (error) { throw new RequestError(400, error instanceof Error ? error.message : '自定义接口配置不正确'); }
  if (apiKey && (request.headers.includes(apiKey) || request.body.includes(apiKey))) {
    throw new RequestError(400, '不要把 API Key 写进额外请求头或请求体');
  }
  return request;
};

const resolveRelay = (
  body: Record<string, unknown>,
  config: { relays: Relay[] },
  options: { forTest?: boolean } = {},
): Relay => {
  const id = field(body, 'id', 128);
  const stored = id ? config.relays.find((relay) => relay.id === id) : undefined;
  if (id && !stored) throw new RequestError(404, '此接口已移除，请重新打开管理页面');
  const kind = body.kind === 'custom' ? 'custom' : 'auto';
  let baseUrl: string;
  try {
    baseUrl = kind === 'custom'
      ? normalizeEndpointUrl(field(body, 'baseUrl', 4096))
      : normalizeRelayUrl(field(body, 'baseUrl', 2048));
  } catch (error) { throw new RequestError(400, describeError(error)); }

  const rawProviderId = field(body, 'providerId', 120);
  if (rawProviderId && !VALID_PROVIDER_ID.test(rawProviderId)) {
    throw new RequestError(400, '供应商标识格式不正确');
  }

  let apiKey = '';
  let providerId: string | undefined;
  const typedKey = field(body, 'apiKey', 4096);
  rememberSecret(typedKey);
  const originChanged = stored
    ? (stored.kind === 'custom' || kind === 'custom'
      ? changesEndpointOrigin(stored.baseUrl, baseUrl)
      : changesRelayOrigin(stored.baseUrl, baseUrl))
    : false;
  if (rawProviderId) {
    if (originChanged) throw new RequestError(400, '更换接口地址时，请重新填写 API Key');
    assertProviderOrigin(rawProviderId, baseUrl);
    providerId = rawProviderId;
    apiKey = '';
  } else {
    if (!typedKey && stored?.apiKey && originChanged) {
      throw new RequestError(400, '更换接口地址时，请重新填写 API Key');
    }
    apiKey = typedKey || stored?.apiKey || '';
    if (!apiKey) throw new RequestError(400, '请填写 API Key');
  }

  const enabled = typeof body.enabled === 'boolean' ? body.enabled : (stored?.enabled ?? true);
  const custom = kind === 'custom'
    ? customRequest(body, apiKey, { allowEmptyMapping: options.forTest === true })
    : undefined;

  return {
    id: stored?.id ?? randomUUID(),
    name: field(body, 'name', 60),
    baseUrl,
    apiKey,
    ...(providerId ? { providerId } : {}),
    enabled,
    kind,
    ...(custom ? { custom } : {}),
  };
};

const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
  if (req.headers.authorization !== `Bearer ${token}`) throw new RequestError(401, 'unauthorized');
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/health' && req.method === 'GET') {
    json(res, 200, { ok: true });
  } else if (url.pathname === '/balances' && req.method === 'GET') {
    json(res, 200, await getBalances(url.searchParams.get('refresh') === '1', url.searchParams.get('provider') || undefined));
  } else if (url.pathname === '/opencode-providers' && req.method === 'GET') {
    const [storeCredentials, configs] = await Promise.all([
      readStoreCredentials(),
      Promise.resolve(readOpencodeProviderConfigs(resolveOpencodeConfigDir(HOME))),
    ]);
    for (const credential of Object.values(storeCredentials)) rememberSecret(credential.key);
    for (const config of configs.values()) if (config.inlineApiKey) rememberSecret(config.inlineApiKey);
    json(res, 200, {
      providers: listOpencodeProviderCandidates(configs, Object.keys(storeCredentials)),
    });
  } else if (url.pathname === '/quota' && req.method === 'POST') {
    const body = await readBody(req);
    const request = readQuotaRequest(body);
    if (!request) {
      json(res, 400, { ok: false, error: { message: 'invalid quota request' } });
      return;
    }
    json(res, 200, { ok: true, data: await buildQuotaData(request.credentials) });
  } else if (url.pathname === '/relays' && req.method === 'GET') {
    await readCredentials();
    json(res, 200, { relays: readConfig().relays.map(publicRelay) });
  } else if (url.pathname === '/relays/test' && req.method === 'POST') {
    const body = await readBody(req);
    const credentials = await readCredentials();
    const relay = resolveRelay(body, readConfig(), { forTest: true });
    try {
      const contribution = await fetchConnection(relay, credentials, { testMode: true });
      json(res, 200, { ok: true, baseUrl: relay.baseUrl, ...contribution });
    } catch (error) {
      if (error instanceof CustomMappingTestError) {
        json(res, 200, { ok: false, error: error.message, raw: error.raw });
      } else {
        json(res, 200, { ok: false, error: describeError(error) });
      }
    }
  } else if (url.pathname === '/relays/toggle' && req.method === 'POST') {
    const body = await readBody(req);
    const id = field(body, 'id', 128);
    if (!id) throw new RequestError(400, '缺少接口编号');
    await readCredentials();
    const config = readConfig();
    const target = config.relays.find((relay) => relay.id === id);
    if (!target) throw new RequestError(404, '此接口已移除，请重新打开管理页面');
    target.enabled = Boolean(body.enabled);
    writeConfig(config);
    invalidateConfig(`relay:${id}`);
    json(res, 200, { relays: config.relays.map(publicRelay) });
  } else if (url.pathname === '/relays' && req.method === 'POST') {
    const body = await readBody(req);
    const credentials = await readCredentials();
    const config = readConfig();
    const relay = resolveRelay(body, config);
    if (!relay.name) throw new RequestError(400, '请填写接口名称');
    if (relay.providerId && relay.kind === 'custom' && relay.custom) {
      const resolvedKey = credentials[relay.providerId]?.key ?? '';
      if (resolvedKey && (relay.custom.headers.includes(resolvedKey) || relay.custom.body.includes(resolvedKey))) {
        throw new RequestError(400, '不要把 API Key 写进额外请求头或请求体');
      }
    }
    const index = config.relays.findIndex((item) => item.id === relay.id);
    if (index >= 0) config.relays[index] = relay;
    else config.relays.push(relay);
    writeConfig(config);
    invalidateConfig(`relay:${relay.id}`);
    json(res, 200, { relays: config.relays.map(publicRelay) });
  } else if (url.pathname === '/relays' && req.method === 'DELETE') {
    const id = url.searchParams.get('id');
    if (!id) throw new RequestError(400, '缺少接口编号');
    await readCredentials();
    const config = readConfig();
    config.relays = config.relays.filter((relay) => relay.id !== id);
    writeConfig(config);
    invalidateConfig(`relay:${id}`);
    json(res, 200, { relays: config.relays.map(publicRelay) });
  } else throw new RequestError(404, 'not-found');
};

const server = http.createServer((req, res) => {
  responseSecrets.run(new Set(), () => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.headersSent && !res.destroyed) {
        json(res, error instanceof RequestError ? error.status : 500, {
          error: error instanceof RequestError ? error.message : '本地服务处理失败，请重试',
        });
      }
    });
  });
});
server.listen(port, '127.0.0.1');
