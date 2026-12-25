# Architecture & Research Specification — `bb-plugin-ai-gateway-usage`

## 1. Problem Statement & Design Goals

In deployments where coding-agent CLIs (`Codex`, `Claude Code`, `Antigravity` ACP, etc.) route exclusively through a central AI gateway via isolated virtual API keys — with all upstream OAuth credentials intentionally removed from client machines — BB's built-in **Provider usage** (`bb--provider-usage`) card cannot inspect local CLI OAuth state and displays `unauthenticated` / collection errors.

At the same time, modern AI gateways already expose **key-scoped, read-only self-service endpoints** where each virtual key can query its own spend, limits, pool share, and (when explicitly permitted by narrow scopes) upstream subscription windows without holding `manage` / `admin` / master credentials.

### Core Design Goals
1. **Native integration into BB's built-in `Provider usage` card** via `provider-usage.v1` (`scope: { kind: "shared" }`), avoiding duplicate footer icons and enabling unified multi-provider tabs (`All` + native provider icons).
2. **Modular multi-gateway architecture**: a clean `GatewayUsageAdapter` abstraction so keys backed by different gateways (starting with **OmniRoute** in `v0.1.0`, followed by **LiteLLM**, **OpenRouter**, **New-API / One-API**, **Bifrost**) render side-by-side inside a single shared usage source (`AI Gateway`) without requiring users to switch dropdown sources per gateway.
3. **Strict least privilege**: zero `manage`, `admin`, or master tokens on BB hosts. Support both BB server-side secret settings (`secret: true`) and optional auto-discovery of local `0600` virtual-key files on the BB server host.
4. **Marketplace-ready quality**: headless `bb.server` bundle (no unnecessary frontend JS weight in `v0.1.0`), strict Zod boundary validation, accurate `observedAt` caching, and never reporting unknown/failed quota as `0%`.

---

## 2. Verified BB `0.52.0` `provider-usage.v1` Contract

Verified directly against BB `0.52.0` (`builtin-plugins/provider-usage/dist/{server,app}.js` and `builtin-plugins/account-pool/dist/server.js`).

### 2.1 RPC Methods & Zod Schemas

`bb--provider-usage` dynamically discovers all plugins registering `provider-usage.v1.listResources` with `{ experimental_discoverable: true }`:

```ts
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const usagePlanSchema = z.object({
  id: z.string().min(1), // Known normalized IDs: free, go, plus, pro, max, ultra, team, business, enterprise, education, edu
  multiplier: z.number().int().positive().nullable(),
});

const baseUsageFields = {
  plan: usagePlanSchema.nullable().default(null),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
};

export const usageWindowKindSchema = z.enum(["five-hour", "daily", "weekly", "custom"]);

export const usageWindowSchema = z.object({
  kind: usageWindowKindSchema.default("custom"),
  id: z.string().min(1),
  label: z.string().min(1),
  usedPercent: z.number().nonnegative(), // May exceed 100 for overage
  resetsAt: z.string().nullable(),       // ISO 8601 UTC timestamp in the future, or null
  model: z.string().nullable(),          // Model family label, or null for account-wide windows
  cost: z
    .object({
      usedUsdCents: z.number().nonnegative(),
      limitUsdCents: z.number().positive(),
    })
    .nullable(),
});

export const usageMeasurementStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), ...baseUsageFields, windows: z.array(usageWindowSchema) }),
  z.object({ status: z.literal("not_installed"), ...baseUsageFields }),
  z.object({ status: z.literal("unauthenticated"), ...baseUsageFields }),
  z.object({ status: z.literal("expired"), ...baseUsageFields }),
  z.object({ status: z.literal("error"), ...baseUsageFields, message: z.string() }),
]);

export const accountKeySchema = z.string().min(1).nullable().default(null);

export const usageResourceSchema = z.object({
  accountKey: accountKeySchema,
  id: z.string().min(1),         // Stable plugin-local resource ID
  providerId: z.string().min(1), // e.g. "acp-antigravity" | "claude-code" | "codex"
  label: z.string().min(1),
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("shared") }),
    z.object({
      kind: z.literal("host"),
      hostId: z.string().min(1),
      hostName: z.string().min(1),
    }),
  ]),
});

export const providerUsageV1Contract = defineRpcContract({
  "provider-usage.v1.listResources": {
    input: z.object({}),
    output: z.object({
      label: z.string().min(1).optional(),
      resources: z.array(usageResourceSchema),
    }),
  },
  "provider-usage.v1.getResource": {
    input: z.object({
      resourceId: z.string().min(1),
      refresh: z.boolean(),
    }),
    output: z.object({
      accountKey: accountKeySchema,
      observedAt: z.number().int().nonnegative().nullable(),
      usage: usageMeasurementStateSchema,
    }),
  },
});
```

