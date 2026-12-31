import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  isRecord,
  normalizeTierInput,
  ServiceTierController,
  type ActiveServiceTier,
  type CatalogAuth,
  type ServiceTierSelection,
  type ServiceTierSettings,
} from "./core/index.ts";

export const STATUS_KEY = "pi-fast";
export const STATE_ENTRY_TYPE = "pi-fast:state";
const FLAG_PRIMARY = "default-service-tier";
const FLAG_ALIAS = "DEFAULT_SERVICE_TIER";

interface PersistedState {
  overrides?: Record<string, ServiceTierSelection>;
}

export interface FastExtensionOptions {
  loadSettings: () => ServiceTierSettings;
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
  now?: () => number;
}

function readPersistedOverrides(ctx: ExtensionContext): Record<string, ServiceTierSelection> {
  const overrides: Record<string, ServiceTierSelection> = {};
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== STATE_ENTRY_TYPE) continue;
    const data = entry.data as PersistedState | undefined;
    if (!data || !isRecord(data.overrides)) continue;
    for (const [provider, rawTier] of Object.entries(data.overrides)) {
      const tier = normalizeTierInput(rawTier);
      if (tier !== undefined) overrides[provider] = tier;
    }
  }
  return overrides;
}

function renderStatus(tier: ActiveServiceTier | undefined, ctx: ExtensionContext, env: NodeJS.ProcessEnv): string | undefined {
  if (!tier) return undefined;
  const label = tier === "priority" ? "⚡fast" : tier === "ultrafast" ? "⚡ultrafast" : "flex";
  if (env.NO_COLOR !== undefined) return label;
  const tone = tier === "priority" ? "warning" : tier === "ultrafast" ? "accent" : "muted";
  return ctx.ui.theme.fg(tone, label);
}

async function resolveModelAuth(ctx: ExtensionContext, model: Model<Api>): Promise<CatalogAuth> {
  const resolved = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  return resolved.ok ? { apiKey: resolved.apiKey, headers: resolved.headers } : {};
}

export function createFastExtension(options: FastExtensionOptions) {
  return function piFastExtension(pi: ExtensionAPI): void {
    const env = options.env ?? process.env;
    let currentCtx: ExtensionContext | undefined;
    let warnedInvalidDefault = false;

    pi.registerFlag(FLAG_PRIMARY, {
      description: "Default service tier for enabled providers (off, fast, priority, ultrafast, flex)",
      type: "string",
    });
    pi.registerFlag(FLAG_ALIAS, {
      description: "Alias of --default-service-tier",
      type: "string",
    });

    const getFlagRaw = (): string | undefined => {
      const primary = pi.getFlag(FLAG_PRIMARY);
      if (typeof primary === "string" && primary.trim()) return primary;
      const alias = pi.getFlag(FLAG_ALIAS);
      return typeof alias === "string" && alias.trim() ? alias : undefined;
    };

    const controller = new ServiceTierController({
      settings: options.loadSettings(),
      fetcher: options.fetcher,
      now: options.now,
      getFlagRaw,
      getEnvRaw: () => env.DEFAULT_SERVICE_TIER,
    });

    const paintStatus = (ctx: ExtensionContext): void => {
      if (!ctx.hasUI) return;
      ctx.ui.setStatus(STATUS_KEY, renderStatus(controller.getActiveWireTier(ctx.model), ctx, env));
    };

    const warmCatalog = (ctx: ExtensionContext, model: Model<Api> | undefined): void => {
      if (!model) return;
      void controller.warmCatalog(model, () => resolveModelAuth(ctx, model)).then((loaded) => {
        if (loaded && currentCtx === ctx && ctx.model?.provider === model.provider) paintStatus(ctx);
      });
    };

    const syncSession = (ctx: ExtensionContext, reloadConfig: boolean): void => {
      currentCtx = ctx;
      if (reloadConfig) {
        warnedInvalidDefault = false;
        controller.setSettings(options.loadSettings());
      }
      controller.setSessionOverrides(readPersistedOverrides(ctx));

      if (!warnedInvalidDefault && ctx.hasUI) {
        const warning = controller.getInvalidDefaultWarning();
        if (warning) {
          warnedInvalidDefault = true;
          ctx.ui.notify(warning, "warning");
        }
      }

      paintStatus(ctx);
      warmCatalog(ctx, ctx.model);
    };

    pi.on("session_start", (event, ctx) => {
      syncSession(ctx, event.reason === "startup" || event.reason === "reload");
    });

    pi.on("session_tree", (_event, ctx) => {
      syncSession(ctx, false);
    });

    pi.on("model_select", (event, ctx) => {
      currentCtx = ctx;
      controller.resetTurnState();
      paintStatus(ctx);
      warmCatalog(ctx, event.model);
    });

    pi.on("agent_end", () => {
      controller.clearInFlight();
    });

    pi.on("before_provider_request", (event, ctx) => {
      currentCtx = ctx;
      const { payload, warning } = controller.preparePayload(ctx.model, event.payload);
      if (warning && ctx.hasUI) ctx.ui.notify(warning, "warning");
      return payload;
    });

    pi.on("provider_stream_event", (event) => {
      controller.observeStreamEvent(event.provider, event.model, event.data);
    });

    pi.on("message_end", (event, ctx) => {
      if (event.message.role !== "assistant") return;
      const replaced = controller.finalizeMessage(event.message as AssistantMessage, (provider, modelId) =>
        ctx.modelRegistry.find(provider, modelId) ??
        (ctx.model?.provider === provider && ctx.model?.id === modelId ? ctx.model : undefined),
      );
      return replaced ? { message: replaced } : undefined;
    });

    pi.registerCommand("fast", {
      description: "Toggle or configure Codex/Responses service_tier (on, off, fast, ultrafast, flex, status, refresh)",
      getArgumentCompletions: (prefix) => controller.getCompletions(prefix, currentCtx?.model),
      handler: async (args, ctx) => {
        currentCtx = ctx;
        const model = ctx.model;
        const outcome = await controller.executeCommand(
          args,
          model,
          () => (model ? resolveModelAuth(ctx, model) : Promise.resolve({})),
        );
        if (outcome.overridesChanged) {
          pi.appendEntry(STATE_ENTRY_TYPE, { overrides: controller.getSessionOverrides() } satisfies PersistedState);
        }
        if (outcome.statusChanged) paintStatus(ctx);
        ctx.ui.notify(outcome.message, outcome.level);
      },
    });
  };
}
