# AI Gateway Usage (`bb-plugin-ai-gateway-usage`)

Show AI gateway subscription windows, quota shares, and virtual-key spend directly in BB's built-in **Provider usage** card.

When coding agents (`Codex`, `Claude Code`, `Antigravity` ACP, etc.) connect through a central AI gateway using virtual API keys instead of host-local upstream OAuth tokens, BB's built-in local CLI collectors report `unauthenticated`. **AI Gateway Usage** bridges that gap natively through BB's `provider-usage.v1` contract — without cluttering the sidebar footer with duplicate icons and without placing gateway admin credentials on client machines.

## Planned Gateway Adapters & Roadmap

- **v0.1.0 — OmniRoute (`v3.8.55+`)**:
  - Upstream OAuth subscription windows (`5h`, `7d`, and model-family windows for OpenAI Codex, Anthropic Claude Code, and Google Antigravity) via key-scoped `GET /v1/me/status` (`self:usage` + `self:account-quota`).
  - Per-key Quota Share pool attribution (`fairShare`, `consumed`, `remaining`) and model-specific weekly windows via `GET /v1/me/quota/{provider}` when `QUOTA_SELF_PANEL` is enabled.
  - Per-key USD / token / request budgets (`limits[]`) and 7-day list-price spend badges.
- **v0.2.0+ — Multi-Gateway Expansion**:
  - **LiteLLM AI Gateway**: virtual-key spend, `max_budget`, `budget_duration`, and `budget_reset_at` via self-service `GET /key/info`.
  - **OpenRouter**: key spend, credit cap, and reset window via `GET /api/v1/key`.
  - **New-API / One-API & Bifrost**: key-scoped quota and billing adapters.

## Architecture & Design Specification

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the verified BB `0.52.0` `provider-usage.v1` contract schemas, UI rendering rules, multi-gateway adapter interface, and exact `OmniRoute v3.8.55` payload mappings.
