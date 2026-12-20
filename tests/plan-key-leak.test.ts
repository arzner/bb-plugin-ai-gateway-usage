import { describe, expect, it } from "vitest";
import {
  formatPlanName,
  OmniRouteUsageAdapter,
  textContainsKey,
} from "../src/adapters/omniroute.js";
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

  it("does not match short generic keys inside ordinary text", () => {
    expect(textContainsKey("Weekly limit", ["wee"])).toBe(false);
    expect(textContainsKey("x-wee-y", ["wee"])).toBe(true);
  });
});
