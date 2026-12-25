# AI Gateway Usage (`bb-plugin-ai-gateway-usage`)

![The Provider usage card of each provider tab: Codex, Claude Code, and Antigravity windows, quota shares, and key spend through an AI gateway](docs/hero.png)

Show AI gateway subscription windows, quota shares, and virtual-key spend directly in BB's built-in **Provider usage** card (`provider-usage.v1`).

When coding agents (`Codex`, `Claude Code`, `Antigravity` ACP, etc.) connect through a central AI gateway using virtual API keys instead of host-local upstream OAuth tokens, BB's built-in local CLI collectors report `unauthenticated`. **AI Gateway Usage** bridges that gap natively through BB's `provider-usage.v1` contract — without cluttering the sidebar footer with duplicate icons and without placing gateway admin credentials on client machines.

## Features

- **Native BB Provider usage integration**: Exposes all configured gateway targets under a single shared source (`AI Gateway`) via `provider-usage.v1` (`scope: { kind: "shared" }`), displaying BB's native provider tabs, icons, and warning/critical badges for `codex`, `claude-code`, and `acp-antigravity`.
- **OmniRoute (`v3.8.55+`) adapter**:
  - Upstream OAuth subscription windows (`5h`, `7d`, and model-family windows such as Gemini, Claude/GPT, Code Review, and Spark) via key-scoped `GET /v1/me/status`.
  - Optional per-key Quota Share pool attribution (`Share 5h`, `Share 7d`) and model-specific weekly windows via `GET /v1/me/quota/{provider}` when `QUOTA_SELF_PANEL=true` (graceful `404` fallback when disabled).
  - Non-minute per-key budgets (`Key 1d`, `Key 7d`, `Key 30d`) with expandable USD cent breakdowns and formatted `planLabel` badges (for example, `Max 5x · 7d $1.42`).
- **Least-privilege & resilient by design**:
  - Server-side BB secret settings (`secret: true`) plus optional zero-config local discovery of `0600` runtime files (`lstat` + `O_NOFOLLOW` + UID and symlink verification across the file and parent path segments).
  - Strict Zod boundary parsing, explicit `15s` request timeouts, `60s` in-memory caching with `5s` anti-burst refresh floor, in-flight request deduplication, past-reset timestamp normalization (`resetsAt: null`), and actionable error states (never reporting missing or failed quota readings as `0%`).
- **Modular multi-gateway core**: Built around `GatewayUsageAdapter` and `GatewayAdapterRegistry` so future adapters (`LiteLLM`, `OpenRouter`, etc.) render side-by-side inside the same shared source.

## Screenshots

