import type { ProviderServiceTierConfig } from "./config.ts";
import { isActiveTier, isRecord, normalizeTierInput, type ActiveServiceTier } from "./tier.ts";

export const CODEX_CLIENT_VERSION = "0.180.0";
const CATALOG_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6_000;

export interface CatalogModelRef {
  provider: string;
  api: string;
  baseUrl?: string;
  headers?: Record<string, string>;
}

export interface CatalogAuth {
  apiKey?: string;
  headers?: Record<string, string | null>;
}

export interface CatalogTierInfo {
  id: ActiveServiceTier;
  name: string;
  description: string;
}

export interface ModelCatalogEntry {
  slug: string;
  tiers: CatalogTierInfo[];
  defaultTier?: ActiveServiceTier;
}

export type CatalogState =
  | { status: "idle" }
  | { status: "loaded"; fetchedAt: number; models: Map<string, ModelCatalogEntry> }
  | { status: "unavailable"; fetchedAt: number };

export function extractChatGptAccountId(token: string): string | undefined {
  const payloadPart = token.split(".")[1];
  if (!payloadPart) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    const authClaim = isRecord(payload) ? payload["https://api.openai.com/auth"] : undefined;
    return isRecord(authClaim) && typeof authClaim.chatgpt_account_id === "string" && authClaim.chatgpt_account_id
      ? authClaim.chatgpt_account_id
      : undefined;
  } catch {
    return undefined;
  }
}

export function buildCatalogUrl(
  model: Pick<CatalogModelRef, "provider" | "api" | "baseUrl">,
  clientVersion: string = CODEX_CLIENT_VERSION,
): string | undefined {
  const rawBase = model.baseUrl?.trim();
  if (!rawBase) return undefined;

  const base = rawBase.replace(/\/+$/, "");
  const isCodexOAuth = model.api === "openai-codex-responses" || model.provider === "openai-codex";
  const path = isCodexOAuth
    ? base.endsWith("/codex")
      ? `${base}/models`
      : `${base}/codex/models`
    : `${base}/models`;

  return `${path}${path.includes("?") ? "&" : "?"}client_version=${encodeURIComponent(clientVersion)}`;
}

export function parseCodexCatalog(payload: unknown): Map<string, ModelCatalogEntry> | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.models)) return undefined;

  const entries = new Map<string, ModelCatalogEntry>();
  for (const raw of payload.models) {
    if (!isRecord(raw)) continue;
    const slug = (typeof raw.slug === "string" ? raw.slug : typeof raw.id === "string" ? raw.id : "").trim();
    if (!slug) continue;

    const tiers: CatalogTierInfo[] = [];
    const seen = new Set<ActiveServiceTier>();

    if (Array.isArray(raw.service_tiers)) {
      for (const rawTier of raw.service_tiers) {
        if (!isRecord(rawTier)) continue;
        const id = normalizeTierInput(rawTier.id);
        if (!isActiveTier(id) || seen.has(id)) continue;
        seen.add(id);
        tiers.push({
          id,
          name: typeof rawTier.name === "string" && rawTier.name.trim() ? rawTier.name.trim() : id,
          description: typeof rawTier.description === "string" ? rawTier.description.trim() : "",
        });
      }
    }

    if (tiers.length === 0 && Array.isArray(raw.additional_speed_tiers)) {
      for (const item of raw.additional_speed_tiers) {
        const id = normalizeTierInput(item);
        if (!isActiveTier(id) || seen.has(id)) continue;
        seen.add(id);
        tiers.push({ id, name: id === "priority" ? "Fast" : id, description: "" });
      }
    }

    const defaultTier = normalizeTierInput(raw.default_service_tier);
    entries.set(slug, { slug, tiers, ...(isActiveTier(defaultTier) ? { defaultTier } : {}) });
  }

  return entries;
}

function hasHeader(headers: Record<string, string>, lowerName: string): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === lowerName);
}

export class CatalogCache {
  private readonly states = new Map<string, CatalogState>();
  private readonly inFlight = new Map<string, Promise<CatalogState>>();
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;

  constructor(options: { fetcher?: typeof fetch; now?: () => number } = {}) {
    this.fetcher = options.fetcher ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  getState(provider: string): CatalogState {
    return this.states.get(provider) ?? { status: "idle" };
  }

  getModel(provider: string, modelId: string): ModelCatalogEntry | undefined {
    const state = this.states.get(provider);
    return state?.status === "loaded" ? state.models.get(modelId) : undefined;
  }

  clear(): void {
    this.states.clear();
  }

  getAllowedTiers(
    provider: string,
    modelId: string,
    providerConfig?: ProviderServiceTierConfig,
  ): ActiveServiceTier[] | undefined {
    const entry = this.getModel(provider, modelId);
    if (entry) return entry.tiers.map((t) => t.id);
    return providerConfig?.tiers ? [...providerConfig.tiers] : undefined;
  }

  async ensure(
    model: CatalogModelRef,
    resolveAuth: () => Promise<CatalogAuth>,
    options: { force?: boolean } = {},
  ): Promise<CatalogState> {
    const existing = this.states.get(model.provider);
    if (!options.force && existing && existing.status !== "idle" && this.now() - existing.fetchedAt < CATALOG_TTL_MS) {
      return existing;
    }

    const pending = this.inFlight.get(model.provider);
    if (pending) return pending;

    const task = this.fetchCatalog(model, resolveAuth).finally(() => {
      this.inFlight.delete(model.provider);
    });
    this.inFlight.set(model.provider, task);
    return task;
  }

  private async fetchCatalog(
    model: CatalogModelRef,
    resolveAuth: () => Promise<CatalogAuth>,
  ): Promise<CatalogState> {
    const unavailable = (): CatalogState => {
      const state: CatalogState = { status: "unavailable", fetchedAt: this.now() };
      this.states.set(model.provider, state);
      return state;
    };

    const url = buildCatalogUrl(model);
    if (!url) return unavailable();

    try {
      const auth = await resolveAuth();
      const headers: Record<string, string> = { Accept: "application/json", ...model.headers };
      for (const [key, value] of Object.entries(auth.headers ?? {})) {
        if (value === null) delete headers[key];
        else headers[key] = value;
      }
      if (auth.apiKey && !hasHeader(headers, "authorization")) {
        headers.Authorization = `Bearer ${auth.apiKey}`;
      }
      if (model.api === "openai-codex-responses" || model.provider === "openai-codex") {
        if (!hasHeader(headers, "originator")) headers.originator = "pi";
        if (auth.apiKey && !hasHeader(headers, "chatgpt-account-id")) {
          const accountId = extractChatGptAccountId(auth.apiKey);
          if (accountId) headers["chatgpt-account-id"] = accountId;
        }
      }

      const response = await this.fetcher(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) return unavailable();

      const models = parseCodexCatalog(await response.json());
      if (!models) return unavailable();

      const state: CatalogState = { status: "loaded", fetchedAt: this.now(), models };
      this.states.set(model.provider, state);
      return state;
    } catch {
      return unavailable();
    }
  }
}
