import type { AnyModel, AssistantMessage } from "@earendil-works/pi-ai";
import { CatalogCache, type CatalogAuth, type CatalogModelRef } from "./catalog.ts";
import { resolveEffectiveTier, type ResolvedTier, type ServiceTierSettings } from "./config.ts";
import {
  formatTierLabel,
  isActiveTier,
  isRecord,
  normalizeTierInput,
  recalculateUsageCost,
  resolveBilledTier,
  type ActiveServiceTier,
  type ServiceTierSelection,
} from "./tier.ts";

export interface ModelLike extends CatalogModelRef {
  id: string;
}

interface InFlightRequest {
  provider: string;
  modelId: string;
  injectedTier?: ActiveServiceTier;
  echoedTier?: string;
}

export interface CommandOutcome {
  level: "info" | "warning" | "error";
  message: string;
  overridesChanged?: boolean;
  statusChanged?: boolean;
}

export interface CompletionItem {
  value: string;
  label: string;
  description: string;
}

function formatAllowedList(allowed: readonly ActiveServiceTier[]): string {
  return allowed.length > 0 ? allowed.map(formatTierLabel).join(", ") : "none";
}

function extractResponseServiceTier(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined;
  const type = data.type;
  if (type !== "response.completed" && type !== "response.done" && type !== "response.incomplete") {
    return undefined;
  }
  return isRecord(data.response) && typeof data.response.service_tier === "string"
    ? data.response.service_tier
    : undefined;
}

export class ServiceTierController {
  readonly catalog: CatalogCache;
  private settings: ServiceTierSettings;
  private overrides: Record<string, ServiceTierSelection> = {};
  private inFlight: InFlightRequest | undefined;
  private warnedUnsupportedKey: string | undefined;
  private readonly now: () => number;
  private readonly getFlagRaw: () => string | undefined;
  private readonly getEnvRaw: () => string | undefined;

  constructor(options: {
    settings: ServiceTierSettings;
    fetcher?: typeof fetch;
    now?: () => number;
    getFlagRaw?: () => string | undefined;
    getEnvRaw?: () => string | undefined;
  }) {
    this.settings = options.settings;
    this.catalog = new CatalogCache({ fetcher: options.fetcher, now: options.now });
    this.now = options.now ?? Date.now;
    this.getFlagRaw = options.getFlagRaw ?? (() => undefined);
    this.getEnvRaw = options.getEnvRaw ?? (() => undefined);
  }

  setSettings(settings: ServiceTierSettings): void {
    this.settings = settings;
    this.catalog.clear();
    this.resetTurnState();
  }

  setSessionOverrides(overrides: Readonly<Record<string, ServiceTierSelection>>): void {
    this.overrides = { ...overrides };
    this.resetTurnState();
  }

  getSessionOverrides(): Readonly<Record<string, ServiceTierSelection>> {
    return { ...this.overrides };
  }

  resetTurnState(): void {
    this.inFlight = undefined;
    this.warnedUnsupportedKey = undefined;
  }

  clearInFlight(): void {
    this.inFlight = undefined;
  }

  getInvalidDefaultWarning(): string | undefined {
    const rawFlag = this.getFlagRaw()?.trim();
    if (rawFlag && normalizeTierInput(rawFlag) === undefined) {
      return `Ignoring invalid --default-service-tier/--DEFAULT_SERVICE_TIER value "${rawFlag}".`;
    }
    const rawEnv = this.getEnvRaw()?.trim();
    if (rawEnv && normalizeTierInput(rawEnv) === undefined) {
      return `Ignoring invalid DEFAULT_SERVICE_TIER="${rawEnv}".`;
    }
    return undefined;
  }

  resolve(provider: string | undefined): ResolvedTier {
    return resolveEffectiveTier({
      provider,
      settings: this.settings,
      sessionOverrides: this.overrides,
      flagValue: normalizeTierInput(this.getFlagRaw()),
      envValue: normalizeTierInput(this.getEnvRaw()),
    });
  }

