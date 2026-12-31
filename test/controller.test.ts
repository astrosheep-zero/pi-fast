import assert from "node:assert/strict";
import test from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { parseServiceTierSettings, ServiceTierController } from "../src/core/index.ts";

function makeModel(provider: string, id: string, api: Api = "openai-responses"): Model<Api> {
  return {
    id,
    name: `${id} (${provider})`,
    api,
    provider,
    baseUrl: provider === "openai-codex" ? "https://chatgpt.com/backend-api" : "https://gateway.example.com/v1",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    contextWindow: 400000,
    maxTokens: 128000,
  };
}

function makeAssistantMessage(provider: string, model: string, api: Api): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "OK" }],
    api,
    provider,
    model,
    usage: {
      input: 100_000,
      output: 10_000,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 110_000,
      cost: { input: 0.2, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.3, totalFromProvider: false },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

test("ServiceTierController correlates in-flight payload/echo atomically and rewrites 2x cost", () => {
  const codexFor = makeModel("codex-for", "gpt-6.2-sol");
  const ccAnt = makeModel("cc-ant", "claude-opus-5-6", "anthropic-messages");
  const controller = new ServiceTierController({
    settings: parseServiceTierSettings({ serviceTier: { providers: { "codex-for": { catalog: false } } } }),
    getFlagRaw: () => "fast",
  });

  // Injects wire service_tier: "priority"
  const prepared = controller.preparePayload(codexFor, { model: "gpt-6.2-sol", input: [] });
  assert.equal(prepared.payload?.service_tier, "priority");

  // Echo from a different model is ignored; echo "default" from matching model falls back to injected "priority"
  controller.observeStreamEvent("cc-ant", "claude-opus-5-6", {
    type: "response.completed",
    response: { service_tier: "ultrafast" },
  });
  controller.observeStreamEvent("codex-for", "gpt-6.2-sol", {
    type: "response.completed",
    response: { service_tier: "default" },
  });

  const rewritten = controller.finalizeMessage(
    makeAssistantMessage("codex-for", "gpt-6.2-sol", "openai-responses"),
    () => codexFor,
  );
  assert.ok(rewritten);
  assert.ok(Math.abs(rewritten.usage.cost.total - 0.6) < 1e-12);

  // Disabled provider payload is untouched and never inherits previous in-flight state
  assert.deepEqual(controller.preparePayload(ccAnt, { model: "claude-opus-5-6", messages: [] }), {});
  assert.equal(
    controller.finalizeMessage(makeAssistantMessage("cc-ant", "claude-opus-5-6", "anthropic-messages"), () => ccAnt),
    undefined,
  );
});

test("ServiceTierController /fast command enforces probed catalog capabilities and reports unavailable status truthfully", async () => {
  const codexFor = makeModel("codex-for", "gpt-6.2-sol");
  const controller = new ServiceTierController({
    settings: parseServiceTierSettings({ serviceTier: { providers: { "codex-for": { catalog: true } } } }),
    fetcher: (async () =>
      new Response(
        JSON.stringify({
          models: [{ slug: "gpt-6.2-sol", service_tiers: [{ id: "priority", name: "Fast", description: "2x speed" }] }],
        }),
        { status: 200 },
      )) as typeof fetch,
  });

  // Unsupported tier rejected after probing catalog
  const bad = await controller.executeCommand("ultrafast", codexFor, async () => ({ apiKey: "sk-test" }));
  assert.equal(bad.level, "warning");
  assert.match(bad.message, /does not support "ultrafast"/);
  assert.equal(controller.getActiveWireTier(codexFor), undefined);

  // Empty toggle turns priority on, second toggle turns off
  const on = await controller.executeCommand("", codexFor, async () => ({ apiKey: "sk-test" }));
  assert.equal(on.overridesChanged, true);
  assert.equal(controller.getActiveWireTier(codexFor), "priority");

  const status = await controller.executeCommand("status", codexFor, async () => ({ apiKey: "sk-test" }));
  assert.match(status.message, /fast \[session\]/);
  assert.match(status.message, /2x speed/);

  const off = await controller.executeCommand("", codexFor, async () => ({ apiKey: "sk-test" }));
  assert.equal(off.overridesChanged, true);
  assert.equal(controller.getActiveWireTier(codexFor), undefined);

  // Unavailable catalog reports "unavailable" instead of "unprobed"
  const offline = new ServiceTierController({
    settings: parseServiceTierSettings({ serviceTier: { providers: { "codex-for": { catalog: true } } } }),
    fetcher: (async () => new Response("down", { status: 503 })) as typeof fetch,
  });
  const offlineStatus = await offline.executeCommand("status", codexFor, async () => ({ apiKey: "sk-test" }));
  assert.match(offlineStatus.message, /catalog: unavailable/);
});
