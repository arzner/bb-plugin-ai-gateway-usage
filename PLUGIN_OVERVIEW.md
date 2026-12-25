## What you get

Bring subscription quota windows, shared-pool attribution, and virtual-key spend from an AI gateway into BB's built-in **Provider usage** card.

- **Native Provider usage integration.** Registers through BB's `provider-usage.v1` contract as one shared source (`AI Gateway`) with native provider tabs and icons for Codex (`codex`), Claude Code (`claude-code`), and Antigravity (`acp-antigravity`).
- **Upstream windows and pool shares.** Shows `5h`, `7d`, and model-family windows from OmniRoute (`v3.8.55+`), optional shared-pool slices (`Share 5h`, `Share 7d`) when `QUOTA_SELF_PANEL` is on, per-key USD, token, and request budgets, and 7-day spend badges.
- **Least-privilege credentials.** Uses only key-scoped, read-only self-service virtual keys in BB secret settings or, on Linux and macOS, local `0600` files, never gateway admin or master credentials.

## How it works

Queries OmniRoute's `GET /v1/me/status` endpoint and optionally enriches Claude Code and Codex from `GET /v1/me/quota/{provider}` (ignoring `404` cleanly). Responses cache in memory for 60 seconds with request deduplication and a 5-second manual refresh floor. Failed or missing quota readings report an actionable error instead of `0%`.

## Requirements

- An OmniRoute gateway (`v3.8.55+`) reachable over HTTPS or HTTP.
- Virtual API keys with `self:usage` (plus `self:account-quota` for upstream windows), configured in Settings → Installed plugins → AI Gateway Usage or, when the bb server runs on Linux or macOS, via local `0600` auto-discovery.

## Links

- Source and setup guide: https://github.com/arzner/bb-plugin-ai-gateway-usage
- Report an issue: https://github.com/arzner/bb-plugin-ai-gateway-usage/issues
