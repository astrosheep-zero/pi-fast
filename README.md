# @astrosheep/pi-fast

Per-provider OpenAI Codex / Responses `service_tier` (`/fast`) extension for Pi.

## Architecture

- `src/core/` (Pi-UI-free, exported as `@astrosheep/pi-fast/core`, reusable by `pi-durable` or headless SDK consumers):
  - `tier.ts` — tier vocabulary/normalization, billed-tier resolution, and idempotent 1×→N× cost recalculation via `@earendil-works/pi-ai` `calculateCost`.
  - `config.ts` — `settings.json` `serviceTier` parser and precedence resolution.
  - `catalog.ts` — Codex `/codex/models?client_version=...` and Responses `${baseUrl}/models?client_version=...` catalog client with TTL cache and explicit probe state (`idle` / `loaded` / `unavailable`).
  - `controller.ts` — `ServiceTierController` owning atomic in-flight request correlation, payload injection, stream echo capture, cost rewrite, and `/fast` command execution.
- `src/extension.ts` — thin Pi lifecycle & TUI bridge (flags, hooks, `ctx.ui.setStatus`, session entries, `/fast` command).
- `src/index.ts` — Pi entry point reading global settings via `SettingsManager` (`projectTrusted: false`).

## Install

```bash
pi install npm:@astrosheep/pi-fast
# or
pi install git:github.com/astrosheep-zero/pi-fast@v0.1.0
```

## Configuration (`~/.pi/agent/settings.json`)

```json
{
  "providers": {
    "openai-codex": {
      "serviceTier": { "catalog": true }
    },
    "my-codex-gateway": {
      "serviceTier": { "catalog": true }
    }
  }
}
```

Legacy `serviceTier.providers.<id>` is also supported; `providers.<id>.serviceTier` takes precedence.

Per-provider options:
- `default`: optional default tier (`"off"`, `"fast"`, `"priority"`, `"ultrafast"`, `"flex"`)
- `catalog`: probe `/models?client_version=...` for advertised `service_tiers` (default `true`)
- `tiers`: optional static allowlist when catalog probing is disabled or unavailable
- `multipliers`: optional per-tier pricing multiplier overrides

## Precedence

1. Session `/fast` override (per provider, persisted in session branch)
2. CLI flag `--default-service-tier` / `--DEFAULT_SERVICE_TIER`
3. Environment variable `DEFAULT_SERVICE_TIER`
4. `settings.json` `providers.<provider>.serviceTier.default` (or legacy `serviceTier.providers.<provider>.default`)
5. `settings.json` `serviceTier.default`
6. `"off"` (standard)
