import { describe, expect, it, vi } from "vitest";
import {
  computeBbNormalizedWindowLabel,
  OmniRouteUsageAdapter,
  sanitizeUnavailableReason,
} from "../src/adapters/omniroute.js";
import type { GatewayKeyTarget } from "../src/adapters/types.js";

const NOW_MS = Date.parse("2026-12-17T22:00:00.000Z");
const FUTURE_5H = "2026-12-18T02:00:00.000Z";
const FUTURE_7D = "2026-12-23T00:00:00.000Z";
const PAST_TS = "2026-12-17T20:00:00.000Z";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeTarget(
  overrides: Partial<GatewayKeyTarget> = {},
): GatewayKeyTarget {
  return {
    id: "omniroute:codex",
    adapter: "omniroute",
    providerId: "codex",
    gatewayProviderHint: "codex",
    label: "Codex (OmniRoute)",
    baseUrl: "https://gateway.example.com",
    apiKey: "sk-test-key",
    ...overrides,
  };
}

describe("OmniRouteUsageAdapter", () => {
  it("maps Antigravity windows including claude-* 5h fallback and past reset normalization", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toBe("https://gateway.example.com/v1/me/status");
      return jsonResponse({
        apiKey: { id: "key-agy", name: "Antigravity Key" },
        usage: {
          weekly: { listPriceUsd: 12.345, costUsd: 0 },
        },
        limits: [],
        accountQuotas: [
          {
            provider: "agy",
            connectionId: "conn-agy-1",
            label: "a***@example.com",
            plan: "Ultra",
            quotas: {
              gemini_session: {
                usedPercentage: 32,
                remainingPercentage: 68,
                resetAt: FUTURE_5H,
              },
              gemini_weekly: {
                usedPercentage: 14,
                remainingPercentage: 86,
                resetAt: PAST_TS,
              },
              "claude-sonnet-4": {
                usedPercentage: 45,
                remainingPercentage: 55,
                resetAt: "2026-12-18T03:00:00.000Z",
              },
              "claude-opus-4": {
                usedPercentage: 78,
                remainingPercentage: 22,
                resetAt: "2026-12-18T01:30:00.000Z",
              },
              claude_gpt_weekly: {
                usedPercentage: 20,
                remainingPercentage: 80,
                resetAt: FUTURE_7D,
              },
            },
          },
        ],
      });
    });

    const adapter = new OmniRouteUsageAdapter({ fetchImpl: fetchMock });
    const result = await adapter.collect(
      makeTarget({
        id: "omniroute:antigravity",
        providerId: "acp-antigravity",
        gatewayProviderHint: "agy",
        label: "Antigravity (OmniRoute)",
      }),
      {
        refresh: true,
        signal: new AbortController().signal,
        nowMs: NOW_MS,
      },
    );

    // Antigravity must not call /v1/me/quota/{provider}
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.accountKey).toBeNull();
    expect(result.observedAt).toBe(NOW_MS);
    expect(result.usage.status).toBe("ok");
    expect(result.usage.plan).toBeNull();
    expect(result.usage.accountEmail).toBeNull();
    expect(result.usage.planLabel).toBe("Ultra · 7d $12.35");

    if (result.usage.status === "ok") {
      expect(result.usage.windows).toEqual([
        {
          kind: "five-hour",
          id: "gemini_session",
          label: "Five-hour limit · Gemini",
          usedPercent: 32,
          resetsAt: FUTURE_5H,
          model: "Gemini",
          cost: null,
        },
        {
          kind: "weekly",
          id: "gemini_weekly",
          label: "Weekly · Gemini",
          usedPercent: 14,
          resetsAt: null, // past reset normalized to null
          model: "Gemini",
          cost: null,
        },
        {
          kind: "five-hour",
          id: "claude_gpt_session",
          label: "Five-hour limit · Claude/GPT",
          usedPercent: 78,
          resetsAt: "2026-12-18T01:30:00.000Z", // earliest future claude-* reset
          model: "Claude/GPT",
          cost: null,
        },
        {
          kind: "weekly",
          id: "claude_gpt_weekly",
          label: "Weekly · Claude/GPT",
          usedPercent: 20,
          resetsAt: FUTURE_7D,
          model: "Claude/GPT",
          cost: null,
        },
      ]);
    }
  });

  it("maps Claude Code windows, Quota Share pool slices, and modelWindows enrichment", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/me/status")) {
        return jsonResponse({
          apiKey: { id: "key-claude", name: "Claude Key" },
          usage: {
            weekly: { listPriceUsd: 1.42, costUsd: 0 },
          },
          limits: [],
          accountQuotas: [
            {
              provider: "claude",
              connectionId: "conn-claude-1",
              plan: "default_claude_max_5x",
              quotas: {
                "session (5h)": {
                  usedPercentage: 25,
                  remainingPercentage: 75,
                  resetAt: FUTURE_5H,
                },
                "weekly (7d)": {
                  usedPercentage: 51,
                  remainingPercentage: 49,
                  resetAt: FUTURE_7D,
                },
              },
            },
          ],
        });
      }
      if (url.endsWith("/v1/me/quota/claude")) {
        return jsonResponse({
          pools: [
            {
              weight: 50,
              cap: { unit: "percent", value: 40 },
              accounts: [
                {
                  modelWindows: {
                    windows: [
                      {
                        label: "weekly fable (7d)",
                        usedPercent: 18,
                        resetAt: FUTURE_7D,
                      },
                    ],
                  },
                  dimensions: [
                    {
                      name: "session (5h)",
                      unit: "percent",
                      account: { resetAt: FUTURE_5H },
                      yourShare: {
                        status: "ok",
                        fairShare: 50,
                        consumed: 10,
                        remaining: 30,
                      },
                    },
                    {
                      name: "weekly (7d)",
                      unit: "percent",
                      account: { resetAt: FUTURE_7D },
                      yourShare: {
                        status: "ok",
                        fairShare: 50,
                        consumed: 20,
                        remaining: 20,
                      },
                    },
                  ],
                },
              ],
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const adapter = new OmniRouteUsageAdapter({ fetchImpl: fetchMock });
    const result = await adapter.collect(
      makeTarget({
        id: "omniroute:claude",
        providerId: "claude-code",
        gatewayProviderHint: "claude",
        label: "Claude Code (OmniRoute)",
      }),
      {
        refresh: true,
        signal: new AbortController().signal,
        nowMs: NOW_MS,
      },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.usage.status).toBe("ok");
    expect(result.usage.planLabel).toBe("Max 5x · 7d $1.42");

    if (result.usage.status === "ok") {
      expect(result.usage.windows).toEqual([
        {
          kind: "five-hour",
          id: "session_5h",
          label: "Five-hour limit",
          usedPercent: 25,
          resetsAt: FUTURE_5H,
          model: null,
          cost: null,
        },
        {
          kind: "weekly",
          id: "weekly_7d",
          label: "Weekly limit",
          usedPercent: 51,
          resetsAt: FUTURE_7D,
          model: null,
          cost: null,
        },
        {
          kind: "weekly",
          id: "model:weekly_fable_7d",
          label: "Weekly · Fable",
          usedPercent: 18,
          resetsAt: FUTURE_7D,
          model: "Fable",
          cost: null,
        },
        {
          kind: "custom",
          id: "share:5h",
          label: "Share 5h",
          usedPercent: 25, // 10 / min(50, 40) * 100
          resetsAt: FUTURE_5H,
          model: null,
          cost: null,
        },
        {
          kind: "custom",
          id: "share:7d",
          label: "Share 7d",
          usedPercent: 50, // 20 / min(50, 40) * 100
          resetsAt: FUTURE_7D,
          model: null,
          cost: null,
        },
      ]);
    }
  });

  it("maps Codex prolite weekly-only, code_review, spark, and key limits with graceful 404 on /v1/me/quota/codex", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/me/status")) {
        return jsonResponse({
          apiKey: { id: "key-codex", name: "Codex Key" },
          usage: {
            weekly: { listPriceUsd: 0.26, costUsd: 0.26 },
          },
          limits: [
            {
              source: "usage_limit",
              metric: "requests",
              window: "minute",
              limit: 60,
              used: 5,
            },
            {
              source: "budget",
              metric: "usd",
              window: "daily",
              limit: 10,
              used: 2.5,
              resetAt: FUTURE_5H,
            },
            {
              source: "token_limit",
              metric: "tokens",
              window: "daily",
              limit: 100000,
              used: 40000,
              resetAt: FUTURE_5H,
            },
            {
              source: "budget",
              metric: "usd",
              window: "monthly",
              limit: 100,
              used: 15.25,
              resetAt: FUTURE_7D,
            },
          ],
          accountQuotas: [
            {
              provider: "codex",
              connectionId: "conn-codex-1",
              plan: "prolite",
              quotas: {
                weekly: {
                  usedPercentage: 34,
                  remainingPercentage: 66,
                  resetAt: FUTURE_7D,
                },
                code_review_weekly: {
                  usedPercentage: 12,
                  remainingPercentage: 88,
                  resetAt: FUTURE_7D,
                },
                spark_session: {
                  usedPercentage: 8,
                  remainingPercentage: 92,
                  resetAt: FUTURE_5H,
                },
                spark_weekly: {
                  usedPercentage: 19,
                  remainingPercentage: 81,
                  resetAt: FUTURE_7D,
                },
              },
            },
          ],
        });
      }
      if (url.endsWith("/v1/me/quota/codex")) {
        return new Response("Not Found", { status: 404 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const adapter = new OmniRouteUsageAdapter({ fetchImpl: fetchMock });
    const result = await adapter.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.usage.status).toBe("ok");
    expect(result.usage.planLabel).toBe("Prolite · 7d $0.26");

    if (result.usage.status === "ok") {
      expect(result.usage.windows).toEqual([
        {
          kind: "weekly",
          id: "weekly_7d",
          label: "Weekly limit",
          usedPercent: 34,
          resetsAt: FUTURE_7D,
          model: null,
          cost: null,
        },
        {
          kind: "weekly",
          id: "codex:code_review_weekly",
          label: "Weekly · Code Review",
          usedPercent: 12,
          resetsAt: FUTURE_7D,
          model: "Code Review",
          cost: null,
        },
        {
          kind: "five-hour",
          id: "codex:spark_session",
          label: "Five-hour limit · Spark",
          usedPercent: 8,
          resetsAt: FUTURE_5H,
          model: "Spark",
          cost: null,
        },
        {
          kind: "weekly",
          id: "codex:spark_weekly",
          label: "Weekly · Spark",
          usedPercent: 19,
          resetsAt: FUTURE_7D,
          model: "Spark",
          cost: null,
        },
        {
          kind: "custom",
          id: "limit:daily:usd",
          label: "Key 1d $",
          usedPercent: 25,
          resetsAt: FUTURE_5H,
          model: null,
          cost: {
            usedUsdCents: 250,
            limitUsdCents: 1000,
          },
        },
        {
          kind: "custom",
          id: "limit:daily:tokens",
          label: "Key 1d tok",
          usedPercent: 40,
          resetsAt: FUTURE_5H,
          model: null,
          cost: null,
        },
        {
          kind: "custom",
          id: "limit:monthly:usd",
          label: "Key 30d",
          usedPercent: 15.25,
          resetsAt: FUTURE_7D,
          model: null,
          cost: {
            usedUsdCents: 1525,
            limitUsdCents: 10000,
          },
        },
      ]);
    }
  });

  it("handles HTTP 401, 403, 500, non-JSON, and network timeouts without reporting 0%", async () => {
    const adapter401 = new OmniRouteUsageAdapter({
      fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
    });
    const res401 = await adapter401.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(res401.usage.status).toBe("unauthenticated");
    expect(res401.observedAt).toBeNull();

    const adapter403 = new OmniRouteUsageAdapter({
      fetchImpl: async () => new Response("Forbidden", { status: 403 }),
    });
    const res403 = await adapter403.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(res403.usage.status).toBe("error");
    if (res403.usage.status === "error") {
      expect(res403.usage.message).toContain("self:usage");
    }

    const adapter500 = new OmniRouteUsageAdapter({
      fetchImpl: async () => new Response("Internal Server Error", { status: 500 }),
    });
    const res500 = await adapter500.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(res500.usage.status).toBe("error");
    if (res500.usage.status === "error") {
      expect(res500.usage.message).toContain("HTTP 500");
    }

    const adapterNonJson = new OmniRouteUsageAdapter({
      fetchImpl: async () =>
        new Response("<html>bad gateway</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    });
    const resNonJson = await adapterNonJson.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(resNonJson.usage.status).toBe("error");
    if (resNonJson.usage.status === "error") {
      expect(resNonJson.usage.message).toContain("JSON");
    }

    const adapterTimeout = new OmniRouteUsageAdapter({
      timeoutMs: 25,
      fetchImpl: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        }),
    });
    const resTimeout = await adapterTimeout.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(resTimeout.usage.status).toBe("error");
    if (resTimeout.usage.status === "error") {
      expect(resTimeout.usage.message).toContain("timed out");
    }
  });

  it("returns actionable error when self:account-quota is missing and no key limits are configured", async () => {
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "key-1", name: "Limited Key" },
            usage: {
              weekly: { listPriceUsd: 3.75 },
            },
            limits: [],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const result = await adapter.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });

    expect(result.usage.status).toBe("error");
    expect(result.usage.planLabel).toBe("7d $3.75");
    if (result.usage.status === "error") {
      expect(result.usage.message).toContain("self:account-quota");
      expect(result.usage.message).toContain("$3.75");
    }
  });

  it("sanitizes primaryAccount.available === false reason codes and preserves key budgets when present", async () => {
    // 1. Unknown freeform reason with sensitive internal details must NOT be echoed
    const adapterFreeform = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "key-1", name: "Codex Key" },
            usage: { weekly: { listPriceUsd: 0.5 } },
            limits: [],
            accountQuotas: [
              {
                provider: "codex",
                connectionId: "conn-1",
                available: false,
                reason: "dial tcp upstream.example.invalid:443 failed: connection reset by peer",
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const resFreeform = await adapterFreeform.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });

    expect(resFreeform.usage.status).toBe("error");
    if (resFreeform.usage.status === "error") {
      expect(resFreeform.usage.message).toBe(
        "Upstream subscription quota is temporarily unavailable in OmniRoute.",
      );
      expect(resFreeform.usage.message).not.toContain("upstream.example.invalid");
      expect(resFreeform.usage.message).not.toContain("connection reset");
    }

    // 2. Known reason code maps to a clean human-readable message
    const adapterKnown = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "key-1", name: "Codex Key" },
            limits: [],
            accountQuotas: [
              {
                provider: "codex",
                connectionId: "conn-1",
                available: false,
                reason: "connection_lookup_failed",
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    const resKnown = await adapterKnown.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(resKnown.usage.status).toBe("error");
    if (resKnown.usage.status === "error") {
      expect(resKnown.usage.message).toBe(
        "Upstream account connection could not be resolved in OmniRoute.",
      );
    }

    // 3. When key budgets exist alongside available: false, preserve budget windows as status: "ok"
    const adapterWithBudget = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "key-1", name: "Codex Key" },
            usage: { weekly: { listPriceUsd: 2.0 } },
            limits: [
              {
                source: "budget",
                metric: "usd",
                window: "daily",
                limit: 10,
                used: 2,
                resetAt: FUTURE_5H,
              },
            ],
            accountQuotas: [
              {
                provider: "codex",
                connectionId: "conn-1",
                available: false,
                reason: "fetch_failed",
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    const resBudget = await adapterWithBudget.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(resBudget.usage.status).toBe("ok");
    if (resBudget.usage.status === "ok") {
      expect(resBudget.usage.windows).toHaveLength(1);
      expect(resBudget.usage.windows[0]?.label).toBe("Key 1d");
      expect(resBudget.usage.windows[0]?.cost).toEqual({
        usedUsdCents: 200,
        limitUsdCents: 1000,
      });
    }
  });

  it("keeps timeout and AbortSignal active while reading a stalled response body stream", async () => {
    let bodyCancelled = false;
    const makeStalledResponse = () =>
      new Response(
        new ReadableStream({
          cancel() {
            bodyCancelled = true;
          },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );

    // Timeout during body read
    const adapterTimeout = new OmniRouteUsageAdapter({
      timeoutMs: 30,
      fetchImpl: async () => makeStalledResponse(),
    });
    const timedOut = await adapterTimeout.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(timedOut.usage.status).toBe("error");
    if (timedOut.usage.status === "error") {
      expect(timedOut.usage.message).toContain("timed out");
    }
    expect(bodyCancelled).toBe(true);

    // Caller AbortSignal during body read
    bodyCancelled = false;
    const callerController = new AbortController();
    const adapterAbort = new OmniRouteUsageAdapter({
      timeoutMs: 5_000,
      fetchImpl: async () => {
        setTimeout(() => callerController.abort(new Error("disposed")), 15);
        return makeStalledResponse();
      },
    });
    await expect(
      adapterAbort.collect(makeTarget(), {
        refresh: true,
        signal: callerController.signal,
        nowMs: NOW_MS,
      }),
    ).rejects.toThrow("disposed");
    expect(bodyCancelled).toBe(true);
  });

  it("uses primaryAccount.fetchedAt when stale or earlier than nowMs, and normalizes resetsAt against post-fetch time", async () => {
    const staleFetchedAt = "2026-12-17T21:45:00.000Z";
    const almostExpiredReset = "2026-12-17T22:00:05.000Z";
    let clockMs = NOW_MS;

    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          // Simulate clock advancing past almostExpiredReset while fetch is in flight
          clockMs = Date.parse("2026-12-17T22:00:10.000Z");
          return jsonResponse({
            apiKey: { id: "k1", name: "Codex" },
            accountQuotas: [
              {
                provider: "codex",
                stale: true,
                fetchedAt: staleFetchedAt,
                plan: true, // boolean plan must be ignored
                quotas: {
                  weekly: {
                    remainingPercentage: 65, // omitted usedPercentage fallback
                    resetAt: almostExpiredReset,
                  },
                },
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const result = await adapter.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
      now: () => clockMs,
    });

    expect(result.observedAt).toBe(Date.parse(staleFetchedAt));
    expect(result.usage.status).toBe("ok");
    expect(result.usage.planLabel).toBeNull();
    if (result.usage.status === "ok") {
      expect(result.usage.windows).toHaveLength(1);
      expect(result.usage.windows[0]?.usedPercent).toBe(35);
      expect(result.usage.windows[0]?.resetsAt).toBeNull();
    }
  });

  it("handles OmniRoute v3.8.55 limit: 0, directional tokenMetric, scope disambiguation, and numeric plan", async () => {
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "k1", name: "Codex" },
            limits: [
              {
                id: "tok-in-1",
                source: "token_limit",
                metric: "tokens",
                tokenMetric: "input",
                scope: { type: "global", value: null },
                window: "daily",
                limit: 0,
                used: 0,
                exceeded: true,
                resetAt: FUTURE_5H,
              },
              {
                id: "tok-out-1",
                source: "token_limit",
                metric: "tokens",
                tokenMetric: "output",
                scope: { type: "global", value: null },
                window: "daily",
                limit: 10000,
                used: 2500,
                resetAt: FUTURE_5H,
              },
              {
                id: "tok-model-1",
                source: "token_limit",
                metric: "tokens",
                scope: { type: "model", value: "gpt-5" },
                window: "daily",
                limit: 50000,
                used: 10000,
                resetAt: FUTURE_5H,
              },
              {
                source: "key_quota",
                metric: "tokens",
                scope: { type: "global", value: null },
                window: "daily",
                limit: 80000,
                used: 40000,
                resetAt: FUTURE_5H,
              },
              {
                source: "key_quota",
                metric: "tokens",
                scope: { type: "global", value: null },
                window: "daily",
                limit: 90000,
                used: 45000,
                resetAt: FUTURE_5H,
              },
            ],
            accountQuotas: [
              {
                provider: "codex",
                plan: 5,
                quotas: {
                  weekly: { used: 30, total: 100, resetAt: FUTURE_7D },
                },
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const result = await adapter.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });

    expect(result.usage.status).toBe("ok");
    expect(result.usage.planLabel).toBe("5");
    if (result.usage.status === "ok") {
      const limitWindows = result.usage.windows.filter((w) => w.kind === "custom");
      expect(limitWindows).toHaveLength(5);
      // Zero-limit exceeded entry has 100% without NaN/Infinity and null cost
      expect(limitWindows[0]).toMatchObject({
        id: "limit:tok_in_1",
        label: "Key 1d in",
        usedPercent: 100,
        cost: null,
      });
      expect(limitWindows[1]).toMatchObject({
        id: "limit:tok_out_1",
        label: "Key 1d out",
        usedPercent: 25,
      });
      expect(limitWindows[2]).toMatchObject({
        id: "limit:tok_model_1",
        label: "Key 1d tok gpt-5",
        usedPercent: 20,
      });
      // Every window id and label must be unique
      const ids = result.usage.windows.map((w) => w.id);
      const labels = result.usage.windows.map((w) => w.label);
      expect(new Set(ids).size).toBe(ids.length);
      expect(new Set(labels).size).toBe(labels.length);
    }
  });

  it("disambiguates multi-account and multi-pool Quota Share bars without dropping rows", async () => {
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "k1", name: "Claude" },
            accountQuotas: [
              {
                provider: "claude",
                plan: "default_claude_max_5x",
                quotas: {
                  "weekly (7d)": { usedPercentage: 40, resetAt: FUTURE_7D },
                },
              },
            ],
          });
        }
        if (url.endsWith("/v1/me/quota/claude")) {
          return jsonResponse({
            pools: [
              {
                ref: "pool-a",
                weight: 50,
                accounts: [
                  {
                    slot: 1,
                    label: "Account 1",
                    dimensions: [
                      {
                        name: "weekly (7d)",
                        unit: "percent",
                        account: { resetAt: FUTURE_7D },
                        yourShare: { status: "ok", fairShare: 50, consumed: 12.5 },
                      },
                    ],
                  },
                  {
                    slot: 2,
                    label: "Account 2",
                    dimensions: [
                      {
                        name: "weekly (7d)",
                        unit: "percent",
                        account: { resetAt: FUTURE_7D },
                        yourShare: { status: "ok", fairShare: 50, consumed: 47.5 },
                      },
                    ],
                  },
                ],
              },
              {
                ref: "pool-b",
                weight: 50,
                accounts: [
                  {
                    slot: 1,
                    label: "Account 1",
                    dimensions: [
                      {
                        name: "weekly (7d)",
                        unit: "percent",
                        account: { resetAt: FUTURE_7D },
                        yourShare: { status: "ok", fairShare: 50, consumed: 30 },
                      },
                    ],
                  },
                ],
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const result = await adapter.collect(
      makeTarget({
        id: "omniroute:claude-code",
        providerId: "claude-code",
        gatewayProviderHint: "claude",
      }),
      {
        refresh: true,
        signal: new AbortController().signal,
        nowMs: NOW_MS,
      },
    );

    expect(result.usage.status).toBe("ok");
    if (result.usage.status === "ok") {
      const shares = result.usage.windows.filter((w) => w.kind === "custom");
      expect(shares).toHaveLength(3);
      expect(shares.map((w) => w.usedPercent)).toEqual([25, 95, 60]);
      // All IDs and labels must be distinct so React keys do not collide
      expect(new Set(shares.map((w) => w.id)).size).toBe(3);
      expect(new Set(shares.map((w) => w.label)).size).toBe(3);
    }
  });

  it("maps real Codex Spark/Reserve keys and deduplicates Code Review & Spark against /v1/me/quota/codex", async () => {
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "k1", name: "Codex" },
            accountQuotas: [
              {
                provider: "codex",
                plan: "prolite",
                quotas: {
                  weekly: { usedPercentage: 20, resetAt: FUTURE_7D },
                  code_review: { usedPercentage: 5, resetAt: FUTURE_5H },
                  code_review_weekly: { usedPercentage: 15, resetAt: FUTURE_7D },
                  gpt_5_3_codex_spark_session: {
                    usedPercentage: 10,
                    resetAt: FUTURE_5H,
                  },
                  gpt_5_3_codex_spark_weekly: {
                    usedPercentage: 30,
                    resetAt: FUTURE_7D,
                  },
                  reserve_weekly: { usedPercentage: 45, resetAt: FUTURE_7D },
                },
              },
            ],
          });
        }
        if (url.endsWith("/v1/me/quota/codex")) {
          return jsonResponse({
            pools: [
              {
                weight: 100,
                accounts: [
                  {
                    modelWindows: {
                      windows: [
                        {
                          label: "GPT-5.3 Codex Spark (5h)",
                          usedPercent: 10,
                          resetAt: FUTURE_5H,
                        },
                        {
                          label: "Code Review (7d)",
                          usedPercent: 15,
                          resetAt: FUTURE_7D,
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const result = await adapter.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });

    expect(result.usage.status).toBe("ok");
    if (result.usage.status === "ok") {
      // No duplicates from /v1/me/quota/codex
      expect(result.usage.windows).toHaveLength(6);
      expect(result.usage.windows.map((w) => w.label)).toEqual([
        "Weekly limit",
        "Code Review",
        "Weekly · Code Review",
        "Five-hour limit · Spark",
        "Weekly · Spark",
        "Weekly · Reserve",
      ]);
      expect(
        new Set(result.usage.windows.map((w) => w.label)).size,
      ).toBe(result.usage.windows.length);
    }
  });

  it("distinguishes /v1/me/quota/{provider} 404 (disabled) from real errors (500/403/timeout)", async () => {
    // When /v1/me/status yields no windows and /v1/me/quota/codex returns 500, surface the 500 error
    const adapter500NoWindows = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "k1", name: "Codex" },
            limits: [],
          });
        }
        if (url.endsWith("/v1/me/quota/codex")) {
          return new Response("Internal error", { status: 500 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    const res500 = await adapter500NoWindows.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(res500.usage.status).toBe("error");
    if (res500.usage.status === "error") {
      expect(res500.usage.message).toContain("HTTP 500");
      expect(res500.usage.message).toContain("/v1/me/quota/codex");
    }

    // When /v1/me/status already yielded windows and /v1/me/quota/codex returns 500, degrade gracefully
    const adapter500WithWindows = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "k1", name: "Codex" },
            accountQuotas: [
              {
                provider: "codex",
                quotas: { weekly: { usedPercentage: 22, resetAt: FUTURE_7D } },
              },
            ],
          });
        }
        return new Response("Internal error", { status: 500 });
      },
    });
    const resDegraded = await adapter500WithWindows.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(resDegraded.usage.status).toBe("ok");
    if (resDegraded.usage.status === "ok") {
      expect(resDegraded.usage.windows).toHaveLength(1);
    }
  });

  it("coalesces Codex/Claude quota aliases and guarantees unique post-BB-normalization labels", async () => {
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "k1", name: "Codex" },
            accountQuotas: [
              {
                provider: "codex",
                plan: "prolite",
                quotas: {
                  weekly: { usedPercentage: 30, resetAt: FUTURE_7D },
                  spark_session: {
                    usedPercentage: 12,
                    resetAt: "2026-12-18T03:00:00.000Z",
                  },
                  gpt_5_3_codex_spark_session: {
                    usedPercentage: 64,
                    resetAt: "2026-12-18T01:30:00.000Z",
                  },
                },
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const result = await adapter.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });

    expect(result.usage.status).toBe("ok");
    if (result.usage.status === "ok") {
      const sparkFiveHour = result.usage.windows.filter(
        (w) => w.kind === "five-hour" && w.model === "Spark",
      );
      expect(sparkFiveHour).toHaveLength(1);
      expect(sparkFiveHour[0]?.usedPercent).toBe(64);
      expect(sparkFiveHour[0]?.resetsAt).toBe("2026-12-18T01:30:00.000Z");

      const bbLabels = result.usage.windows.map(computeBbNormalizedWindowLabel);
      expect(new Set(bbLabels).size).toBe(bbLabels.length);
    }
  });

  it("preserves multi-account modelWindows in /v1/me/quota/claude with distinct post-BB-normalization labels", async () => {
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "k1", name: "Claude" },
            accountQuotas: [
              {
                provider: "claude",
                plan: "default_claude_max_5x",
                quotas: {
                  "session (5h)": { usedPercentage: 20, resetAt: FUTURE_5H },
                  "weekly (7d)": { usedPercentage: 35, resetAt: FUTURE_7D },
                },
              },
            ],
          });
        }
        if (url.endsWith("/v1/me/quota/claude")) {
          return jsonResponse({
            pools: [
              {
                ref: "pool-main",
                weight: 100,
                accounts: [
                  {
                    slot: 1,
                    modelWindows: {
                      windows: [
                        {
                          label: "weekly sonnet (7d)",
                          usedPercent: 14,
                          resetAt: FUTURE_7D,
                        },
                      ],
                    },
                  },
                  {
                    slot: 2,
                    modelWindows: {
                      windows: [
                        {
                          label: "weekly sonnet (7d)",
                          usedPercent: 92,
                          resetAt: FUTURE_7D,
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const result = await adapter.collect(
      makeTarget({
        id: "omniroute:claude-code",
        providerId: "claude-code",
        gatewayProviderHint: "claude",
      }),
      {
        refresh: true,
        signal: new AbortController().signal,
        nowMs: NOW_MS,
      },
    );

    expect(result.usage.status).toBe("ok");
    if (result.usage.status === "ok") {
      const sonnetWindows = result.usage.windows.filter(
        (w) => w.kind === "weekly" && w.model?.startsWith("Sonnet"),
      );
      expect(sonnetWindows).toHaveLength(2);
      expect(sonnetWindows.map((w) => w.usedPercent)).toEqual([14, 92]);
      expect(sonnetWindows.map(computeBbNormalizedWindowLabel)).toEqual([
        "Weekly · Sonnet #1",
        "Weekly · Sonnet #2",
      ]);

      const allBbLabels = result.usage.windows.map(
        computeBbNormalizedWindowLabel,
      );
      expect(new Set(allBbLabels).size).toBe(allBbLabels.length);
    }
  });

  it("uses completedNowMs (not stale primaryAccount.fetchedAt) when primaryAccount is unavailable and only key limits are returned", async () => {
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "k1", name: "Codex" },
            limits: [
              {
                source: "budget",
                metric: "usd",
                window: "daily",
                limit: 10,
                used: 2,
                resetAt: FUTURE_5H,
              },
            ],
            accountQuotas: [
              {
                provider: "codex",
                available: false,
                stale: true,
                fetchedAt: "2026-01-01T00:00:00.000Z",
                reason: "fetch_failed",
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const result = await adapter.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });

    expect(result.usage.status).toBe("ok");
    expect(result.observedAt).toBe(NOW_MS);
  });

  it("cancels and reports a clean error when HTTP response body exceeds maxResponseBytes", async () => {
    // 1. Rejected via Content-Length header
    let headerBodyCancelled = false;
    const headerStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(512)));
        controller.close();
      },
      cancel() {
        headerBodyCancelled = true;
      },
    });
    const adapterHeader = new OmniRouteUsageAdapter({
      maxResponseBytes: 128,
      fetchImpl: async () =>
        new Response(headerStream, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": "512",
          },
        }),
    });
    const resHeader = await adapterHeader.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(resHeader.usage.status).toBe("error");
    if (resHeader.usage.status === "error") {
      expect(resHeader.usage.message).toContain("exceeded maximum allowed size");
    }
    expect(headerBodyCancelled).toBe(true);

    // 2. Rejected while streaming chunks without Content-Length
    let streamBodyCancelled = false;
    const streamingBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode("a".repeat(80)));
      },
      cancel() {
        streamBodyCancelled = true;
      },
    });
    const adapterStream = new OmniRouteUsageAdapter({
      maxResponseBytes: 128,
      fetchImpl: async () =>
        new Response(streamingBody, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const resStream = await adapterStream.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(resStream.usage.status).toBe("error");
    if (resStream.usage.status === "error") {
      expect(resStream.usage.message).toContain("exceeded maximum allowed size");
    }
    expect(streamBodyCancelled).toBe(true);
  });

  it("handles prototype keys safely in sanitizeUnavailableReason and combines unavailable + /quota error diagnostics", async () => {
    const defaultMsg =
      "Upstream subscription quota is temporarily unavailable in OmniRoute.";
    expect(sanitizeUnavailableReason("constructor")).toBe(defaultMsg);
    expect(sanitizeUnavailableReason("__proto__")).toBe(defaultMsg);
    expect(sanitizeUnavailableReason("toString")).toBe(defaultMsg);
    expect(typeof sanitizeUnavailableReason("valueOf")).toBe("string");

    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "k1", name: "Codex" },
            limits: [],
            accountQuotas: [
              {
                provider: "codex",
                available: false,
                reason: "fetch_failed",
              },
            ],
          });
        }
        if (url.endsWith("/v1/me/quota/codex")) {
          return new Response("Service Unavailable", { status: 503 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const result = await adapter.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
    expect(result.usage.status).toBe("error");
    if (result.usage.status === "error") {
      expect(result.usage.message).toContain(
        "OmniRoute could not fetch upstream subscription quota.",
      );
      expect(result.usage.message).toContain("HTTP 503");
      expect(result.usage.message).toContain("/v1/me/quota/codex");
    }
  });

  it("preserves secondary account's /quota window when /status has multiple accounts with different Spark readings", async () => {
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "k1", name: "Codex Pool Key" },
            accountQuotas: [
              {
                provider: "codex",
                connectionId: "conn-a",
                plan: "pro",
                quotas: {
                  weekly: { usedPercentage: 20, resetAt: FUTURE_7D },
                  gpt_5_3_codex_spark_weekly: {
                    usedPercentage: 14,
                    resetAt: FUTURE_7D,
                  },
                },
              },
              {
                provider: "codex",
                connectionId: "conn-b",
                plan: "pro",
                quotas: {
                  weekly: { usedPercentage: 80, resetAt: FUTURE_7D },
                  gpt_5_3_codex_spark_weekly: {
                    usedPercentage: 92,
                    resetAt: FUTURE_7D,
                  },
                },
              },
            ],
          });
        }
        if (url.endsWith("/v1/me/quota/codex")) {
          return jsonResponse({
            pools: [
              {
                ref: "pool-b",
                weight: 100,
                accounts: [
                  {
                    slot: 2,
                    label: "Account 2",
                    modelWindows: {
                      windows: [
                        {
                          label: "GPT-5.3 Codex Spark Weekly (7d)",
                          usedPercent: 92,
                          resetAt: FUTURE_7D,
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const result = await adapter.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });

    expect(result.usage.status).toBe("ok");
    if (result.usage.status === "ok") {
      const sparkWindows = result.usage.windows.filter((w) =>
        w.model?.startsWith("Spark"),
      );
      expect(sparkWindows).toHaveLength(2);
      expect(sparkWindows.map((w) => w.usedPercent)).toEqual([14, 92]);
      const normalizedLabels = result.usage.windows.map((w) =>
        computeBbNormalizedWindowLabel(w),
      );
      expect(new Set(normalizedLabels).size).toBe(normalizedLabels.length);
    }
  });

  it("ignores prototype keys in limits[].window and accountQuotas.quotas without crashing", async () => {
    const rawPayload = JSON.parse(
      `{
        "apiKey": { "id": "k1", "name": "Proto Test" },
        "limits": [
          { "source": "budget", "metric": "usd", "window": "constructor", "limit": 10, "used": 1 },
          { "source": "budget", "metric": "usd", "window": "__proto__", "limit": 10, "used": 1 },
          { "source": "budget", "metric": "usd", "window": "toString", "limit": 10, "used": 1 },
          { "source": "budget", "metric": "usd", "window": "daily", "limit": 10, "used": 2 }
        ],
        "accountQuotas": [
          {
            "provider": "codex",
            "quotas": {
              "__proto__": { "usedPercentage": 99, "resetAt": "${FUTURE_7D}" },
              "constructor": { "usedPercentage": 88, "resetAt": "${FUTURE_7D}" },
              "weekly": { "usedPercentage": 25, "resetAt": "${FUTURE_7D}" }
            }
          }
        ]
      }`,
    );

    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse(rawPayload);
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const result = await adapter.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });

    expect(result.usage.status).toBe("ok");
    if (result.usage.status === "ok") {
      // Only real "weekly" quota and "daily" limit are emitted; prototype keys are ignored
      expect(result.usage.windows.map((w) => w.label)).toEqual([
        "Weekly limit",
        "Key 1d",
      ]);
      for (const w of result.usage.windows) {
        expect(typeof w.label).toBe("string");
        expect(w.label).not.toContain("function");
      }
    }
  });

  it("preserves both accounts when /status has conn-a (14%) and conn-b (15%) with identical resetsAt and /quota returns slot 2 (15%)", async () => {
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return jsonResponse({
            apiKey: { id: "k1", name: "Codex Multi-Account Key" },
            accountQuotas: [
              {
                provider: "codex",
                connectionId: "conn-a",
                plan: "pro",
                quotas: {
                  weekly: { usedPercentage: 20, resetAt: FUTURE_7D },
                  gpt_5_3_codex_spark_weekly: {
                    usedPercentage: 14,
                    resetAt: FUTURE_7D,
                  },
                },
              },
              {
                provider: "codex",
                connectionId: "conn-b",
                plan: "pro",
                quotas: {
                  weekly: { usedPercentage: 22, resetAt: FUTURE_7D },
                  gpt_5_3_codex_spark_weekly: {
                    usedPercentage: 15,
                    resetAt: FUTURE_7D,
                  },
                },
              },
            ],
          });
        }
        if (url.endsWith("/v1/me/quota/codex")) {
          return jsonResponse({
            pools: [
              {
                ref: "pool-1",
                weight: 100,
                accounts: [
                  {
                    slot: 2,
                    label: "Account 2",
                    modelWindows: {
                      windows: [
                        {
                          label: "GPT-5.3 Codex Spark Weekly (7d)",
                          usedPercent: 15,
                          resetAt: FUTURE_7D,
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const result = await adapter.collect(makeTarget(), {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });

    expect(result.usage.status).toBe("ok");
    if (result.usage.status === "ok") {
      const sparkWindows = result.usage.windows.filter((w) =>
        w.model?.startsWith("Spark"),
      );
      expect(sparkWindows).toHaveLength(2);
      expect(sparkWindows.map((w) => w.usedPercent)).toEqual([14, 15]);
      const normalizedLabels = result.usage.windows.map((w) =>
        computeBbNormalizedWindowLabel(w),
      );
      expect(new Set(normalizedLabels).size).toBe(normalizedLabels.length);
    }
  });
});

describe("OmniRouteUsageAdapter reading validation", () => {
  const agyTarget = makeTarget({
    id: "omniroute:antigravity",
    providerId: "acp-antigravity",
    gatewayProviderHint: "agy",
    label: "Antigravity (OmniRoute)",
  });

  async function collectStatus(body: unknown) {
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async () => jsonResponse(body),
    });
    return adapter.collect(agyTarget, {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
  }

  function statusWithQuota(quota: Record<string, unknown>, weekly: unknown) {
    return {
      apiKey: { id: "key-agy", name: "Antigravity Key" },
      usage: { weekly },
      limits: [],
      accountQuotas: [
        {
          provider: "agy",
          connectionId: "conn-agy-1",
          plan: "Ultra",
          quotas: { gemini_session: { ...quota, resetAt: FUTURE_5H } },
        },
      ],
    };
  }

  it("reports an error instead of 0% for a remainingPercentage outside 0..100", async () => {
    for (const remainingPercentage of [120, -5]) {
      const result = await collectStatus(
        statusWithQuota({ remainingPercentage }, { listPriceUsd: 1 }),
      );
      expect(result.usage.status).toBe("error");
    }

    const valid = await collectStatus(
      statusWithQuota({ remainingPercentage: 75 }, { listPriceUsd: 1 }),
    );
    expect(valid.usage.status).toBe("ok");
    if (valid.usage.status === "ok") {
      expect(valid.usage.windows[0]?.usedPercent).toBe(25);
    }
  });

  it("marks the 7-day spend as a lower bound when some requests are unpriced", async () => {
    const incomplete = await collectStatus(
      statusWithQuota(
        { usedPercentage: 10 },
        { listPriceUsd: 0, costUsd: 0, requests: 3, unpricedRequests: 3 },
      ),
    );
    expect(incomplete.usage.planLabel).toBe("Ultra · 7d ≥$0.00");

    const complete = await collectStatus(
      statusWithQuota(
        { usedPercentage: 10 },
        { listPriceUsd: 1.5, requests: 3, unpricedRequests: 0 },
      ),
    );
    expect(complete.usage.planLabel).toBe("Ultra · 7d $1.50");
  });
});

describe("OmniRouteUsageAdapter overflow and spend lower bound", () => {
  const agyTarget = makeTarget({
    id: "omniroute:antigravity",
    providerId: "acp-antigravity",
    gatewayProviderHint: "agy",
    label: "Antigravity (OmniRoute)",
  });

  async function collectStatus(body: unknown) {
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async () => jsonResponse(body),
    });
    return adapter.collect(agyTarget, {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
  }

  it("reports an error instead of 0% when a budget percentage overflows", async () => {
    const result = await collectStatus({
      apiKey: { id: "key-agy", name: "Antigravity Key" },
      limits: [
        { metric: "requests", window: "daily", limit: 1, used: 1e308, resetAt: FUTURE_5H },
      ],
    });
    expect(result.usage.status).toBe("error");
  });

  it("rounds an incomplete 7-day spend down to whole cents", async () => {
    for (const [usd, label] of [
      [1.236, "7d ≥$1.23"],
      [0.29, "7d ≥$0.29"],
    ] as const) {
      const result = await collectStatus({
        apiKey: { id: "key-agy", name: "Antigravity Key" },
        usage: { weekly: { listPriceUsd: usd, unpricedRequests: 1 } },
        limits: [
          { metric: "requests", window: "daily", limit: 10, used: 1, resetAt: FUTURE_5H },
        ],
      });
      expect(result.usage.planLabel).toBe(label);
    }
  });
});

describe("OmniRouteUsageAdapter undefined readings (round 3)", () => {
  const agyTarget = makeTarget({
    id: "omniroute:antigravity",
    providerId: "acp-antigravity",
    gatewayProviderHint: "agy",
    label: "Antigravity (OmniRoute)",
  });

  async function collectStatus(body: unknown) {
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async () => jsonResponse(body),
    });
    return adapter.collect(agyTarget, {
      refresh: true,
      signal: new AbortController().signal,
      nowMs: NOW_MS,
    });
  }

  it("skips a 0/0 budget instead of showing 0%, but keeps an explicit exceeded flag", async () => {
    const zero = await collectStatus({
      apiKey: { id: "key-agy" },
      limits: [{ metric: "requests", window: "daily", limit: 0, used: 0, resetAt: FUTURE_5H }],
    });
    expect(zero.usage.status).toBe("error");

    const exceeded = await collectStatus({
      apiKey: { id: "key-agy" },
      limits: [
        { metric: "requests", window: "daily", limit: 0, used: 0, exceeded: true, resetAt: FUTURE_5H },
      ],
    });
    expect(exceeded.usage.status).toBe("ok");
    if (exceeded.usage.status === "ok") {
      expect(exceeded.usage.windows.map((w) => w.usedPercent)).toEqual([100]);
    }
  });

  it("truncates an incomplete spend without an epsilon and rejects out-of-range sums", async () => {
    const limits = [
      { metric: "requests", window: "daily", limit: 10, used: 1, resetAt: FUTURE_5H },
    ];
    const truncated = await collectStatus({
      apiKey: { id: "key-agy" },
      usage: { weekly: { listPriceUsd: 1.229999995, unpricedRequests: 1 } },
      limits,
    });
    expect(truncated.usage.planLabel).toBe("7d ≥$1.22");

    for (const incomplete of [true, false]) {
      const huge = await collectStatus({
        apiKey: { id: "key-agy" },
        usage: { weekly: { listPriceUsd: 1e308, unpricedRequests: incomplete ? 1 : 0 } },
        limits,
      });
      expect(huge.usage.status).toBe("error");
      expect(huge.usage.planLabel ?? "").not.toContain("Infinity");
    }
  });
});

describe("OmniRouteUsageAdapter budget labels (round 4)", () => {
  it("does not let a skipped 0/0 budget change the labels of visible windows", async () => {
    const collect = async (limits: unknown[]) => {
      const adapter = new OmniRouteUsageAdapter({
        fetchImpl: async () => jsonResponse({ apiKey: { id: "key-agy" }, limits }),
      });
      return adapter.collect(
        makeTarget({ providerId: "acp-antigravity", gatewayProviderHint: "agy" }),
        { refresh: true, signal: new AbortController().signal, nowMs: NOW_MS },
      );
    };
    const usd = { metric: "usd", window: "daily", limit: 10, used: 1, resetAt: FUTURE_5H };
    const zero = { metric: "requests", window: "daily", limit: 0, used: 0, resetAt: FUTURE_5H };

    const alone = await collect([usd]);
    const withZero = await collect([usd, zero]);
    expect(alone.usage.status).toBe("ok");
    expect(withZero.usage.status).toBe("ok");
    if (alone.usage.status === "ok" && withZero.usage.status === "ok") {
      expect(withZero.usage.windows).toEqual(alone.usage.windows);
    }
  });
});