| | |
| --- | --- |
| ![The Provider usage card, all accounts: Codex and Claude Code readings through AI Gateway, with Antigravity further down the list](screenshots/provider-usage.png) | ![The Claude Code tab: subscription windows, Quota Share slices, and the key's 7d spend](screenshots/quota-shares.png) |
| All accounts: Codex and Claude Code subscription windows, key budgets, and weekly spend; the list scrolls on to Antigravity | Claude Code: `Share 5h` / `Share 7d` pool slices and the `Key 7d` budget with its spend |
| ![A revoked Codex key and an Antigravity gateway error, shown as such and never as 0%](screenshots/failed-readings.png) | ![The plugin's settings with https://gateway.example.com and masked keys](screenshots/plugin-settings.png) |
| A revoked key and a gateway error are reported as such, never as `0%` | Settings: gateway URL and masked secret virtual keys |

The images come from a throwaway bb with a local demo gateway; `npm run repo-images` captures them (see [docs/RELEASE.md](docs/RELEASE.md)).

## Installation

Install directly from GitHub in BB (`0.52.0+`):

```sh
bb plugin install https://github.com/arzner/bb-plugin-ai-gateway-usage
```

Or install a tagged release range:

```sh
bb plugin install git:https://github.com/arzner/bb-plugin-ai-gateway-usage.git@^0.1.0
```

## OmniRoute Least-Privilege Setup

Never store gateway admin, master, or `manage` tokens on client BB machines.

1. **Virtual API key scopes in OmniRoute (`v3.8.55+`)**:
   - `self:usage` (required): grants read-only access to `GET /v1/me/status` (`usage`, `limits[]`) and, when `QUOTA_SELF_PANEL=true`, `GET /v1/me/quota/{provider}`.
   - `self:account-quota` (recommended): narrow read-only scope (outside management scopes) that includes masked upstream `accountQuotas[]` for the key's `allowedConnections`.
2. **Reverse-proxy hardening**:
   - Client hosts only need access to `/v1/*` — keep `/api/*` and `/dashboard/*` inaccessible from client machines.
   - If you enable `QUOTA_SELF_PANEL=true` on OmniRoute, restrict `/v1/me/*` (and `/api/v1/me/*`) on your reverse proxy to `GET` and `HEAD` for non-admin clients so `PATCH /v1/me/quota/{provider}` cannot be invoked from client hosts.

### What each scope shows

All three providers need the same scopes. What the card shows depends on them and on whether the key has its own limit in OmniRoute:

| Key scopes | Key has a daily, weekly, or monthly limit | Key has no such limit |
| --- | --- | --- |
| `self:usage` only | `Key 1d` / `Key 7d` / `Key 30d` bars | No key or subscription bars; normally the error `Virtual key only has self:usage. Grant the self:account-quota scope…` |
| `self:usage` + `self:account-quota` | Subscription windows and the `Key …` bars | Subscription windows |

- **`Key …` bars are not the subscription quota.** They show how much of the key's own limit is used, with dollar amounts when the limit is in USD. Subscription windows (`5h`, `7d`, model families) show the whole upstream account, including usage by other keys.
- **Codex and Claude Code**: with `QUOTA_SELF_PANEL=true`, `Share 5h` / `Share 7d` and extra model windows can also appear.
- **Antigravity**: the plugin has no such extra source. Without `self:account-quota` only the key's own limits are visible, and without limits the card shows the error above. With it, Gemini and Claude/GPT windows are listed separately.

## Configuration

Configure secret virtual keys (`omnirouteCodexKey`, `omnirouteClaudeKey`, `omnirouteAntigravityKey`) in the BB UI under **Settings → Installed plugins → AI Gateway Usage** (or via local `0600` runtime files) so credentials are never passed on CLI arguments or saved in shell history.

Non-secret settings can be configured in the UI or via the BB CLI:

```sh
bb plugin config ai-gateway-usage set omnirouteBaseUrl https://gateway.example.com
bb plugin config ai-gateway-usage set sourceLabel "AI Gateway"
```

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `sourceLabel` | `string` | `"AI Gateway"` | Source label shown in the Provider usage dropdown. |
| `autoDiscoverLocalOmniRoute` | `boolean` | `true` | Auto-discover local `0600` OmniRoute key files on the BB server host when explicit settings are empty. |
| `omnirouteBaseUrl` | `string` | `""` | Gateway base URL (`http://` or `https://`, no embedded credentials). Trailing `/v1`, `/api/v1`, or `/v1beta` segments are stripped automatically. |
| `omnirouteCodexKey` | `secret` | — | Virtual API key for OpenAI Codex (`codex`). |
| `omnirouteClaudeKey` | `secret` | — | Virtual API key for Anthropic Claude Code (`claude-code`). |
| `omnirouteAntigravityKey` | `secret` | — | Virtual API key for Google Antigravity ACP (`acp-antigravity`). |
| `extraTargetsJson` | `string` (JSON) | `"[]"` | Optional JSON array of additional targets referencing a `keySetting` or an absolute `0600` `keyFile` (a single bare key, or `keyEnvVar` for files with `NAME=value` lines). Never embed raw API keys here. |

Explicit BB settings always take precedence over auto-discovered values.

### Zero-Config Local `0600` Discovery

Linux and macOS only; see [bb server on Windows](#bb-server-on-windows).

When `autoDiscoverLocalOmniRoute` is `true`, the plugin inspects the BB server user's home directory without following symlinks on either the file or any parent directory:

- `~/.config/bb/omniroute-runtime.env` (must be owned by the current UID and mode `0600` or `0400`): reads `OMNIROUTE_API_KEY` (`codex`), `GEMINI_API_KEY` (`acp-antigravity`), and gateway URLs from `OMNIROUTE_BASE_URL` / `GOOGLE_GEMINI_BASE_URL` / `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL`.
- `~/.config/bb/omniroute-claude.key` (must be owned by the current UID and mode `0600` or `0400`): reads a single-line raw virtual key for `claude-code`.
- `~/.codex/config.toml` (always inspected alongside the runtime files; symlink, UID, and non-group/world-writable checked): parses the active provider (top-level `model_provider`, or the one selected by the active `profile`) with a fail-closed TOML v1.0 parser. Its `base_url` is used for the Codex key only when that provider declares `env_key = "OMNIROUTE_API_KEY"`; if the selected provider (or its `base_url`) lacks that binding, the discovered Codex key is not used at all.
- `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`; same checks as `config.toml`, strict JSON): `env.ANTHROPIC_BASE_URL` is used for the discovered Claude Code key, and only for it, when the settings show that Claude Code sends that key: `apiKeyHelper` is exactly a reader of `~/.config/bb/omniroute-claude.key` (`cat …` or `tr -d "\r\n" < …`) or a path to a script that does nothing else (it is read, never run), or an inline `env.ANTHROPIC_AUTH_TOKEN` / `env.ANTHROPIC_API_KEY` equals it. If an inline key differs, the discovered Claude key is not used at all; if the binding cannot be verified, the URL is not used (a runtime env `ANTHROPIC_BASE_URL` still is, unless it differs).

Each provider uses only its own gateway URL: `OMNIROUTE_BASE_URL` (shared by all providers), its provider-specific variable (`OPENAI_BASE_URL` or `config.toml` `base_url` for Codex, `ANTHROPIC_BASE_URL` from the runtime env or Claude Code's `settings.json` for Claude Code, `GOOGLE_GEMINI_BASE_URL` for Antigravity), or the explicit `omnirouteBaseUrl` setting. A key is never sent to another provider's URL, and one key (from a secret setting, auto-discovery, or a `keyFile`) is never sent to two gateway origins.

No directory on the path may be writable by its group or by others unless it has the sticky bit (like `/tmp`). The directory that directly holds a secret file must not be writable by others even with the sticky bit: keep key files in a private directory such as `~/.config/bb` (mode `0700`). Under umask `002` (common with per-user private groups), tools may create `~/.codex` or `~/.config/bb` as `0775`; discovery then refuses to read and logs the exact `chmod go-w …` command to run.

Secret files with any mode other than `0600` or `0400` (such as `0644` or `0700`), group/world-writable or invalid `config.toml` or Claude Code `settings.json`, symlinks, or conflicting per-provider gateway origins fail closed, skip affected auto-discovered keys, and log warnings in `bb plugin logs ai-gateway-usage`.

### bb server on Windows

When the bb server itself runs natively on Windows (an alpha in bb), the plugin reads no local file: Windows protects files with ACLs, and the plugin cannot verify who else can read a key file there.

- Auto-discovery is skipped with one message in `bb plugin logs ai-gateway-usage`. Set `omnirouteBaseUrl` and the virtual keys in the settings; turn off `autoDiscoverLocalOmniRoute` to stop the message.
- An extra target with a `keyFile` is skipped; use `keySetting` instead.

A Linux or macOS bb server with a Windows machine attached, and bb in WSL2, are not affected.

## Architecture & Specification

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the verified BB `0.52.0` `provider-usage.v1` contract schemas, UI rendering rules, multi-gateway adapter interface, and `OmniRoute v3.8.55` payload mappings.

## Development & Verification

```sh
npm ci
npm test
npm run typecheck
bb plugin types --check
bb plugin build
bb plugin publish --check
npm run livecheck
npm run livecheck:bb
```

Three levels of checks:

| Level | Command | What it proves | Where |
|---|---|---|---|
| Unit tests | `npm test` | parsing, security rules, window mapping | everywhere, CI (Linux and Windows) |
| Live check, test gateway | `npm run livecheck`, `npm run livecheck:bb` | the built plugin against a loopback test gateway: first in the SDK's fake host, then installed into a throwaway bb and read through bb's own `provider-usage.v1` RPC | locally and in CI |
| Live check, real gateway | `npm run livecheck:bb -- --gateway <url> --keys-file <file>` | the same against a real OmniRoute | locally, by hand, before releases |

How the live checks work, the real-gateway mode, and `--record`: [docs/LIVECHECK.md](docs/LIVECHECK.md).

## Roadmap

- **v0.1.0**: `provider-usage.v1` bridge, OmniRoute (`v3.8.55+`) adapter, least-privilege configuration, local `0600` auto-discovery, agent skill, and CI/release pipeline.
- **v0.2.0+**: Additional self-service adapters for **LiteLLM** (`GET /key/info`), **OpenRouter** (`GET /api/v1/key`), **New-API / One-API**, and **Bifrost**.
