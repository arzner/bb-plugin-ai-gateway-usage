import { describe, expect, it, vi } from "vitest";
import { OmniRouteUsageAdapter } from "../src/adapters/omniroute.js";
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
      fetchImpl: async () =>
        jsonResponse({
          apiKey: { id: "key-1", name: "Limited Key" },
          usage: {
            weekly: { listPriceUsd: 3.75 },
          },
          limits: [],
        }),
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

  it("returns error when primaryAccount.available is false instead of 0%", async () => {
    const adapter = new OmniRouteUsageAdapter({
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
                reason: "Upstream token refresh failed",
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

    expect(result.usage.status).toBe("error");
    if (result.usage.status === "error") {
      expect(result.usage.message).toBe("Upstream token refresh failed");
    }
  });
});
