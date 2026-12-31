import {
  isActiveTier,
  isRecord,
  normalizeTierInput,
  type ActiveServiceTier,
  type ServiceTierSelection,
} from "./tier.ts";

export type TierSource =
  | "session"
  | "flag"
  | "env"
  | "provider-default"
  | "global-default"
  | "default";

export interface ProviderServiceTierConfig {
  default?: ServiceTierSelection;
  catalog: boolean;
  tiers?: ActiveServiceTier[];
  multipliers?: Partial<Record<ActiveServiceTier, number>>;
}

export interface ServiceTierSettings {
  default?: ServiceTierSelection;
  providers: Record<string, ProviderServiceTierConfig>;
}

export interface ResolvedTier {
  enabled: boolean;
  tier: ServiceTierSelection;
  source: TierSource;
  providerConfig?: ProviderServiceTierConfig;
}

function parseProviderConfig(raw: unknown): ProviderServiceTierConfig | undefined {
  if (raw === true) return { catalog: true };
  if (raw === false || !isRecord(raw)) return undefined;

  const config: ProviderServiceTierConfig = { catalog: raw.catalog !== false };

  const defaultTier = normalizeTierInput(raw.default);
  if (defaultTier !== undefined) config.default = defaultTier;

  if (Array.isArray(raw.tiers)) {
    const tiers: ActiveServiceTier[] = [];
    for (const item of raw.tiers) {
      const tier = normalizeTierInput(item);
      if (isActiveTier(tier) && !tiers.includes(tier)) tiers.push(tier);
    }
    config.tiers = tiers;
  }

  if (isRecord(raw.multipliers)) {
    const multipliers: Partial<Record<ActiveServiceTier, number>> = {};
    for (const [key, value] of Object.entries(raw.multipliers)) {
      const tier = normalizeTierInput(key);
      if (isActiveTier(tier) && typeof value === "number" && Number.isFinite(value) && value > 0) {
        multipliers[tier] = value;
      }
    }
    if (Object.keys(multipliers).length > 0) config.multipliers = multipliers;
  }

  return config;
}

/**
 * Parse serviceTier settings from global Pi settings.json.
 * Reads legacy `serviceTier.providers.<id>` first, then overlays unified `providers.<id>.serviceTier`
 * (allowing `providers.<id>.serviceTier: false` to explicitly disable a provider).
 */
export function parseServiceTierSettings(raw: unknown): ServiceTierSettings {
  const settings: ServiceTierSettings = { providers: {} };
  if (!isRecord(raw)) return settings;

  const section = isRecord(raw.serviceTier) ? raw.serviceTier : undefined;
  if (section) {
    const globalDefault = normalizeTierInput(section.default);
    if (globalDefault !== undefined) settings.default = globalDefault;

    if (isRecord(section.providers)) {
      for (const [providerId, rawConfig] of Object.entries(section.providers)) {
        const parsed = parseProviderConfig(rawConfig);
        if (parsed) settings.providers[providerId] = parsed;
      }
    }
  }

  if (isRecord(raw.providers)) {
    for (const [providerId, providerNode] of Object.entries(raw.providers)) {
      if (!isRecord(providerNode) || providerNode.serviceTier === undefined) continue;
      if (providerNode.serviceTier === false) {
        delete settings.providers[providerId];
        continue;
      }
      const parsed = parseProviderConfig(providerNode.serviceTier);
      if (parsed) settings.providers[providerId] = parsed;
    }
  }

  return settings;
}

export function resolveEffectiveTier(params: {
  provider: string | undefined;
  settings: ServiceTierSettings;
  sessionOverrides: Readonly<Record<string, ServiceTierSelection>>;
  flagValue: ServiceTierSelection | undefined;
  envValue: ServiceTierSelection | undefined;
}): ResolvedTier {
  const { provider, settings, sessionOverrides, flagValue, envValue } = params;
  const providerConfig = provider ? settings.providers[provider] : undefined;
  if (!provider || !providerConfig) {
    return { enabled: false, tier: "off", source: "default" };
  }

  if (sessionOverrides[provider] !== undefined) {
    return { enabled: true, tier: sessionOverrides[provider], source: "session", providerConfig };
  }
  if (flagValue !== undefined) {
    return { enabled: true, tier: flagValue, source: "flag", providerConfig };
  }
  if (envValue !== undefined) {
    return { enabled: true, tier: envValue, source: "env", providerConfig };
  }
  if (providerConfig.default !== undefined) {
    return { enabled: true, tier: providerConfig.default, source: "provider-default", providerConfig };
  }
  if (settings.default !== undefined) {
    return { enabled: true, tier: settings.default, source: "global-default", providerConfig };
  }
  return { enabled: true, tier: "off", source: "default", providerConfig };
}
