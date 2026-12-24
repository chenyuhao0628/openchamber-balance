import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildQuotaUsage, quotaCredential, readQuotaRequest } from "../src/service/quota.ts";
import type { Provider } from "../src/shared/types.ts";
import { QUOTA_PROVIDER_WINDOWS_MAX, quotaProviderIdOf, readQuotaProviderRequest } from "@openchamber/sdk";
import { quotaProviderSchemasV1 } from "@openchamber/sdk/schemas";

const provider = (overrides: Partial<Provider>): Provider => ({
  id: "provider",
  name: "Provider",
  ok: true,
  plan: null,
  balance: null,
  detail: null,
  windows: [],
  updatedAt: 1,
  stale: false,
  ...overrides,
});

test("quota request parses only the supported wire call", () => {
  const valid = {
    v: 1,
    requestId: "req-1",
    method: "usage.read",
    provider: "ext-balance",
    input: { credentials: { "command-code": { type: "api", key: "secret" } } },
  };
  assert.deepEqual(readQuotaRequest(valid), {
    requestId: "req-1",
    provider: "ext-balance",
    credentials: { "command-code": { type: "api", key: "secret" } },
  });
  assert.equal(readQuotaRequest({ ...valid, v: 2 }), null);
  assert.equal(readQuotaRequest({ ...valid, method: "usage.write" }), null);
  assert.equal(readQuotaRequest({ ...valid, input: { credentials: [] } }), null);
  assert.equal(readQuotaRequest({ ...valid, input: { credentials: { x: null } } }), null);
});

test("quota credentials keep only what the service can use", () => {
  assert.deepEqual(quotaCredential({ type: "api", key: "sk-1", metadata: { org: "x" } }), {
    key: "sk-1",
    kind: "api",
  });
  assert.deepEqual(quotaCredential({ type: "oauth", access: "token", refresh: "r" }), {
    key: "token",
    kind: "oauth",
  });
  assert.equal(quotaCredential({ type: "api", key: "" }), null);
  assert.equal(quotaCredential("secret"), null);
});

test("quota usage maps providers, windows, balances and partial failures", () => {
  const data = buildQuotaUsage({
    configured: true,
    providers: [
      provider({
        id: "command-code",
        name: "Command Code",
        plan: "Pro",
        windows: [
          {
            key: "five-hour",
            label: "5 小时",
            usedPercent: 42,
            remainingPercent: 58,
            resetAt: 1_800_000_000_000,
            resetAtText: "later",
            detail: "21 / 50",
          },
        ],
      }),
      provider({
        id: "stepfun",
        name: "StepFun",
        plan: "预付费",
        balance: { value: 12.5, label: "$12.50", unit: "USD" },
      }),
      provider({
        id: "relay:one",
        name: "Relay One",
        ok: false,
        error: "查询超时",
      }),
    ],
  });

  assert.equal(data.ok, true);
  assert.equal(data.configured, true);
  assert.equal(data.planLabel, "Pro · 预付费");
  assert.equal(data.usage?.windows["Command Code · 5 小时"].usedPercent, 42);
  assert.equal(data.usage?.windows["Command Code · 5 小时"].valueLabel, "21 / 50");
  assert.equal(data.usage?.windows["Command Code · 5 小时"].resetAt, 1_800_000_000_000);
  assert.equal(data.usage?.windows["StepFun · 余额"].usedPercent, null);
  assert.equal(data.usage?.windows["StepFun · 余额"].valueLabel, "$12.50");
  assert.equal(data.usage?.windows["Relay One · 状态"].valueLabel, "查询超时");
  assert.match(data.error ?? "", /Relay One：查询超时/);
});

test("quota usage stays empty and unconfigured when nothing is configured", () => {
  const data = buildQuotaUsage({ providers: [], configured: false });
  assert.equal(data.ok, false);
  assert.equal(data.configured, false);
  assert.equal(data.usage, null);
  assert.equal(data.error, undefined);
});

test("the manifest declares the quota role for the 2.7 host", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as {
    version: string;
    openchamber: {
      engines: { openchamber: string };
      contributes: {
        service: { provides?: string[] };
        quota?: { providers?: string[] };
      };
    };
  };
  assert.equal(manifest.version, "0.5.2");
  assert.equal(manifest.openchamber.engines.openchamber, ">=2.7.0");
  assert.deepEqual(manifest.openchamber.contributes.service.provides, ["quota"]);
  assert.deepEqual(manifest.openchamber.contributes.quota?.providers, [
    "command-code",
    "commandcode",
    "stepfun-step-plan",
    "stepfun",
  ]);
});

test('SDK contract documents the static credential gate and one extension card', () => {
  const contract = readFileSync(new URL('../node_modules/@openchamber/sdk/GUEST_SERVICES.md', import.meta.url), 'utf8');
  assert.match(contract, /The card is configured when OpenCode holds at least one listed credential, and always when the list is empty/);
  assert.match(contract, /the service is not called/);
  assert.equal(quotaProviderIdOf('balance'), 'ext-balance');
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const configured = (credentials: Record<string, unknown>): boolean => manifest.openchamber.contributes.quota.providers.some((id: string) => id in credentials);
  assert.equal(configured({ 'synthetic-custom': { type: 'api', key: 'fixture' } }), false);
  assert.equal(configured({ stepfun: { type: 'api', key: 'fixture' } }), true);
  assert.ok(readQuotaProviderRequest(JSON.stringify({ v: 1, requestId: 'fixture', method: 'usage.read', provider: 'ext-balance', input: { credentials: {} } })));
});

test('quota stale windows explicitly show historical data and its successful time', () => {
  const data = buildQuotaUsage({ configured: true, providers: [provider({
    ok: false, stale: true, error: 'offline', balance: { label: '$9.00', value: 9, unit: 'USD' }, updatedAt: 1_800_000_000_000,
  })] });
  assert.equal(data.ok, false);
  assert.match(data.usage!.windows['Provider · 余额（历史）'].valueLabel!, /上次成功 2027-01-15T08:00:00.000Z · \$9.00/);
  assert.equal(quotaProviderSchemasV1.usage.safeParse(data).success, true);
});

test('quota window cap reserves a visible truncation notice and remains SDK-valid', () => {
  const data = buildQuotaUsage({ configured: true, providers: Array.from({ length: 40 }, (_, i) => provider({ name: `Provider ${i}` })) });
  assert.equal(Object.keys(data.usage!.windows).length, QUOTA_PROVIDER_WINDOWS_MAX);
  assert.match(data.usage!.windows['余额 · 显示限制'].valueLabel!, /已省略 9 项/);
  assert.match(data.error!, /超过 32 项/);
  assert.equal(quotaProviderSchemasV1.usage.safeParse(data).success, true);
  const exact = buildQuotaUsage({ configured: true, providers: Array.from({ length: 32 }, (_, i) => provider({ name: `Provider ${i}` })) });
  assert.equal(exact.error, undefined);
});

test('fractional resetAt timestamps round to valid integer milliseconds for SDK 2.10 quota schema', () => {
  const data = buildQuotaUsage({
    configured: true,
    providers: [provider({
      windows: [{
        key: 'cycle',
        label: 'Cycle',
        usedPercent: 25,
        remainingPercent: 75,
        resetAt: 1_800_000_000_123.45,
        resetAtText: null,
        detail: null,
      }],
    })],
  });
  assert.equal(data.usage!.windows['Provider · Cycle'].resetAt, 1_800_000_000_123);
  assert.equal(quotaProviderSchemasV1.usage.safeParse(data).success, true);
});
