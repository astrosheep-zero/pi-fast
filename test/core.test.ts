import assert from "node:assert/strict";
import test from "node:test";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import {
  buildCatalogUrl,
  CatalogCache,
  CODEX_CLIENT_VERSION,
  extractChatGptAccountId,
  getServiceTierMultiplier,
  normalizeTierInput,
  parseCodexCatalog,
  parseServiceTierSettings,
  recalculateUsageCost,
  resolveBilledTier,
  resolveEffectiveTier,
} from "../src/core/index.ts";

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    api: "openai-responses",
    provider: "codex-for",
    baseUrl: "https://gateway.example.com/v1",
    reasoning: true,
    input: ["text", "image"],
    cost: {
      input: 2,
      output: 10,
      cacheRead: 0.1,
      cacheWrite: 2.5,
      tiers: [{ inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
    },
    contextWindow: 400000,
    maxTokens: 128000,
    ...overrides,
  };
}

function fakeJwt(payload: Record<string, unknown>): string {
  const b64 = (obj: Record<string, unknown>) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "RS256" })}.${b64(payload)}.sig`;
}

test("tier normalization and billed-tier fallback handle Codex default/auto echoes", () => {
  assert.equal(normalizeTierInput("fast"), "priority");
  assert.equal(normalizeTierInput("PRIORITY"), "priority");
  assert.equal(normalizeTierInput("on"), "priority");
  assert.equal(normalizeTierInput("standard"), "off");
  assert.equal(normalizeTierInput("ultrafast"), "ultrafast");
  assert.equal(normalizeTierInput("flex"), "flex");
  assert.equal(normalizeTierInput("turbo"), undefined);

  assert.equal(resolveBilledTier("default", "priority"), "priority");
  assert.equal(resolveBilledTier("auto", "priority"), "priority");
  assert.equal(resolveBilledTier("fast", undefined), "priority");
  assert.equal(resolveBilledTier("ultrafast", "priority"), "ultrafast");
  assert.equal(resolveBilledTier("default", undefined), undefined);
});

test("recalculateUsageCost scales long-context tiers accurately and never double-multiplies", () => {
  const model = makeModel();
  const usage: Usage = {
    input: 1_000_000,
    output: 100_000,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 1_100_000,
    cost: { input: 4, output: 1.5, cacheRead: 0, cacheWrite: 0, total: 5.5, totalFromProvider: false },
  };

  const doubled = recalculateUsageCost(model, usage, "priority");
  assert.ok(doubled);
  assert.equal(doubled.input, 8);
  assert.equal(doubled.output, 3);
  assert.equal(doubled.total, 11);

  assert.equal(recalculateUsageCost(model, { ...usage, cost: doubled }, "priority"), undefined);
  assert.equal(
    recalculateUsageCost(model, { ...usage, cost: { ...usage.cost, totalFromProvider: true } }, "priority"),
    undefined,
  );

  assert.equal(getServiceTierMultiplier("gpt-5.5", "priority"), 2.5);
  assert.equal(getServiceTierMultiplier("gpt-6.2-sol", "ultrafast", undefined, Date.UTC(2026, 11, 31)), 3);
  assert.equal(getServiceTierMultiplier("gpt-6.2-sol", "ultrafast", undefined, Date.UTC(2027, 2, 1)), 6);
  assert.equal(getServiceTierMultiplier("gpt-6.1-sol", "ultrafast", undefined, Date.UTC(2026, 11, 31)), 6);
  assert.equal(getServiceTierMultiplier("gpt-6.2-sol", "priority", { priority: 1.5 }), 1.5);
});

test("resolveEffectiveTier enforces strict precedence and provider opt-in (including unified providers.<id>.serviceTier)", () => {
  const settings = parseServiceTierSettings({
    serviceTier: {
      default: "flex",
      providers: {
        legacy: true,
      },
    },
    providers: {
      "openai-codex": { serviceTier: true },
      "codex-for": { serviceTier: { default: "fast", catalog: true } },
      disabled: { serviceTier: false },
      legacy: { serviceTier: false },
    },
  });

  assert.equal(settings.providers.legacy, undefined);

  assert.equal(
    resolveEffectiveTier({
      provider: "cc-ant",
      settings,
      sessionOverrides: { "cc-ant": "priority" },
      flagValue: "priority",
      envValue: "priority",
    }).enabled,
    false,
  );
  assert.equal(
    resolveEffectiveTier({
      provider: "openai-codex",
      settings,
      sessionOverrides: {},
      flagValue: undefined,
      envValue: undefined,
    }).tier,
    "flex",
  );
  assert.equal(
    resolveEffectiveTier({
      provider: "codex-for",
      settings,
      sessionOverrides: {},
      flagValue: undefined,
      envValue: undefined,
    }).tier,
    "priority",
  );
  assert.equal(
    resolveEffectiveTier({
      provider: "codex-for",
      settings,
      sessionOverrides: {},
      flagValue: undefined,
      envValue: "off",
    }).tier,
    "off",
  );
  assert.equal(
    resolveEffectiveTier({
      provider: "codex-for",
      settings,
      sessionOverrides: {},
      flagValue: "ultrafast",
      envValue: "off",
    }).tier,
    "ultrafast",
  );
  assert.equal(
    resolveEffectiveTier({
      provider: "codex-for",
      settings,
      sessionOverrides: { "codex-for": "off" },
      flagValue: "ultrafast",
      envValue: "priority",
    }).tier,
    "off",
  );
});

test("catalog URL/JWT/parsing and explicit idle/loaded/unavailable state transitions", async () => {
  assert.equal(
    buildCatalogUrl({ provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" }),
    `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`,
  );
  assert.equal(
    buildCatalogUrl({ provider: "codex-for", api: "openai-responses", baseUrl: "https://gateway.example.com/v1/" }),
    `https://gateway.example.com/v1/models?client_version=${CODEX_CLIENT_VERSION}`,
  );

  const token = fakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } });
  assert.equal(extractChatGptAccountId(token), "acct-123");
  assert.equal(parseCodexCatalog({ data: [{ id: "gpt-6.2-sol" }] }), undefined);

  let calls = 0;
  let capturedHeaders: Record<string, string> = {};
  const cache = new CatalogCache({
    fetcher: (async (_url, init) => {
      calls++;
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({
          models: [
            { slug: "gpt-6.1-sol", service_tiers: [], additional_speed_tiers: ["fast"] },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });

  const model = { provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" };
  assert.equal(cache.getState("openai-codex").status, "idle");
  const state = await cache.ensure(model, async () => ({ apiKey: token }));
  await cache.ensure(model, async () => ({ apiKey: token }));
  assert.equal(state.status, "loaded");
  assert.equal(calls, 1);
  assert.equal(capturedHeaders["chatgpt-account-id"], "acct-123");
  assert.deepEqual(cache.getAllowedTiers("openai-codex", "gpt-6.1-sol"), ["priority"]);

  const failing = new CatalogCache({ fetcher: (async () => new Response("err", { status: 500 })) as typeof fetch });
  assert.equal((await failing.ensure(model, async () => ({ apiKey: token }))).status, "unavailable");
});
