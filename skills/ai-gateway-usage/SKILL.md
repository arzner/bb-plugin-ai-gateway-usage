---
name: ai-gateway-usage
description: "Configure and troubleshoot the AI Gateway Usage BB plugin (ai-gateway-usage), including OmniRoute virtual-key scopes, secret settings, local 0600 auto-discovery, and Provider usage card diagnostics."
---

# AI Gateway Usage (`ai-gateway-usage`)

The `ai-gateway-usage` plugin integrates AI gateway subscription quota windows, Quota Share pool attribution, and virtual-key budgets directly into BB's built-in **Provider usage** card via the `provider-usage.v1` RPC contract (`scope: { kind: "shared" }`).

## How it works

- Registers discoverable RPC methods `provider-usage.v1.listResources` (local configuration only, zero network calls) and `provider-usage.v1.getResource` (on-demand per-target fetch).
- Maps configured gateway targets to native BB provider IDs (`codex`, `claude-code`, `acp-antigravity`) under a single shared source (default label: `AI Gateway`).
- Queries OmniRoute's key-scoped self-service endpoints using only least-privilege virtual keys:
  - `GET <origin>/v1/me/status` — requires `self:usage`; includes upstream `accountQuotas[]` when `self:account-quota` is granted.
  - `GET <origin>/v1/me/quota/{provider}` (for `claude` and `codex`) — optional enrichment when `QUOTA_SELF_PANEL=true`; `404` is treated as a normal no-op fallback.
- Caches `"ok"` results for 60 seconds, enforces a 5-second anti-burst floor on manual refreshes, deduplicates concurrent requests per resource, and clears cache automatically when settings change.

## Plugin settings (`bb plugin config`)

Inspect or update settings with `bb plugin config ai-gateway-usage`:

- `sourceLabel` (string, default `"AI Gateway"`): Label shown in the top-right source picker of BB's **Provider usage** card.
- `autoDiscoverLocalOmniRoute` (boolean, default `true`): Inspects standard local runtime files on the BB server host for per-provider URL attribution and conflict detection when explicit settings are blank:
  - `~/.config/bb/omniroute-runtime.env` (`0600` strict: `OMNIROUTE_API_KEY`, `GEMINI_API_KEY`, `OMNIROUTE_BASE_URL`, `GOOGLE_GEMINI_BASE_URL`, `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`)
  - `~/.config/bb/omniroute-claude.key` (`0600` strict: single-line raw virtual key)
  - `~/.codex/config.toml` (always inspected alongside the runtime files; symlink, UID, and non-group/world-writable checked; parsed with a fail-closed TOML v1.0 parser for Codex's active `base_url`)
  - `~/.claude/settings.json` or `$CLAUDE_CONFIG_DIR/settings.json` (same checks, strict JSON): `env.ANTHROPIC_BASE_URL` for the Claude Code key, only when `apiKeyHelper` or an inline `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` shows Claude Code sends `~/.config/bb/omniroute-claude.key`
- `omnirouteBaseUrl` (string, default `""`): Gateway base URL (`https://gateway.example.com`); trailing `/v1`, `/api/v1`, or `/v1beta` segments are stripped automatically. Embedded URL credentials are rejected.
- `omnirouteCodexKey` (secret string): OmniRoute virtual key for OpenAI Codex (`codex`).
- `omnirouteClaudeKey` (secret string): OmniRoute virtual key for Anthropic Claude Code (`claude-code`).
- `omnirouteAntigravityKey` (secret string): OmniRoute virtual key for Google Antigravity ACP (`acp-antigravity`).
- `extraTargetsJson` (multiline JSON string, default `"[]"`): Optional JSON array of additional targets. Each entry must reference either `keySetting` (one of the secret setting names above) or `keyFile` (absolute path to a `0600` owner-only local file, optionally paired with `keyEnvVar`). Never put raw API keys in `extraTargetsJson`.

Example non-secret CLI setup:

```sh
bb plugin config ai-gateway-usage set omnirouteBaseUrl https://gateway.example.com
bb plugin config ai-gateway-usage set sourceLabel "AI Gateway"
```

Set secret virtual keys (`omnirouteCodexKey`, `omnirouteClaudeKey`, `omnirouteAntigravityKey`) in **Settings → Installed plugins → AI Gateway Usage** or via local `0600` runtime files rather than passing raw keys on CLI arguments (to avoid shell-history exposure).

Explicit settings override auto-discovered local files. Auto-discovered keys stay bound to their discovered gateway origin and are skipped with a warning if `omnirouteBaseUrl` points to a different origin.

## OmniRoute least-privilege scopes & reverse proxy

- Never store gateway admin, master, or `manage` keys on client BB machines.
- Grant each virtual key:
  - `self:usage` (required for `GET /v1/me/status` and spend/limits).
  - `self:account-quota` (additive read-only scope for upstream subscription `5h` / `7d` / model windows).
- If `QUOTA_SELF_PANEL=true` is enabled on OmniRoute, restrict `/v1/me/*` (and `/api/v1/me/*`) on the reverse proxy to `GET` and `HEAD` for client machines so `PATCH /v1/me/quota/{provider}` cannot be called from client hosts.

## Troubleshooting

- **Plugin status is `needs-configuration`**: No targets were configured or discovered, or keys were found without a valid `omnirouteBaseUrl`. Configure `omnirouteBaseUrl` and at least one virtual key, or (Linux and macOS) check file permissions on local runtime files.
- **Local key file ignored**: Auto-discovery and `extraTargetsJson` `keyFile` require regular files owned by the BB server's UID with mode `0600` or `0400` (`chmod 600 <file>`) and reject symlinks anywhere in the file or parent path. Check `bb plugin logs ai-gateway-usage` for warnings.
- **bb server on Windows**: Local key files are never read there (file permissions cannot be verified), so auto-discovery is skipped with one log message and `keyFile` targets are skipped. Do not suggest `chmod`; set `omnirouteBaseUrl` and the secret key settings, and use `keySetting` in `extraTargetsJson`. A Linux or macOS server with a Windows machine attached, and WSL2, are not affected.
- **`unauthenticated` in Provider usage card**: OmniRoute returned HTTP `401`. Verify the virtual key is active and not revoked.
- **`Virtual key lacks the self:usage scope`**: OmniRoute returned HTTP `403`. Add `self:usage` to the virtual key in OmniRoute.
- **`Grant self:account-quota ...` error**: The key reached `/v1/me/status` (`self:usage` works), but `accountQuotas` was omitted and no per-key budgets exist. Add `self:account-quota` to the key or configure a key budget in OmniRoute.
- **Missing `Share 5h` / `Share 7d` or model windows**: Ensure `QUOTA_SELF_PANEL=true` is enabled on OmniRoute and that `/v1/me/quota/{provider}` is reachable with `GET`.