### 2.2 Critical `bb--provider-usage` Rendering & Selection Rules

1. **Default Source Selection (`scope: { kind: "shared" }`)**:
   - Every plugin returning `label` (for example, `"AI Gateway"` or `"OmniRoute"`) or `shared`-scoped resources becomes a top-right dropdown entry `id: "source:<pluginId>"` with the `Layers` icon.
   - `bb--provider-usage`'s selector (`hm()`) automatically picks the first healthy `source:<pluginId>` **ahead of any host machine** when no explicit `localStorage` override exists.
   - Using `scope: { kind: "shared" }` completely isolates gateway metrics from the local machine's `unauthenticated` CLI entries (whereas `scope: { kind: "host" }` would display both side-by-side because `unauthenticated` local entries have `accountKey: null` and cannot be deduplicated).
   - Because each plugin gets its own `source:<pluginId>` group, housing multiple gateway adapters (`OmniRoute`, `LiteLLM`, `OpenRouter`, etc.) inside **one** modular plugin (`ai-gateway-usage`) allows mixed-gateway setups to display all providers together on a single card under the `All` tab.
2. **Native Provider Icons & Header Tabs**:
   - `bb--provider-usage` matches `resource.providerId` against `bb.sdk.providers.list()`.
   - Exact built-in BB provider IDs:
     - Google Antigravity ACP: `"acp-antigravity"`
     - Anthropic Claude Code: `"claude-code"`
     - OpenAI Codex: `"codex"`
   - Matching these IDs renders BB's native provider logos in the card's tab strip (`All` + provider icons) and lights up `warning` (`>= 80%`) and `critical` (`>= 95%`) dot badges automatically.