  /** Active tier that will actually be sent on the wire for `model` (respecting probed catalog). */
  getActiveWireTier(model: Pick<ModelLike, "provider" | "id"> | undefined): ActiveServiceTier | undefined {
    if (!model) return undefined;
    const resolved = this.resolve(model.provider);
    if (!resolved.enabled || !isActiveTier(resolved.tier)) return undefined;
    const allowed = this.catalog.getAllowedTiers(model.provider, model.id, resolved.providerConfig);
    if (allowed && !allowed.includes(resolved.tier)) return undefined;
    return resolved.tier;
  }

  warmCatalog(model: ModelLike | undefined, resolveAuth: () => Promise<CatalogAuth>): Promise<boolean> {
    if (!model || !this.settings.providers[model.provider]?.catalog) return Promise.resolve(false);
    return this.catalog.ensure(model, resolveAuth).then((state) => state.status === "loaded");
  }

  preparePayload(
    model: Pick<ModelLike, "provider" | "id"> | undefined,
    payload: unknown,
  ): { payload?: Record<string, unknown>; warning?: string } {
    this.inFlight = model ? { provider: model.provider, modelId: model.id } : undefined;
    if (!model || !isRecord(payload)) return {};

    const resolved = this.resolve(model.provider);
    if (!resolved.enabled || !isActiveTier(resolved.tier)) return {};

    const allowed = this.catalog.getAllowedTiers(model.provider, model.id, resolved.providerConfig);
    if (allowed && !allowed.includes(resolved.tier)) {
      const key = `${model.provider}/${model.id}:${resolved.tier}`;
      if (this.warnedUnsupportedKey !== key) {
        this.warnedUnsupportedKey = key;
        return {
          warning: `service_tier "${formatTierLabel(resolved.tier)}" is not supported by ${model.provider}/${model.id} (available: ${formatAllowedList(allowed)}); sending standard request.`,
        };
      }
      return {};
    }

    this.inFlight = { provider: model.provider, modelId: model.id, injectedTier: resolved.tier };
    return { payload: { ...payload, service_tier: resolved.tier } };
  }

  observeStreamEvent(provider: string, modelId: string, data: unknown): void {
    const echoed = extractResponseServiceTier(data);
    if (echoed === undefined) return;
    if (this.inFlight && this.inFlight.provider === provider && this.inFlight.modelId === modelId) {
      this.inFlight.echoedTier = echoed;
    } else if (!this.inFlight) {
      this.inFlight = { provider, modelId, echoedTier: echoed };
    }
  }

  finalizeMessage(
    msg: AssistantMessage,
    resolveModel: (provider: string, modelId: string) => AnyModel | undefined,
  ): AssistantMessage | undefined {
    const tracked =
      this.inFlight && this.inFlight.provider === msg.provider && this.inFlight.modelId === msg.model
        ? this.inFlight
        : undefined;
    this.inFlight = undefined;

    const billedTier = resolveBilledTier(tracked?.echoedTier, tracked?.injectedTier);
    if (!billedTier) return undefined;

    const model = resolveModel(msg.provider, msg.model);
    if (!model) return undefined;

    const cost = recalculateUsageCost(
      model,
      msg.usage,
      billedTier,
      this.settings.providers[msg.provider]?.multipliers,
      this.now(),
    );
    return cost ? { ...msg, usage: { ...msg.usage, cost } } : undefined;
  }

