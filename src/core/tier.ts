import { calculateCost, type AnyModel, type Usage } from "@earendil-works/pi-ai";

export type ActiveServiceTier = "priority" | "ultrafast" | "flex";
export type ServiceTierSelection = "off" | ActiveServiceTier;

const TIER_ALIASES: Record<string, ServiceTierSelection> = {
  off: "off",
  default: "off",
  standard: "off",
  none: "off",
  false: "off",
  "0": "off",
  fast: "priority",
  priority: "priority",
  on: "priority",
  true: "priority",
  "1": "priority",
  ultrafast: "ultrafast",
  ultra: "ultrafast",
  flex: "flex",
};

/** OpenAI introductory 3x ultrafast pricing on gpt-6.2-{sol,astra} runs through Feb 28, 2027 UTC. */
const ULTRAFAST_PROMO_END_MS = Date.UTC(2027, 1, 28, 23, 59, 59, 999);
const ULTRAFAST_PROMO_MODELS = new Set(["gpt-6.2-sol", "gpt-6.2-astra"]);
const COST_EPSILON = 1e-12;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeTierInput(raw: unknown): ServiceTierSelection | undefined {
  return typeof raw === "string" ? TIER_ALIASES[raw.trim().toLowerCase()] : undefined;
}

export function isActiveTier(tier: ServiceTierSelection | undefined): tier is ActiveServiceTier {
  return tier === "priority" || tier === "ultrafast" || tier === "flex";
}

export function formatTierLabel(tier: ServiceTierSelection): string {
  return tier === "priority" ? "fast" : tier;
}

export function getServiceTierMultiplier(
  modelId: string,
  tier: ActiveServiceTier,
  customMultipliers?: Partial<Record<ActiveServiceTier, number>>,
  nowMs: number = Date.now(),
): number {
  const custom = customMultipliers?.[tier];
  if (custom !== undefined && Number.isFinite(custom) && custom > 0) return custom;

  switch (tier) {
    case "flex":
      return 0.5;
    case "priority":
      return modelId === "gpt-5.5" ? 2.5 : 2;
    case "ultrafast":
      return ULTRAFAST_PROMO_MODELS.has(modelId) && nowMs <= ULTRAFAST_PROMO_END_MS ? 3 : 6;
  }
}

/**
 * Codex OAuth and Sub2API relays echo "default"/"auto" even when a requested tier ran,
 * so non-explicit echoes fall back to the wire tier injected by this extension.
 */
export function resolveBilledTier(
  echoedTier: string | undefined,
  injectedTier: ActiveServiceTier | undefined,
): ActiveServiceTier | undefined {
  if (echoedTier) {
    const trimmed = echoedTier.trim().toLowerCase();
    if (trimmed !== "default" && trimmed !== "auto") {
      const normalized = normalizeTierInput(trimmed);
      if (isActiveTier(normalized)) return normalized;
    }
  }
  return injectedTier;
}

/**
 * Recompute usage.cost from 1x base rates via pi-ai calculateCost, then scale by tier multiplier.
 * Idempotent: immune to double-multiplying if upstream pi-ai applies tier multipliers itself.
 */
export function recalculateUsageCost(
  model: AnyModel,
  usage: Usage,
  billedTier: ActiveServiceTier,
  customMultipliers?: Partial<Record<ActiveServiceTier, number>>,
  nowMs: number = Date.now(),
): Usage["cost"] | undefined {
  if (usage.cost.totalFromProvider === true) return undefined;

  const base = calculateCost(model, {
    ...usage,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });

  const m = getServiceTierMultiplier(model.id, billedTier, customMultipliers, nowMs);
  const input = base.input * m;
  const output = base.output * m;
  const cacheRead = base.cacheRead * m;
  const cacheWrite = base.cacheWrite * m;
  const total = input + output + cacheRead + cacheWrite;

  if (
    Math.abs(input - usage.cost.input) <= COST_EPSILON &&
    Math.abs(output - usage.cost.output) <= COST_EPSILON &&
    Math.abs(cacheRead - usage.cost.cacheRead) <= COST_EPSILON &&
    Math.abs(cacheWrite - usage.cost.cacheWrite) <= COST_EPSILON &&
    Math.abs(total - usage.cost.total) <= COST_EPSILON
  ) {
    return undefined;
  }

  return { input, output, cacheRead, cacheWrite, total, totalFromProvider: false };
}
