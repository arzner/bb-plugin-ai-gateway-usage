import { describe, expect, it } from "vitest";
import { formatPlanName, OmniRouteUsageAdapter } from "../src/adapters/omniroute.js";
import { readingShowsKey, textContainsKey } from "../src/security/key-echo.js";
import type { GatewayKeyTarget } from "../src/adapters/types.js";

const NOW_MS = Date.parse("2026-12-17T22:00:00.000Z");
const FUTURE_7D = "2026-12-23T00:00:00.000Z";
const KEY = "sk-abc-def-1234";

function target(apiKey = KEY): GatewayKeyTarget {
  return {
    id: "omniroute:codex",
    adapter: "omniroute",
    providerId: "codex",
    gatewayProviderHint: "codex",
    label: "Codex (OmniRoute)",
    baseUrl: "https://gateway.example.com",
    apiKey,
  };
}

/**
 * A gateway that answers /v1/me/status with the given account fields and
 * key limits, and has no quota panel.
 */
async function collectWith(
  account: Record<string, unknown>,
  apiKey = KEY,
  weeklyCost: number | null = 1.5,
  limits: unknown[] = [],
  knownKeys: string[] = [],
) {
  const adapter = new OmniRouteUsageAdapter({
    fetchImpl: async (input) =>
      String(input).endsWith("/v1/me/status")
        ? new Response(
            JSON.stringify({
              apiKey: { id: "key-1" },
              usage:
                weeklyCost === null ? {} : { weekly: { costUsd: weeklyCost } },
              limits,
              accountQuotas: [
                {
                  provider: "codex",
                  quotas: {
                    weekly: { usedPercentage: 40, resetAt: FUTURE_7D },
                  },
                  ...account,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        : new Response("Not Found", { status: 404 }),
  });
  return adapter.collect(target(apiKey), {
    knownKeys,
    refresh: true,
    signal: new AbortController().signal,
    nowMs: NOW_MS,
  });
}

describe("plan values that contain or look like a key", () => {
  it("keeps ordinary plan names", () => {
    expect(formatPlanName("default_claude_max_20x", [KEY])).toBe("Max 20x");
    expect(formatPlanName("prolite", [KEY])).toBe("Prolite");
    expect(formatPlanName("Ultra", [KEY])).toBe("Ultra");
    expect(formatPlanName("enterprise-plus", [KEY])).toBe("Enterprise Plus");
    expect(formatPlanName(5, [KEY])).toBe("5");
  });

  it.each([
    ["the key verbatim", KEY],
    ["the key reformatted", "Sk Abc Def 1234"],
    ["the key in other text", `plan for ${KEY.toUpperCase()}`],
    ["the key without separators", "skabcdef1234"],
    ["a fragment of the key", "abc_def_12"],
    ["a token-like value", "sk-live-other"],
    ["a long random token", "a9f3k2m8q7z1x4"],
    ["an over-long token", "abcdefghijklmnopqrstuvwxyz"],
    ["an over-long value", "plan ".repeat(10)],
    ["unexpected characters", "pro<script>"],
    ["a control character", "pro\nultra"],
  ])("drops %s", (_name, plan) => {
    expect(formatPlanName(plan, [KEY])).toBeNull();
  });

  it("drops a numeric plan equal to a numeric key", () => {
    expect(formatPlanName(12345678, ["12345678"])).toBeNull();
  });

  it("falls back to the spend label when the gateway echoes the key", async () => {
    const result = await collectWith({ plan: KEY });
    expect(result.usage.status).toBe("ok");
    expect(result.usage.planLabel).toBe("7d $1.50");
    expect(JSON.stringify(result)).not.toMatch(/sk|abc.?def/iu);
  });

  it("shows no badge when the key-like plan is all there is", async () => {
    const result = await collectWith({ plan: "Sk Abc Def 1234" }, KEY, null);
    expect(result.usage.planLabel).toBeNull();
  });

  it("withholds a reading whose limit scope echoes the key", async () => {
    const limit = { metric: "usd", window: "daily", limit: 10, used: 1 };
    const result = await collectWith({ plan: "ultra" }, KEY, 1.5, [
      { ...limit, scope: { type: "key", value: "Sk Abc Def 1234" } },
      { ...limit, scope: { type: "model", value: "gpt" } },
    ]);
    expect(result.usage.status).toBe("error");
    expect(result.usage.planLabel).toBeNull();
    expect(textContainsKey(JSON.stringify(result), [KEY])).toBe(false);
  });

  it("withholds a reading that shows another configured key", async () => {
    const other = "sk-test-claude-55bC76X2";
    const limit = { metric: "usd", window: "daily", limit: 10, used: 1 };
    const result = await collectWith({ plan: "pro" }, KEY, 1.5, [
      { ...limit, scope: { type: "key", value: other } },
      { ...limit, scope: { type: "model", value: "gpt" } },
    ], [KEY, other]);
    expect(result.usage.status).toBe("error");
    expect(JSON.stringify(result)).not.toContain("55bC76X2");
  });

  it("matches a short key reformatted, as whole tokens only", async () => {
    const short = "sk-A1b";
    expect(formatPlanName("Sk A1b", [short])).toBeNull();
    const result = await collectWith(
      { plan: "pro", quotas: { "weekly sk a1b": { usedPercentage: 10 } } },
      short,
    );
    expect(result.usage.status).toBe("error");
    expect(textContainsKey(JSON.stringify(result), [short])).toBe(false);
  });

  it("checks the plan after removing known prefixes", () => {
    expect(formatPlanName("default_claude_abc_def_1234", [KEY])).toBeNull();
    expect(formatPlanName("default_claude_sk-live-other", [KEY])).toBeNull();
    expect(formatPlanName("default_claude_max_5x", [KEY])).toBe("Max 5x");
  });

  it("does not treat contract words as a short key", async () => {
    for (const key of ["wee", "ok", "status", "limit", "7d", "week"]) {
      const result = await collectWith({ plan: "prolite" }, key);
      expect(result.usage.status, key).toBe("ok");
      expect(result.usage.planLabel, key).toBe("Prolite · 7d $1.50");
    }
  });

  it("does not match short generic keys inside ordinary text", () => {
    expect(textContainsKey("Weekly limit", ["wee"])).toBe(false);
    expect(textContainsKey("x-wee-y", ["wee"])).toBe(true);
    expect(textContainsKey("token", ["ok"])).toBe(false);
    expect(textContainsKey("prefixskabcdef1234suffix", [KEY])).toBe(true);
    expect(textContainsKey("devsk-abc-12345", ["sk-abc-12345"])).toBe(true);
    expect(textContainsKey("pro skA1b", ["sk-A1b"])).toBe(true);
    expect(textContainsKey("pro sk a 1b", ["sk-A1b"])).toBe(true);
    expect(textContainsKey("pro ska1bc", ["sk-A1b"])).toBe(false);
  });

  it("withholds a key re-assembled from several gateway fields after formatting", async () => {
    const long = "sk-abc-def-123456";
    const split = await collectWith(
      { plan: "pro", quotas: { "sk-abc-weekly-def-123456": { usedPercentage: 10 } } },
      long,
    );
    expect(split.usage.status).toBe("error");
    expect(readingShowsKey(split, [long])).toBe(false);
    const limit = { window: "daily", limit: 10, used: 1 };
    const joined = await collectWith({ plan: "pro" }, long, 1.5, [
      { ...limit, metric: "sk-abc", scope: { type: "key", value: "def-123456" } },
      { ...limit, metric: "sk-abc", scope: { type: "model", value: "gpt" } },
    ]);
    expect(joined.usage.status).toBe("error");
    expect(readingShowsKey(joined, [long])).toBe(false);
  });

  it("keeps ordinary readings with budgets and contract field names", async () => {
    const limits = [
      { source: "budget", metric: "usd", window: "daily", limit: 10, used: 1 },
      { source: "key_quota", metric: "tokens", window: "weekly", limit: 1000, used: 10 },
    ];
    for (const key of ["limit", "status", "usage", "used", "quotas", "source"]) {
      const result = await collectWith({ plan: "prolite" }, key, 1.5, limits);
      expect(result.usage.status, key).toBe("ok");
    }
  });

  it("checks fragments on the shown plan name, not on its prefix", () => {
    expect(formatPlanName("default_antigravity_Ultra", ["sk-antigravity-2q3O0p9C"])).toBe("Ultra");
    expect(formatPlanName("default_antigravity_2q3O0p9C", ["sk-antigravity-2q3O0p9C"])).toBeNull();
    expect(formatPlanName("default_ sk-xn38w5mQ-pPt4aY2g-943aqGEp", [KEY])).toBeNull();
  });
});

describe("readings cached before a key was configured", () => {
  it("are checked against the keys configured now", async () => {
    const { GatewayAdapterRegistry } = await import("../src/adapters/registry.js");
    const { UsageService } = await import("../src/usage-service.js");
    const claudeKey = "sk-test-claude-55bC76X2abcd";
    const codex = target("sk-test-codex-0123456789");
    const limit = { metric: "usd", window: "daily", limit: 10, used: 1 };
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) =>
        String(input).endsWith("/v1/me/status")
          ? Response.json({
              apiKey: { id: "key-1" },
              limits: [
                { ...limit, scope: { type: "key", value: claudeKey } },
                { ...limit, scope: { type: "model", value: "gpt" } },
              ],
            })
          : new Response("Not Found", { status: 404 }),
    });
    let targets: GatewayKeyTarget[] = [codex];
    const service = new UsageService({
      registry: new GatewayAdapterRegistry([adapter]),
      getConfig: () => ({ sourceLabel: "AI Gateway", targets }),
      now: () => NOW_MS,
    });
    const codexId = service.listResources().resources[0]!.id;
    const before = await service.getResource({ resourceId: codexId, refresh: true });
    expect(before.usage.status).toBe("ok");

    // The Claude key is configured (or rotated to) later: the cached reading
    // of Codex must not show it.
    targets = [codex, { ...target(claudeKey), id: "omniroute:claude-code", providerId: "claude-code" }];
    const after = await service.getResource({ resourceId: codexId, refresh: false });
    expect(after.usage.status).toBe("error");
    expect(JSON.stringify(after)).not.toContain("55bC76X2");
    service.dispose();
  });

  it("withhold a cached plan carrying a run of a key configured later", async () => {
    const { GatewayAdapterRegistry } = await import("../src/adapters/registry.js");
    const { UsageService } = await import("../src/usage-service.js");
    const later = "sk-89su4nq6jP-Qyy77cQwQ4-55bC76X2";
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) =>
        String(input).endsWith("/v1/me/status")
          ? Response.json({
              usage: { weekly: { costUsd: 1.5 } },
              accountQuotas: [
                { provider: "codex", plan: "89su4nq6jP", quotas: { weekly: { usedPercentage: 5 } } },
              ],
            })
          : new Response("Not Found", { status: 404 }),
    });
    const codex = target("sk-test-codex-0123456789");
    let targets: GatewayKeyTarget[] = [codex];
    const service = new UsageService({
      registry: new GatewayAdapterRegistry([adapter]),
      getConfig: () => ({ sourceLabel: "AI Gateway", targets }),
      now: () => NOW_MS,
    });
    const codexId = service.listResources().resources[0]!.id;
    expect((await service.getResource({ resourceId: codexId, refresh: true })).usage.planLabel).toBe(
      "89su4nq6jp · 7d $1.50",
    );
    targets = [codex, { ...target(later), id: "omniroute:claude-code", providerId: "claude-code" }];
    const after = await service.getResource({ resourceId: codexId, refresh: false });
    expect(after.usage.status).toBe("error");
    expect(JSON.stringify(after).toLowerCase()).not.toContain("89su4nq6jp");
    service.dispose();
  });

  it("check a reading against keys added during the request, before caching it", async () => {
    const { GatewayAdapterRegistry } = await import("../src/adapters/registry.js");
    const { UsageService } = await import("../src/usage-service.js");
    const later = "sk-test-claude-55bC76X2abcd";
    const limit = { metric: "usd", window: "daily", limit: 10, used: 1 };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        if (!String(input).endsWith("/v1/me/status")) return new Response("Not Found", { status: 404 });
        calls += 1;
        if (calls === 1) {
          await gate;
          return Response.json({
            limits: [
              { ...limit, scope: { type: "key", value: later } },
              { ...limit, scope: { type: "model", value: "gpt" } },
            ],
          });
        }
        return new Response("Bad Gateway", { status: 502 });
      },
    });
    const codex = target("sk-test-codex-0123456789");
    let targets: GatewayKeyTarget[] = [codex];
    const service = new UsageService({
      registry: new GatewayAdapterRegistry([adapter]),
      getConfig: () => ({ sourceLabel: "AI Gateway", targets }),
      now: () => NOW_MS,
      refreshMinIntervalMs: 0,
    });
    const codexId = service.listResources().resources[0]!.id;
    const caller = new AbortController();
    const pending = service.getResource({ resourceId: codexId, refresh: true }, caller.signal);
    targets = [codex, { ...target(later), id: "omniroute:claude-code", providerId: "claude-code" }];
    caller.abort(new Error("client gone"));
    await expect(pending).rejects.toThrow("client gone");
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));

    // The blocked reading is no successful observation, and the key is gone
    // from the configuration: still nothing of it is served.
    targets = [codex];
    const next = await service.getResource({ resourceId: codexId, refresh: true });
    expect(next.usage.status).toBe("error");
    expect(next.observedAt).toBeNull();
    expect(JSON.stringify(next)).not.toContain("55bC76X2");
    service.dispose();
  });
});