  getCompletions(prefix: string, model: Pick<ModelLike, "provider" | "id"> | undefined): CompletionItem[] | null {
    const items = new Map<string, string>([
      ["on", "Enable fast (priority) tier"],
      ["off", "Disable fast tier (standard)"],
      ["status", "Show active tier and catalog capabilities"],
      ["refresh", "Re-probe server catalog for current provider"],
    ]);

    if (model) {
      const allowed = this.catalog.getAllowedTiers(model.provider, model.id, this.settings.providers[model.provider]);
      for (const tier of allowed ?? []) {
        const label = formatTierLabel(tier);
        if (!items.has(label)) {
          const desc = this.catalog.getModel(model.provider, model.id)?.tiers.find((t) => t.id === tier)?.description;
          items.set(label, desc || `Switch to ${label} tier`);
        }
      }
    }

    const q = prefix.trim().toLowerCase();
    const matched = [...items.entries()]
      .filter(([value]) => value.startsWith(q))
      .map(([value, description]) => ({ value, label: value, description }));
    return matched.length > 0 ? matched : null;
  }

  async executeCommand(
    args: string,
    model: ModelLike | undefined,
    resolveAuth: () => Promise<CatalogAuth>,
  ): Promise<CommandOutcome> {
    if (!model) return { level: "warning", message: "No active model." };

    const providerConfig = this.settings.providers[model.provider];
    if (!providerConfig) {
      return {
        level: "warning",
        message: `Provider "${model.provider}" is not enabled in settings.json (providers.<id>.serviceTier).`,
      };
    }

    const trimmed = args.trim().toLowerCase();
    if (trimmed === "refresh" || trimmed === "status") {
      if (providerConfig.catalog) {
        await this.catalog.ensure(model, resolveAuth, { force: trimmed === "refresh" });
      }
      const resolved = this.resolve(model.provider);
      return {
        level: "info",
        message: `${model.provider}/${model.id}: ${formatTierLabel(resolved.tier)} [${resolved.source}] · catalog: ${this.describeCatalog(model.provider, model.id)}`,
        statusChanged: true,
      };
    }

    if (providerConfig.catalog && this.catalog.getState(model.provider).status === "idle") {
      await this.catalog.ensure(model, resolveAuth);
    }

    const current = this.resolve(model.provider);
    const allowed = this.catalog.getAllowedTiers(model.provider, model.id, providerConfig);
    let nextTier: ServiceTierSelection;

    if (!trimmed) {
      if (current.tier !== "off") {
        nextTier = "off";
      } else if (allowed && allowed.length === 0) {
        return { level: "warning", message: `No fast service_tier advertised for ${model.provider}/${model.id}.` };
      } else {
        nextTier = allowed && !allowed.includes("priority") ? allowed[0]! : "priority";
      }
    } else {
      const parsed = normalizeTierInput(trimmed);
      if (parsed === undefined) {
        return {
          level: "error",
          message: `Unknown /fast argument "${args.trim()}". Use: on, off, fast, priority, ultrafast, flex, status, refresh`,
        };
      }
      nextTier = parsed;
    }

    if (isActiveTier(nextTier) && allowed && !allowed.includes(nextTier)) {
      return {
        level: "warning",
        message: `${model.provider}/${model.id} does not support "${formatTierLabel(nextTier)}" (available: ${formatAllowedList(allowed)}).`,
      };
    }

    this.overrides = { ...this.overrides, [model.provider]: nextTier };
    this.warnedUnsupportedKey = undefined;
    return {
      level: "info",
      message:
        nextTier === "off"
          ? `${model.provider}: service_tier -> off (standard)`
          : `${model.provider}: service_tier -> ${formatTierLabel(nextTier)} (wire: ${nextTier})`,
      overridesChanged: true,
      statusChanged: true,
    };
  }

  private describeCatalog(provider: string, modelId: string): string {
    const state = this.catalog.getState(provider);
    const entry = this.catalog.getModel(provider, modelId);
    if (entry) {
      return entry.tiers.length > 0
        ? entry.tiers.map((t) => `${formatTierLabel(t.id)}${t.description ? ` (${t.description})` : ""}`).join(", ")
        : "none";
    }
    const staticTiers = this.settings.providers[provider]?.tiers;
    if (staticTiers) return `${formatAllowedList(staticTiers)} (static)`;
    if (state.status === "loaded") return "model not in catalog";
    return state.status === "unavailable" ? "unavailable" : "unprobed";
  }
}
