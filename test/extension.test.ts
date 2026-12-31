import assert from "node:assert/strict";
import test from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createFastExtension, parseServiceTierSettings, STATE_ENTRY_TYPE, STATUS_KEY } from "../src/index.ts";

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

function createHarness(opts: {
  settings: Record<string, unknown>;
  flags?: Record<string, string | boolean | undefined>;
  env?: NodeJS.ProcessEnv;
  initialModel: Model<Api>;
  models?: Model<Api>[];
  initialBranch?: Array<{ type: string; customType?: string; data?: unknown }>;
}) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const registeredFlags = new Set<string>();
  const flagValues = new Map<string, string | boolean | undefined>(Object.entries(opts.flags ?? {}));
  const branch = [...(opts.initialBranch ?? [])];
  const statuses = new Map<string, string | undefined>();
  const notifications: Array<{ message: string; level?: string }> = [];
  const models = opts.models ?? [opts.initialModel];
  let activeModel = opts.initialModel;

  const pi = {
    registerFlag: (name: string) => registeredFlags.add(name),
    getFlag: (name: string) => flagValues.get(name),
    on: (event: string, handler: (...args: any[]) => any) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    registerCommand: (name: string, cmd: { handler: (args: string, ctx: any) => Promise<void> }) => {
      commands.set(name, cmd);
    },
    appendEntry: (customType: string, data?: unknown) => branch.push({ type: "custom", customType, data }),
  } as unknown as ExtensionAPI;

  const ctx = {
    hasUI: true,
    get model() {
      return activeModel;
    },
    ui: {
      theme: { fg: (tone: string, text: string) => `<${tone}:${text}>` },
      setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
      notify: (message: string, level?: string) => notifications.push({ message, level }),
    },
    sessionManager: { getBranch: () => branch },
    modelRegistry: {
      find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
      getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "sk-test", headers: {} }),
    },
  } as unknown as ExtensionContext;

  createFastExtension({
    loadSettings: () => parseServiceTierSettings(opts.settings),
    env: opts.env ?? {},
  })(pi);

  const emit = async (event: string, payload: unknown) => {
    let result: unknown;
    for (const handler of handlers.get(event) ?? []) {
      const out = await handler(payload, ctx);
      if (out !== undefined) result = out;
    }
    return result;
  };

  return {
    registeredFlags,
    statuses,
    notifications,
    branch,
    setModel: (next: Model<Api>) => {
      const previousModel = activeModel;
      activeModel = next;
      return emit("model_select", { type: "model_select", model: next, previousModel, source: "set" });
    },
    runFast: (args = "") => commands.get("fast")!.handler(args, ctx),
    emit,
  };
}

test("Pi adapter wires flags, statusline, NO_COLOR, session persistence, and message_end cost rewrite", async () => {
  const codexFor = makeModel("codex-for", "gpt-6.2-sol");
  const ccAnt = makeModel("cc-ant", "claude-opus-5-6", "anthropic-messages");

  const h = createHarness({
    settings: { serviceTier: { providers: { "codex-for": { catalog: false } } } },
    flags: { DEFAULT_SERVICE_TIER: "fast" },
    initialModel: codexFor,
    models: [codexFor, ccAnt],
  });

  assert.ok(h.registeredFlags.has("default-service-tier"));
  assert.ok(h.registeredFlags.has("DEFAULT_SERVICE_TIER"));

  await h.emit("session_start", { type: "session_start", reason: "startup" });
  assert.equal(h.statuses.get(STATUS_KEY), "<warning:⚡fast>");

  const payload = (await h.emit("before_provider_request", {
    type: "before_provider_request",
    payload: { model: "gpt-6.2-sol", input: [] },
  })) as Record<string, unknown>;
  assert.equal(payload.service_tier, "priority");

  const msg: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: "OK" }],
    api: "openai-responses",
    provider: "codex-for",
    model: "gpt-6.2-sol",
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
  const out = (await h.emit("message_end", { type: "message_end", message: msg })) as { message: AssistantMessage };
  assert.ok(Math.abs(out.message.usage.cost.total - 0.6) < 1e-12);

  // /fast off persists session entry and clears statusline
  await h.runFast("off");
  assert.equal(h.statuses.get(STATUS_KEY), undefined);
  assert.equal(h.branch.at(-1)?.customType, STATE_ENTRY_TYPE);

  // Model switch to disabled provider clears statusline
  await h.runFast("on");
  assert.equal(h.statuses.get(STATUS_KEY), "<warning:⚡fast>");
  await h.setModel(ccAnt);
  assert.equal(h.statuses.get(STATUS_KEY), undefined);
});

test("Pi adapter respects env DEFAULT_SERVICE_TIER, session resume override, and NO_COLOR", async () => {
  const codex = makeModel("openai-codex", "gpt-6.1-sol", "openai-codex-responses");
  const h = createHarness({
    settings: { serviceTier: { providers: { "openai-codex": { catalog: false } } } },
    env: { DEFAULT_SERVICE_TIER: "fast", NO_COLOR: "1" },
    initialModel: codex,
    initialBranch: [{ type: "custom", customType: STATE_ENTRY_TYPE, data: { overrides: { "openai-codex": "off" } } }],
  });

  await h.emit("session_start", { type: "session_start", reason: "resume" });
  assert.equal(h.statuses.get(STATUS_KEY), undefined);

  await h.runFast("");
  assert.equal(h.statuses.get(STATUS_KEY), "⚡fast");
});
