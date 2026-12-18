# Changelog

Each release notes the BB version it was verified against.

## 0.1.0 (bb 0.52.0)

- Initial headless BB plugin (`ai-gateway-usage`) integrating with BB's built-in **Provider usage** card via `provider-usage.v1` (`scope: { kind: "shared" }`).
- Modular multi-gateway adapter architecture (`GatewayUsageAdapter`, `GatewayAdapterRegistry`) with the **OmniRoute (`v3.8.55+`)** adapter:
  - Key-scoped `GET /v1/me/status` collection (`self:usage` + `self:account-quota`) for OpenAI Codex (`codex`), Anthropic Claude Code (`claude-code`), and Google Antigravity (`acp-antigravity`).
  - Optional `GET /v1/me/quota/{provider}` enrichment for Claude Code and Codex (model-specific weekly windows and Quota Share pool slices `Share 5h` / `Share 7d` with graceful `404` fallback when `QUOTA_SELF_PANEL` is off).
  - Non-minute per-key `limits[]` bars (`Key 1d`, `Key 7d`, `Key 30d`) with USD cent cost breakdowns and formatted `planLabel` badges (`<Plan> · 7d $X.XX`).
  - Strict Zod boundary validation, explicit `15s` request timeouts, `60s` TTL caching with `5s` anti-burst refresh floor, concurrent in-flight deduplication, past-reset normalization (`resetsAt: null`), and error reporting instead of fake `0%` readings.
- Least-privilege configuration via BB server-side secret settings (`omnirouteCodexKey`, `omnirouteClaudeKey`, `omnirouteAntigravityKey`), `sourceLabel`, `omnirouteBaseUrl`, `extraTargetsJson`, and safe local `0600` auto-discovery (`lstat` + `O_NOFOLLOW` + UID checks).
- Bundled `ai-gateway-usage` BB agent skill, Vitest contract/unit test suite (including `experimental_scanPublicSdkOnly`), `npm run livecheck` mock-gateway verification script, and GitHub Actions CI/release workflow.