3. **Account Heading vs `accountEmail` Quirk**:
   - For `shared` resources, `bb--provider-usage` computes `accountLabel = measurement?.usage.accountEmail ?? resource.label`.
   - If `accountEmail` is non-null, it **overwrites** `resource.label` in the `<h3>` title. Therefore, pass `accountEmail: null`, put the descriptive key/account name in `resource.label` (e.g., `codex (gateway)` or the virtual key's name), and place the plan + spend summary in the right-aligned badge `planLabel` (e.g., `Prolite · 7d $0.26`).
   - Note: `normalizeUsageMeasurement` in `bb--provider-usage` overwrites `planLabel` whenever `usage.plan.id` matches one of `{free, go, plus, pro, max, ultra, team, business, enterprise, education, edu}` (`Max (5x)`, `Ultra`, etc.). If we want `planLabel` to carry custom text (such as `Max (5x) · 7d $0.00` or `Prolite · 7d $0.26`), leave `usage.plan: null` and format `planLabel` directly!
4. **Window Label Normalization & Past-Reset Filtering**:
   - Server-side `normalizeUsageMeasurement` maps non-custom `kind`:
     - `"five-hour"` -> `"Five-hour limit"` (or `"Five-hour limit · <Model>"` when `model` is set), which the frontend shortens to `"5h"` (or `"5h · <Model>"`).
     - `"daily"` -> `"Daily limit"` -> `"1d"`.
     - `"weekly"` -> `"Weekly limit"` / `"Weekly · <Model>"` -> `"7d"` / `"7d · <Model>"`.
     - `"custom"` -> preserves `window.label` verbatim (truncated visually at `max-w-20` with full hover `title`, e.g., `"Share 7d"`, `"Key 1d $"`, `"Key 30d $"`).
   - Frontend `Em()` **hides any window whose `Date.parse(resetsAt) <= Date.now()`** (and if all windows are filtered out, displays `"Limits have reset since the last update."`). Always normalize already-elapsed or unknown reset timestamps to `resetsAt: null`.
   - When `window.cost` (`{ usedUsdCents, limitUsdCents }` with `limitUsdCents > 0`) is provided, clicking the window row expands the exact dollar spend (`Resets in 4 hr · $0.26 / $10`).
5. **Lifecycle & Caching**:
   - `listResources` MUST be fast and read local configuration/metadata only — never perform network requests inside `listResources`.
   - `getResource({ resourceId, refresh })` fetches/returns measurements for **one** resource only (`45s` RPC timeout). When `refresh === false`, serve a recent in-memory cached observation (e.g., `60s` TTL); when `refresh === true`, bypass the plugin's in-memory TTL (respecting a short anti-burst floor such as `5–10s`) and fetch fresh gateway state. Deduplicate concurrent in-flight requests per `resourceId`.

---

## 3. Multi-Gateway Adapter Architecture

All major AI gateways support key-scoped self-service inspection using the virtual API key itself (`Authorization: Bearer <virtual-key>`):

| Gateway | Self-Service Endpoint(s) | Auth Credential | Reported Metrics |
| --- | --- | --- | --- |
| **OmniRoute** (`v3.8.55+`) | `GET /v1/me/status`<br>`GET /v1/me/quota/{provider}` (opt-in) | Virtual key (`self:usage` + `self:account-quota`) | Upstream `5h`/`7d`/model OAuth windows, Quota Share pool `yourShare`, key USD/token/RPM limits, 1d/7d/30d token & list-price USD spend |
| **LiteLLM** (`v0.2.0+` planned) | `GET /key/info` | Virtual key itself | `spend`, `max_budget`, `budget_duration`, `budget_reset_at`, `tpm_limit`, `rpm_limit` |
| **OpenRouter** (`v0.2.0+` planned) | `GET /api/v1/key` | API key itself | `usage`, `usage_daily`, `usage_weekly`, `usage_monthly`, `limit`, `limit_remaining`, `limit_reset` |
| **New-API / One-API** (`v0.2.0+` planned) | `GET /v1/dashboard/billing/subscription` + `usage` | Virtual token | Hard quota USD equivalent, consumed quota, expiration |

### Internal Adapter Interface

```ts
export interface GatewayKeyTarget {
  id: string;                  // Stable resource ID, e.g. "omniroute:codex"
  adapter: "omniroute" | "litellm" | "openrouter";
  providerId: string;          // BB providerId: "acp-antigravity" | "claude-code" | "codex" | custom
  gatewayProviderHint?: string;// e.g. "agy" | "claude" | "codex"
  label: string;               // Default display label before first fetch
  baseUrl: string;             // HTTPS origin (normalized, without trailing /v1)
  apiKey: string;              // Virtual key (server-only, never logged or serialized)
}

export interface GatewayUsageAdapter {
  readonly kind: GatewayKeyTarget["adapter"];
  collect(
    target: GatewayKeyTarget,
    options: { refresh: boolean; signal: AbortSignal; nowMs?: number }
  ): Promise<{
    accountKey: string | null;
    observedAt: number | null;
    usage: z.infer<typeof usageMeasurementStateSchema>;
  }>;
}
```

---

## 4. `OmniRoute` (`v3.8.55+`) Adapter Specification (`v0.1.0`)

### 4.1 Required Key Scopes & Gateway Settings
- **Virtual API key scopes**:
  - `self:usage` (granted by default to new keys in OmniRoute `v3.8.55`): unlocks `GET /v1/me/status` (`apiKey`, `usage.{cost,tokens,daily,weekly}`, `limits[]`), plus `GET /v1/me/quota/{provider}` and `GET /v1/me/usage` when `QUOTA_SELF_PANEL=true`.
  - `self:account-quota` (narrow additive read-only scope, outside `MANAGEMENT_API_KEY_SCOPES`): adds `accountQuotas[]` to `GET /v1/me/status` and account/model bars to `GET /v1/me/quota/{provider}` strictly for the key's `allowedConnections`, with masked account labels.
- **Reverse-proxy least privilege**:
  - Both `/v1/me/status` and `/v1/me/quota/{provider}` live under `/v1/*`, so client hosts never need `/api/*` or `/dashboard/*` access.
  - When `QUOTA_SELF_PANEL=true` is enabled on OmniRoute, restrict `/v1/me/*` (and `/api/v1/me/*`) on the reverse proxy to `GET` and `HEAD` for non-admin clients so `PATCH /v1/me/quota/{provider}` (lending consent) cannot be called from client VMs.

### 4.2 Verified Payload Shapes & Field Mapping

#### A. `GET <origin>/v1/me/status` (`Authorization: Bearer <virtual-key>`)
- **HTTP `401`**: return `{ status: "unauthenticated" }` (invalid/revoked virtual key).
- **HTTP `403`**: return `{ status: "error", message: "Virtual key lacks the self:usage scope in OmniRoute." }`.
- **HTTP `200` payload**:
  - `apiKey: { id: string, name: string }`
  - `usage`:
    - `cost`: `{ period, currency: "USD", usedUsd, limitUsd, remainingUsd, usedPercent, resetAt, listPriceUsd }`
    - `daily`: `{ periodStartAt, resetAt, costUsd, listPriceUsd, requests, tokens: { input, output, cacheRead, cacheCreation, reasoning, total } }`
    - `weekly`: `{ periodStartAt, resetAt, costUsd, listPriceUsd, requests, tokens: { ... } }`
  - `limits[]`: array of configured per-key enforcers (`source: "usage_limit" | "budget" | "token_limit" | "key_quota"`, `metric: "usd" | "tokens" | "requests"`, `window: "minute" | "daily" | "weekly" | "monthly"`, `limit`, `used`, `utilization` `[0..1]`, `exceeded`, `resetAt`).
  - `accountQuotas[]` (present when key has `self:account-quota`; absent when key only has `self:usage`):
    - `provider`: `"agy"` / `"antigravity"` | `"claude"` / `"anthropic"` | `"codex"`
    - `connectionId`: UUID
    - `label`: masked display string
    - `available?: false`, `reason?: string` (when upstream fetch failed or unsupported)
    - `stale?: boolean`, `fetchedAt?: string | null`
    - `plan?: string` (e.g. `"Ultra"`, `"default_claude_max_5x"`, `"prolite"`)
    - `quotas?: Record<string, { usedPercentage: number, remainingPercentage: number, resetAt: string | null }>`:
      - **Antigravity (`agy` / `antigravity`)**:
        - `"gemini_session"` -> `kind: "five-hour"`, `model: "Gemini"`
        - `"gemini_weekly"` -> `kind: "weekly"`, `model: "Gemini"`
        - `"claude_gpt_session"` -> `kind: "five-hour"`, `model: "Claude/GPT"` (fallback when absent: aggregate max `usedPercentage` and earliest future `resetAt` across `claude-*` per-model 5h keys in `quotas`, if present)
        - `"claude_gpt_weekly"` -> `kind: "weekly"`, `model: "Claude/GPT"`
      - **Claude Code (`claude` / `anthropic`)**:
        - `"session (5h)"` -> `kind: "five-hour"`, `model: null`
        - `"weekly (7d)"` -> `kind: "weekly"`, `model: null`
      - **Codex (`codex`)**:
        - `"session"` -> `kind: "five-hour"`, `model: null` (omitted on plans without a 5h window such as `prolite`)
        - `"weekly"` -> `kind: "weekly"`, `model: null`
        - Optional secondary keys (`"code_review"`, `"code_review_weekly"`, Spark session/weekly keys) -> map with descriptive `model` labels when present.

#### B. `GET <origin>/v1/me/quota/{provider}` (Optional enrichment for `claude` and `codex`)
- Query for `claude` and `codex` targets. Treat **HTTP `404`** (`QUOTA_SELF_PANEL` disabled) as a normal no-op fallback without failing the collection.
- When **HTTP `200`** returns `pools[]`:
  1. **Model-specific windows** (`pools[].accounts[].modelWindows.windows[]`, e.g. Claude's `"weekly fable (7d)"` with `{ label, usedPercent, resetAt }`): append as `kind: "weekly"`, `model: "Fable"` (or cleaned model name) if not already present from `status.accountQuotas`.
  2. **Quota Share pool slice** (`pools[].accounts[].dimensions[]` where `unit === "percent"`, plus `pools[].weight` and `pools[].cap`):
     - When a key shares a pool (`weight < 100` or `cap !== null`) and `yourShare.status !== "unavailable"` with finite `yourShare.consumed`:
     - Effective ceiling in pool points = `cap?.unit === "percent" ? Math.min(yourShare.fairShare, cap.value) : yourShare.fairShare` (if `yourShare.fairShare > 0`).
     - Render a compact custom bar (`kind: "custom"`, `label: "Share 5h"` / `"Share 7d"`, `usedPercent: (yourShare.consumed / ceiling) * 100`, `resetsAt: dim.account?.resetAt ?? null`).

#### C. Per-Key Budgets (`limits[]`) & Spend Summary Badge (`planLabel`)
- Append any active non-minute `limits[]` entry (`daily` / `weekly` / `monthly`) as a `kind: "custom"` window (`label: "Key 1d"` / `"Key 7d"` / `"Key 30d"`), setting `usedPercent: (entry.used / entry.limit) * 100` and, when `entry.metric === "usd"`, `cost: { usedUsdCents: Math.round(entry.used * 100), limitUsdCents: Math.round(entry.limit * 100) }`.
- Format human-readable plan names (`"default_claude_max_5x"` -> `"Max 5x"`, `"prolite"` -> `"Prolite"`, `"Ultra"` -> `"Ultra"`) and combine with 7-day list-price spend in `planLabel` (e.g. `"Max 5x · 7d $1.42"`, or `"7d $0.26"` when no upstream plan is reported). When `usage.weekly.unpricedRequests > 0` the sum only covers priced requests and is shown as a lower bound (`"7d ≥$1.42"`).
- A per-key budget with `limit: 0`, nothing used, and no `exceeded` flag has no defined percentage and is dropped before window labels are derived; `exceeded: true` (or any use) on a zero limit shows 100%.
- An incomplete spend is truncated to whole cents on its shortest decimal form (`1.229999995` -> `≥$1.22`); sums beyond the safe cent range are a broken reading.
- A quota entry whose `remainingPercentage` is outside `0..100` is a broken reading: the payload is rejected and the resource reports an error instead of a made-up percentage.
- Never show a configured key (of any target, compared locally only, `src/security/key-echo.ts`) through gateway-provided text. A key of 8+ letters and digits matches anywhere after normalizing case and separators; a shorter key matches only as whole consecutive tokens whose letters and digits equal it, so it never matches inside a word (`wee` in `weekly`). Three layers: (1) a plan value is dropped, and `planLabel` falls back to the spend alone, when the raw value or the name left after removing `default_` and provider prefixes carries a key, when the shown name carries an 8+ character run of one, when it looks like a token (`sk-` at the start of any token, a token longer than 24 characters, or a 12+ character mixed letter/digit token), is longer than 40 characters, or has characters outside letters, digits, space, `.`, `_`, `+`, `-`; (2) any other string value or quota window name of the parsed `/v1/me/status` or `/v1/me/quota/{provider}` response that carries a key withholds the reading with an error (the schema's own field names are never compared); (3) the texts the plugin is about to show (plan label, message, window ids, labels, models) are checked for keys of 12+ letters and digits after formatting, in the adapter, in the usage service right after each request and before it is cached or counted as a successful observation, and again on every reading it returns, cached or not, against the keys configured at that moment; the plan part of the badge is also checked there for 8+ character runs of any key. Layer 3 catches a key re-assembled from several fields and readings cached before a key was added or rotated; it skips shorter keys, which could equal the plugin's own wording (`weekly`, `limit`). A key that is itself an ordinary word the gateway uses (a quota window named like the key) cannot be told apart and withholds the reading.
- If `accountQuotas` is omitted (because `self:account-quota` is not yet granted on the key) **and** `limits[]` is empty, return a clear informational window or message guiding the operator to grant `self:account-quota` (or configure a key budget), while still surfacing the 7-day spend in `planLabel`.

---

## 5. Configuration & Zero-Config Host Discovery

### 5.1 Plugin Settings (`bb.settings.define`)
- `sourceLabel`: `string` (default `"AI Gateway"`, displayed in the top-right source picker of **Provider usage**).
- `autoDiscoverLocalOmniRoute`: `boolean` (default `true` — inspects standard `0600` local runtime files on the BB server host when explicit keys are left blank).
- `omnirouteBaseUrl`: `string` (default `""`). When empty, each provider uses only its own discovered origin: `OMNIROUTE_BASE_URL` (explicitly shared by all providers) or its provider-specific variable (`OPENAI_BASE_URL` / `~/.codex/config.toml` `base_url` for Codex, `ANTHROPIC_BASE_URL` / Claude Code `settings.json` `env.ANTHROPIC_BASE_URL` for Claude Code, `GOOGLE_GEMINI_BASE_URL` for Antigravity). A key never inherits another provider's URL; a provider without one is skipped with a warning.
- `omnirouteCodexKey`: `string`, `secret: true`
- `omnirouteClaudeKey`: `string`, `secret: true`
- `omnirouteAntigravityKey`: `string`, `secret: true`
- `extraTargetsJson`: `string`, `experimental_multiline: true` (default `"[]"`, optional non-secret metadata array referencing named secret slots or future `litellm`/`openrouter` adapters).

### 5.2 Safe Local Auto-Discovery Rules (Zero-Config on Standard BB Hosts)
When `autoDiscoverLocalOmniRoute` is enabled on the BB server host:
1. Check regular files owned by the current UID with `lstat` (reject symlinks on file and parent directories; require the permission bits to be exactly `0600` or `0400` for key files):
   - `~/.config/bb/omniroute-runtime.env` -> `OMNIROUTE_API_KEY` (`codex`), `GEMINI_API_KEY` (`acp-antigravity`), `GOOGLE_GEMINI_BASE_URL` (gateway origin).
   - `~/.config/bb/omniroute-claude.key` -> raw virtual key (`claude-code`).
2. Explicit secret settings in `bb.settings` always override auto-discovered keys.
3. A key is only ever sent to one gateway origin, whatever its source (secret setting, auto-discovery, or `keyFile`). Built-in targets are authoritative: an extra target may reuse a built-in target's key only on the same origin. A discovered key keeps its known gateway binding even when its built-in target is skipped or an explicit key setting replaces it, and a key whose discovered binding is ambiguous may not be used by any target. Without a built-in target, all targets using the key must agree on one origin, or they are all rejected.
4. `~/.codex/config.toml` resolves the active provider through `profile` -> `[profiles.<name>].model_provider`, falling back to top-level `model_provider`. Its `base_url` serves the discovered Codex key only when the provider table declares `env_key = "OMNIROUTE_API_KEY"`. If `config.toml` explicitly selects a provider without that binding (a different `env_key`, or none, e.g. the built-in `openai` provider with its own auth, with or without a `base_url`), or points Codex at a `base_url` without it, the discovered Codex key gets no URL at all, not even a matching `OPENAI_BASE_URL`: matching addresses do not prove matching credentials.
5. Claude Code's `settings.json` (`$CLAUDE_CONFIG_DIR/settings.json`, taken as is: absolute, no `.`/`..` segments, never trimmed; else `~/.claude/settings.json`; owner, symlink and non-group/world-writable checks; strict JSON, a wrong type for `apiKeyHelper`, `env`, `env.ANTHROPIC_BASE_URL`, `env.ANTHROPIC_AUTH_TOKEN`, or `env.ANTHROPIC_API_KEY` makes it invalid) supplies `env.ANTHROPIC_BASE_URL` for the discovered Claude key, and only for that key, when the settings bind it: an inline `env.ANTHROPIC_AUTH_TOKEN` / `env.ANTHROPIC_API_KEY` equal to it, or (without inline keys) an `apiKeyHelper` that is exactly a reader of `~/.config/bb/omniroute-claude.key` (`cat <path>` or `tr -d "\r\n" < <path>`, optionally with `exec` and `/bin/` or `/usr/bin/`, the path as `~/…`, `$HOME/…`, `${HOME}/…` or absolute), or a single absolute or `~/` path to an owner-executable script (same file checks, never executed) that consists of a shell shebang, optional silent `set` lines (`set -e`, `set -eu`, `set -euo pipefail`, …), comments, and exactly one such reader. Helper commands, scripts and paths must be plain printable ASCII (no carriage returns or Unicode spaces), the script path and the home directory may contain only letters, digits, `.`, `_`, `/`, `~`, `-` (no shell globbing or expansion). A helper binds only when the key file holds exactly the key (and a line break), and only when `settings.json` `env` sets none of `HOME`, `PATH`, `ENV`, `BASH_ENV`, `IFS`, `CDPATH`, `SHELLOPTS`, `BASHOPTS`, or `BASH_FUNC_*`, which would change what the helper reads or runs. Explicit key settings and extra targets never get this URL; they use the runtime env URL only. An inline key that differs means Claude Code uses another key: the discovered Claude key gets no URL at all, while the runtime env URL still serves other keys. An unverified binding keeps the settings URL out of the candidates but in the conflict check. An invalid or unsafe file taints the Claude URL and makes the host URLs ambiguous, like an invalid `config.toml`.
6. `~/.config/bb/omniroute-claude.key` and an extra target's `keyFile` without `keyEnvVar` must contain exactly one bare key; files with `NAME=value` lines or quotes are rejected (extra targets can read them with `keyEnvVar`).
7. On Windows no local file is read. Files there are protected by ACLs, while Node reports mode `0666` and UID `0` for ordinary files and has no `process.getuid`, so none of the checks above can tell who else can read or replace a file. `readRestrictedLocalFile`, the only reader of local files, refuses every path there (`unsupported_platform`) before touching the file system. `discoverLocalOmniRoute` returns the same empty result as switched-off discovery (no key, no URL, nothing tainted) plus one message, and an extra target with a `keyFile` is skipped with that reason, whether or not it has a URL. This is about the bb server's own platform, not about attached machines.

---

## 6. Listing Metadata (`package.json`)

```json
{
  "name": "bb-plugin-ai-gateway-usage",
  "version": "0.1.0",
  "type": "module",
  "license": "MIT",
  "author": "Alexander Arzner",
  "keywords": [
    "bb-plugin",
    "omniroute",
    "ai-gateway",
    "quota",
    "usage",
    "virtual-key",
    "claude-code",
    "codex",
    "antigravity"
  ],
  "bb": {
    "name": "AI Gateway Usage",
    "description": "Show AI gateway subscription windows, quota shares, and virtual-key spend in BB's Provider usage card. Supports OmniRoute.",
    "branding": {
      "icon": "ChartColumn"
    },
    "server": "./server.ts",
    "skills": ["skills"]
  },
  "bbMarketplace": {
    "category": "token-usage-and-limits",
    "secondaryCategories": ["agents-and-providers"]
  }
}
```
