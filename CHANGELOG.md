# Changelog

Each release notes the BB version it was verified against.

## 0.1.3 (bb 0.52.0)

- README: a table of what the Provider usage card shows for each combination of key scopes and key limits, and how Antigravity differs.
- bb server on native Windows: local key discovery is skipped with one clear message instead of misleading permission warnings and `chmod` hints, keys without a URL report the missing `omnirouteBaseUrl`, a `keyFile` target is refused with its real reason (file permissions cannot be verified on Windows; use `keySetting`), and the status and setting descriptions there no longer offer local files. Linux and macOS are unchanged. CI runs the unit tests and the build on Windows (`windows` job), and releases wait for it (#21).
- Repository on the same standard as the other bb plugins of this owner: `THIRD_PARTY_NOTICES.md` for the bundled `zod`, with a CI check (`scripts/bundle-inventory.mjs`, which attributes code to the package after the last path segment that is exactly `node_modules`; regression tests in `tests/bundle-inventory.test.ts`) that every bundled package is listed; the live check docs in `docs/LIVECHECK.md`; CI runs the throwaway-bb live check as its own `livecheck` job (`npm run livecheck:bb -- --out <dir>` writes `report.md`), keeps a pull request comment with its report, and releases only after `check` and `livecheck` passed.
- Release evidence: the runtime changes affect only a bb server on native Windows. Verified with unit tests (266), `npm run livecheck`, `npm run livecheck:bb` against the test gateway, `bb plugin publish --check`, and the unit tests and build on Windows in CI. The real-gateway check was not run, as no dedicated test keys exist, and the plugin was not run inside a live bb server on Windows.

## 0.1.2 (bb 0.52.0)

- Never show a configured key (of any target) through gateway-provided text: a plan that carries a key (verbatim or reformatted, also after its `default_`/provider prefix, or an 8+ character run of it in the shown name) or looks like a token is dropped and the badge falls back to the 7d spend; any other gateway value that carries one, or a displayed text that does after formatting (also in cached readings, against the keys configured now), withholds the reading with an error (#10).
- Discover the Claude Code gateway URL from `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`) `env.ANTHROPIC_BASE_URL`, used only when the settings show Claude Code sends the discovered key (`apiKeyHelper` reading `~/.config/bb/omniroute-claude.key`, or an equal inline key). Hosts that configure Claude Code there no longer need `omnirouteBaseUrl` (#12).
- `npm run livecheck:bb -- --gateway … --keys-file … --record <dir>` writes sanitized recordings of the real gateway's responses as a starting point for fixtures: identifiers become aliases, meaning-bearing fields keep only public values (anything else refuses the recording), and the recordings are written only after the built plugin replays the same readings from them (#11).
- Release evidence: this release changes runtime code; the real-gateway check is waived by the maintainer's decision, as no dedicated test keys exist. It was verified with unit tests (234), `npm run livecheck`, `npm run livecheck:bb` against the test gateway, `bb plugin publish --check`, and an end-to-end `livecheck:bb --record` run against a local test gateway.

## 0.1.1 (bb 0.52.0)

- Marketplace screenshots (`bbMarketplace.screenshots`, 1440x900): the Provider usage card with Codex and Claude Code readings through the gateway (the list scrolls on to Antigravity), the Claude Code tab with Quota Share slices and the key's 7d spend, failed readings shown as such (never as `0%`), and the plugin's settings with masked keys.
- README hero and Screenshots section, and a 1280x640 GitHub social preview (`docs/social-preview.png`).
- `npm run repo-images` captures all of them from the throwaway bb that `npm run livecheck:bb -- --keep` leaves running, never from any other bb: a `0600` marker with a random nonce identifies that bb, the bb CLI and headless Chrome reach it only through a loopback guard proxy that refuses redirects and other destinations, and every frame passes a text preflight for private values before and after capture (see [docs/RELEASE.md](docs/RELEASE.md)).
- `npm run livecheck:bb -- --keep` keeps bb only when every check passed and bb still serves; otherwise bb is stopped and its directory removed.
- `npm run livecheck:bb` refuses `NODE_USE_ENV_PROXY`, the `--use-env-proxy` option (also in `NODE_OPTIONS`), and remote-browser variables, removes `HTTP(S)_PROXY`, `ALL_PROXY`, and `NO_PROXY` before any network call (also from what bb, its CLI, npm, and git get), probes bb's start with a direct request that never follows a redirect, reaches a real gateway over a direct connection, runs npm for bb-app with an allow-listed environment, its own HOME and npm cache (no `npm_config_*` or `~/.npmrc` of the machine), and runs git for the demo project with an allow-listed environment.
- Release evidence: this release changes no runtime code (`src/`, `server.ts`, `package.json` dependencies), so the real-gateway check is waived under the rule in [docs/RELEASE.md](docs/RELEASE.md); it was verified with unit tests, `npm run livecheck`, and `npm run livecheck:bb` against the test gateway.

## 0.1.0 (bb 0.52.0)

- Initial headless BB plugin (`ai-gateway-usage`) integrating with BB's built-in **Provider usage** card via `provider-usage.v1` (`scope: { kind: "shared" }`).
- Modular multi-gateway adapter architecture (`GatewayUsageAdapter`, `GatewayAdapterRegistry`) with the **OmniRoute (`v3.8.55+`)** adapter:
  - Key-scoped `GET /v1/me/status` collection (`self:usage` + `self:account-quota`) for OpenAI Codex (`codex`), Anthropic Claude Code (`claude-code`), and Google Antigravity (`acp-antigravity`).
  - Optional `GET /v1/me/quota/{provider}` enrichment for Claude Code and Codex (model-specific weekly windows and Quota Share pool slices `Share 5h` / `Share 7d` with graceful `404` fallback when `QUOTA_SELF_PANEL` is off).
  - Non-minute per-key `limits[]` bars (`Key 1d`, `Key 7d`, `Key 30d`) with USD cent cost breakdowns and formatted `planLabel` badges (`<Plan> · 7d $X.XX`).
  - Strict Zod boundary validation, explicit `15s` request timeouts, `60s` TTL caching with `5s` anti-burst refresh floor, concurrent in-flight deduplication, past-reset normalization (`resetsAt: null`), and error reporting instead of fake `0%` readings.
- Least-privilege configuration via BB server-side secret settings (`omnirouteCodexKey`, `omnirouteClaudeKey`, `omnirouteAntigravityKey`), `sourceLabel`, `omnirouteBaseUrl`, `extraTargetsJson`, and safe local `0600`/`0400` auto-discovery (`lstat` + `O_NOFOLLOW` + UID checks).
- Strict key-to-gateway binding: each provider uses only its own gateway URL (its own variable, the shared `OMNIROUTE_BASE_URL`, or `omnirouteBaseUrl`), a key is only ever sent to one gateway origin whatever its source, and the discovered Codex key is used only when `~/.codex/config.toml` (including the active `profile`) binds the selected provider to it with `env_key = "OMNIROUTE_API_KEY"`.
- Bundled `ai-gateway-usage` BB agent skill, Vitest contract/unit test suite (including `experimental_scanPublicSdkOnly`), `npm run livecheck` mock-gateway verification script, and GitHub Actions CI/release workflow.
