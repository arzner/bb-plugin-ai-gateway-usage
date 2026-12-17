import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createGatewayUsagePlugin } from "../server.js";
import type {
  providerUsageV1Contract,
  UsageResource,
} from "../src/contract.js";
import type { z } from "zod";

type ListResourcesOutput = z.infer<
  (typeof providerUsageV1Contract)["provider-usage.v1.listResources"]["output"]
>;
type GetResourceOutput = z.infer<
  (typeof providerUsageV1Contract)["provider-usage.v1.getResource"]["output"]
>;

const FUTURE_5H = "2026-12-18T02:00:00.000Z";
const FUTURE_7D = "2026-12-23T00:00:00.000Z";

function okCodexStatus(usedPercent = 42, weeklyUsd = 1.25): Response {
  return new Response(
    JSON.stringify({
      apiKey: { id: "k1", name: "Codex Key" },
      usage: { weekly: { listPriceUsd: weeklyUsd } },
      limits: [],
      accountQuotas: [
        {
          provider: "codex",
          connectionId: "c1",
          plan: "prolite",
          quotas: {
            session: {
              usedPercentage: usedPercent,
              remainingPercentage: 100 - usedPercent,
              resetAt: FUTURE_5H,
            },
            weekly: {
              usedPercentage: 30,
              remainingPercentage: 70,
              resetAt: FUTURE_7D,
            },
          },
        },
      ],
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

describe("AI Gateway Usage plugin server integration", () => {
  it("reports needsConfiguration and omits label when zero targets are configured", async () => {
    const fetchMock = vi.fn();
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: {
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "",
      },
    });

    await createGatewayUsagePlugin({ fetchImpl: fetchMock })(bb);

    expect(harness.inspection.needsConfigurationMessages.length).toBe(1);
    expect(harness.inspection.needsConfigurationMessages[0]).toContain(
      "ai-gateway-usage",
    );

    const list = (await harness.behavior.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as ListResourcesOutput;

    expect(list).toEqual({ resources: [] });
    expect("label" in list).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    await harness.lifecycle.dispose();
  });

  it("registers discoverable RPCs, performs zero network calls on listResources, and never leaks secrets", async () => {
    const secretKey = "sk-super-secret-do-not-leak-999";
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/me/status")) {
        return okCodexStatus(22, 0.45);
      }
      return new Response("Not Found", { status: 404 });
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: {
        sourceLabel: "AI Gateway",
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "https://gateway.example.com/v1",
        omnirouteCodexKey: secretKey,
      },
    });

    await createGatewayUsagePlugin({
      fetchImpl: fetchMock,
      now: () => Date.parse("2026-12-17T22:00:00.000Z"),
    })(bb);

    expect(harness.inspection.needsConfigurationMessages).toEqual([]);
    expect(harness.inspection.registrations.rpcMethods).toEqual([
      "provider-usage.v1.listResources",
      "provider-usage.v1.getResource",
    ]);

    const list = (await harness.behavior.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as ListResourcesOutput;

    expect(fetchMock).not.toHaveBeenCalled();
    expect(list.label).toBe("AI Gateway");
    expect(list.resources).toEqual<UsageResource[]>([
      {
        accountKey: null,
        id: "omniroute:codex",
        providerId: "codex",
        label: "Codex (OmniRoute)",
        scope: { kind: "shared" },
      },
    ]);

    const resource = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      {
        resourceId: "omniroute:codex",
        refresh: false,
      },
    )) as GetResourceOutput;

    expect(resource.accountKey).toBeNull();
    expect(resource.usage.status).toBe("ok");
    expect(resource.usage.planLabel).toBe("Prolite · 7d $0.45");

    // Verify secret never leaks in responses or log entries
    const serialized = JSON.stringify({
      list,
      resource,
      logs: harness.inspection.logEntries,
    });
    expect(serialized).not.toContain(secretKey);

    await harness.lifecycle.dispose();
  });

  it("enforces 60s TTL cache, 5s anti-burst refresh floor, settings cache clear, and observedAt preservation on refresh error", async () => {
    let nowMs = Date.parse("2026-12-17T22:00:00.000Z");
    let fetchCount = 0;
    let nextFailure = false;

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/me/status")) {
        fetchCount += 1;
        if (nextFailure) {
          return new Response("Upstream outage", { status: 502 });
        }
        return okCodexStatus(10 + fetchCount * 5, 1.0);
      }
      return new Response("Not Found", { status: 404 });
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: {
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "https://gateway.example.com",
        omnirouteCodexKey: "sk-codex-cache",
      },
    });

    await createGatewayUsagePlugin({
      fetchImpl: fetchMock,
      now: () => nowMs,
    })(bb);

    // 1. Initial fetch
    const first = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: false },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(1);
    expect(first.observedAt).toBe(nowMs);

    // 2. Within 60s TTL with refresh: false -> cache hit
    nowMs += 30_000;
    const cached = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: false },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(1);
    expect(cached.observedAt).toBe(first.observedAt);

    // 3. Past 5s anti-burst floor with refresh: true -> fresh fetch
    const secondRefreshTime = nowMs;
    const refreshed = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: true },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(2);
    expect(refreshed.observedAt).toBe(secondRefreshTime);

    // 4. Within 5s anti-burst floor with refresh: true -> served from cache
    nowMs += 2_000;
    const burstBlocked = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: true },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(2);
    expect(burstBlocked.observedAt).toBe(secondRefreshTime);

    // 5. Later refresh returns error -> preserves prior observedAt
    nowMs += 10_000;
    nextFailure = true;
    const errored = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: true },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(3);
    expect(errored.usage.status).toBe("error");
    expect(errored.observedAt).toBe(secondRefreshTime);

    // 6. Changing settings clears cache and picks up fresh data immediately
    nextFailure = false;
    nowMs += 1_000;
    await harness.behavior.setSettings({
      omnirouteCodexKey: "sk-codex-rotated",
    });
    const afterSettingsChange = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: false },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(4);
    expect(afterSettingsChange.usage.status).toBe("ok");
    expect(afterSettingsChange.observedAt).toBe(nowMs);

    await harness.lifecycle.dispose();
  });

  it("deduplicates concurrent in-flight requests per resourceId", async () => {
    let statusCalls = 0;
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/me/status")) {
        statusCalls += 1;
        await gate;
        return okCodexStatus(33, 0.8);
      }
      return new Response("Not Found", { status: 404 });
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: {
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "https://gateway.example.com",
        omnirouteCodexKey: "sk-codex-dedup",
      },
    });

    await createGatewayUsagePlugin({
      fetchImpl: fetchMock,
      now: () => Date.parse("2026-12-17T22:00:00.000Z"),
    })(bb);

    const p1 = harness.behavior.callRpc("provider-usage.v1.getResource", {
      resourceId: "omniroute:codex",
      refresh: true,
    });
    const p2 = harness.behavior.callRpc("provider-usage.v1.getResource", {
      resourceId: "omniroute:codex",
      refresh: true,
    });
    const p3 = harness.behavior.callRpc("provider-usage.v1.getResource", {
      resourceId: "omniroute:codex",
      refresh: false,
    });

    releaseFetch();
    const results = (await Promise.all([p1, p2, p3])) as GetResourceOutput[];

    expect(statusCalls).toBe(1);
    for (const item of results) {
      expect(item.usage.status).toBe("ok");
    }

    await harness.lifecycle.dispose();
  });

  it("throws not_found RPC refusal for unknown resourceId and aborts in-flight calls on dispose", async () => {
    let aborted = false;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    const fetchMock = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        startedResolve();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        });
      },
    );

    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: {
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "https://gateway.example.com",
        omnirouteCodexKey: "sk-codex-abort",
      },
    });

    await createGatewayUsagePlugin({
      fetchImpl: fetchMock,
      now: () => Date.parse("2026-12-17T22:00:00.000Z"),
    })(bb);

    // Unknown resourceId -> refusal code "not_found"
    await expect(
      harness.behavior.callRpc("provider-usage.v1.getResource", {
        resourceId: "omniroute:does-not-exist",
        refresh: false,
      }),
    ).rejects.toMatchObject({
      code: "not_found",
    });

    // Trigger an in-flight call and dispose the plugin
    const pendingCall = harness.behavior
      .callRpc("provider-usage.v1.getResource", {
        resourceId: "omniroute:codex",
        refresh: true,
      })
      .catch(() => null);

    await started;
    await harness.lifecycle.dispose();
    await pendingCall;

    expect(aborted).toBe(true);
  });
});
