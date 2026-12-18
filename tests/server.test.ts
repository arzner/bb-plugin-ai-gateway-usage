import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createGatewayUsagePlugin } from "../server.js";
import { OmniRouteUsageAdapter } from "../src/adapters/omniroute.js";
import { GatewayAdapterRegistry } from "../src/adapters/registry.js";
import type {
  providerUsageV1Contract,
  UsageResource,
} from "../src/contract.js";
import { UsageService } from "../src/usage-service.js";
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
      "AI Gateway Usage",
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

    // 6. Changing settings rotates the opaque public resource ID, clears cache, and fetches fresh data
    nextFailure = false;
    nowMs += 1_000;
    await harness.behavior.setSettings({
      omnirouteCodexKey: "sk-codex-rotated",
    });
    const listAfterRotate = (await harness.behavior.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as ListResourcesOutput;
    expect(listAfterRotate.resources).toHaveLength(1);
    const rotatedId = listAfterRotate.resources[0]!.id;
    expect(rotatedId).toBe("omniroute:codex:r2");
    expect(rotatedId).not.toContain("sk-codex-rotated");

    // Old resource ID now returns not_found so BB's consumer cache evicts the previous account
    await expect(
      harness.behavior.callRpc("provider-usage.v1.getResource", {
        resourceId: "omniroute:codex",
        refresh: false,
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    const afterSettingsChange = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: rotatedId, refresh: false },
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

  it("aborts in-flight requests and never caches stale responses when a virtual key rotates", async () => {
    let releaseOldFetch!: () => void;
    const oldFetchGate = new Promise<void>((resolve) => {
      releaseOldFetch = resolve;
    });
    let oldRequestStartedResolve!: () => void;
    const oldRequestStarted = new Promise<void>((resolve) => {
      oldRequestStartedResolve = resolve;
    });
    let oldRequestAborted = false;
    const seenAuthHeaders: string[] = [];

    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = new Headers(init?.headers);
        const auth = headers.get("authorization") ?? "";
        if (url.endsWith("/v1/me/status")) {
          seenAuthHeaders.push(auth);
          if (auth === "Bearer sk-old-key") {
            oldRequestStartedResolve();
            init?.signal?.addEventListener("abort", () => {
              oldRequestAborted = true;
            });
            await oldFetchGate;
            return okCodexStatus(99, 9.99);
          }
          if (auth === "Bearer sk-new-key") {
            return okCodexStatus(12, 0.12);
          }
        }
        return new Response("Not Found", { status: 404 });
      },
    );

    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: {
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "https://gateway.example.com",
        omnirouteCodexKey: "sk-old-key",
      },
    });

    await createGatewayUsagePlugin({
      fetchImpl: fetchMock,
      now: () => Date.parse("2026-12-17T22:00:00.000Z"),
    })(bb);

    const oldCall = harness.behavior
      .callRpc("provider-usage.v1.getResource", {
        resourceId: "omniroute:codex",
        refresh: true,
      })
      .catch(() => null);

    await oldRequestStarted;

    // Rotate key while old request is still in flight
    await harness.behavior.setSettings({
      omnirouteCodexKey: "sk-new-key",
    });
    expect(oldRequestAborted).toBe(true);

    // Resolve the old request gate after rotation so it cannot poison cache
    releaseOldFetch();
    await oldCall;

    const listAfter = (await harness.behavior.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as ListResourcesOutput;
    expect(listAfter.resources.map((r) => r.id)).toEqual(["omniroute:codex:r2"]);

    // Old resource ID must be rejected as not_found
    await expect(
      harness.behavior.callRpc("provider-usage.v1.getResource", {
        resourceId: "omniroute:codex",
        refresh: false,
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    const newResult = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      {
        resourceId: "omniroute:codex:r2",
        refresh: false,
      },
    )) as GetResourceOutput;

    expect(seenAuthHeaders).toEqual(["Bearer sk-old-key", "Bearer sk-new-key"]);
    expect(newResult.usage.status).toBe("ok");
    expect(newResult.usage.planLabel).toBe("Prolite · 7d $0.12");
    if (newResult.usage.status === "ok") {
      expect(newResult.usage.windows[0]?.usedPercent).toBe(12);
    }

    await harness.lifecycle.dispose();
  });

  it("re-checks needsConfiguration when settings.onChange removes the last configured key", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: {
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "https://gateway.example.com",
        omnirouteCodexKey: "sk-only-key",
      },
    });

    await createGatewayUsagePlugin({
      fetchImpl: async () => okCodexStatus(10, 0.1),
    })(bb);

    expect(harness.inspection.needsConfigurationMessages).toHaveLength(0);

    await harness.behavior.setSettings({
      omnirouteCodexKey: "",
    });

    expect(harness.inspection.needsConfigurationMessages).toHaveLength(1);
    const list = (await harness.behavior.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as ListResourcesOutput;
    expect(list).toEqual({ resources: [] });

    await harness.lifecycle.dispose();
  });

  it("preserves observedAt accurately across 401 -> 502 and ok(t1) -> 401(t2) -> 502(t3)", async () => {
    let nowMs = Date.parse("2026-12-17T22:00:00.000Z");
    let mode: "401" | "502" | "ok" = "401";

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/me/status")) {
        if (mode === "401") return new Response("Unauthorized", { status: 401 });
        if (mode === "502") return new Response("Bad Gateway", { status: 502 });
        return okCodexStatus(25, 1.5);
      }
      return new Response("Not Found", { status: 404 });
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: {
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "https://gateway.example.com",
        omnirouteCodexKey: "sk-codex-obs",
      },
    });

    await createGatewayUsagePlugin({
      fetchImpl: fetchMock,
      now: () => nowMs,
    })(bb);

    // 401 -> observedAt is null
    const r401 = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: true },
    )) as GetResourceOutput;
    expect(r401.usage.status).toBe("unauthenticated");
    expect(r401.observedAt).toBeNull();

    // 401 -> 502: observedAt stays null
    nowMs += 10_000;
    mode = "502";
    const r502After401 = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: true },
    )) as GetResourceOutput;
    expect(r502After401.usage.status).toBe("error");
    expect(r502After401.observedAt).toBeNull();

    // ok(t1) -> stamps observedAt = t1
    nowMs += 10_000;
    const t1 = nowMs;
    mode = "ok";
    const rOk = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: true },
    )) as GetResourceOutput;
    expect(rOk.usage.status).toBe("ok");
    expect(rOk.observedAt).toBe(t1);

    // ok(t1) -> 401(t2): preserves t1
    nowMs += 10_000;
    mode = "401";
    const r401AfterOk = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: true },
    )) as GetResourceOutput;
    expect(r401AfterOk.usage.status).toBe("unauthenticated");
    expect(r401AfterOk.observedAt).toBe(t1);

    // ok(t1) -> 401(t2) -> 502(t3): still preserves t1
    nowMs += 10_000;
    mode = "502";
    const r502AfterOk = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: true },
    )) as GetResourceOutput;
    expect(r502AfterOk.usage.status).toBe("error");
    expect(r502AfterOk.observedAt).toBe(t1);

    await harness.lifecycle.dispose();
  });

  it("expires cache early when a cached window resetsAt elapses and sanitizes resetsAt during anti-burst", async () => {
    let nowMs = Date.parse("2026-12-17T22:00:00.000Z");
    const soonReset = "2026-12-17T22:00:03.000Z";
    let fetchCount = 0;

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/me/status")) {
        fetchCount += 1;
        return new Response(
          JSON.stringify({
            apiKey: { id: "k1", name: "Codex" },
            accountQuotas: [
              {
                provider: "codex",
                quotas: {
                  session: {
                    usedPercentage: 50,
                    resetAt: fetchCount === 1 ? soonReset : FUTURE_5H,
                  },
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: {
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "https://gateway.example.com",
        omnirouteCodexKey: "sk-codex-reset",
      },
    });

    await createGatewayUsagePlugin({
      fetchImpl: fetchMock,
      now: () => nowMs,
    })(bb);

    const first = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: false },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(1);
    expect(first.usage.status).toBe("ok");
    if (first.usage.status === "ok") {
      expect(first.usage.windows[0]?.resetsAt).toBe(soonReset);
    }

    // Advance 4s: past soonReset (3s), still within 5s anti-burst window
    nowMs += 4_000;
    const antiBurstHit = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: true },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(1);
    if (antiBurstHit.usage.status === "ok") {
      // Elapsed reset must be sanitized to null on output
      expect(antiBurstHit.usage.windows[0]?.resetsAt).toBeNull();
    }

    // refresh: false must notice earliestResetAtMs elapsed and re-fetch despite 60s TTL
    const afterReset = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: false },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(2);
    if (afterReset.usage.status === "ok") {
      expect(afterReset.usage.windows[0]?.resetsAt).toBe(FUTURE_5H);
    }

    await harness.lifecycle.dispose();
  });

  it("honors per-caller AbortSignal without aborting shared in-flight work for other callers", async () => {
    let statusCalls = 0;
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          statusCalls += 1;
          await gate;
          return okCodexStatus(30, 0.5);
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    const registry = new GatewayAdapterRegistry([adapter]);
    const service = new UsageService({
      registry,
      getConfig: () => ({
        sourceLabel: "AI Gateway",
        targets: [
          {
            id: "omniroute:codex",
            adapter: "omniroute",
            providerId: "codex",
            gatewayProviderHint: "codex",
            label: "Codex (OmniRoute)",
            baseUrl: "https://gateway.example.com",
            apiKey: "sk-shared",
          },
        ],
      }),
      now: () => Date.parse("2026-12-17T22:00:00.000Z"),
    });

    const caller1 = new AbortController();
    const caller2 = new AbortController();

    const p1 = service.getResource(
      { resourceId: "omniroute:codex", refresh: true },
      caller1.signal,
    );
    const p2 = service.getResource(
      { resourceId: "omniroute:codex", refresh: true },
      caller2.signal,
    );

    caller1.abort(new Error("caller1-disconnected"));
    await expect(p1).rejects.toThrow("caller1-disconnected");

    releaseFetch();
    const res2 = await p2;
    expect(statusCalls).toBe(1);
    expect(res2.usage.status).toBe("ok");

    service.dispose();
  });

  it("rotates opaque public resource IDs on account/gateway change so BB evicts Account A cache when Account B fails with 502", async () => {
    const keyA = "sk-account-a-secret";
    const keyB = "sk-account-b-secret";
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = new Headers(init?.headers);
        const auth = headers.get("authorization") ?? "";
        if (url.endsWith("/v1/me/status")) {
          if (auth === `Bearer ${keyA}`) {
            return okCodexStatus(12, 0.12);
          }
          if (auth === `Bearer ${keyB}`) {
            return new Response("Bad Gateway", { status: 502 });
          }
        }
        return new Response("Not Found", { status: 404 });
      },
    );

    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: {
        sourceLabel: "AI Gateway",
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "https://gateway.example.com",
        omnirouteCodexKey: keyA,
      },
    });

    await createGatewayUsagePlugin({
      fetchImpl: fetchMock,
      now: () => Date.parse("2026-12-17T22:00:00.000Z"),
    })(bb);

    // 1. Account A succeeds at 12% under initial ID "omniroute:codex"
    const listA = (await harness.behavior.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as ListResourcesOutput;
    expect(listA.resources.map((r) => r.id)).toEqual(["omniroute:codex"]);

    const resA = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex", refresh: false },
    )) as GetResourceOutput;
    expect(resA.usage.status).toBe("ok");
    if (resA.usage.status === "ok") {
      expect(resA.usage.windows[0]?.usedPercent).toBe(12);
    }

    // 2. Changing sourceLabel alone does NOT rotate the target resource ID
    await harness.behavior.setSettings({ sourceLabel: "Custom Label" });
    const listSame = (await harness.behavior.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as ListResourcesOutput;
    expect(listSame.label).toBe("Custom Label");
    expect(listSame.resources.map((r) => r.id)).toEqual(["omniroute:codex"]);

    // 3. Rotate to Account B (whose fetch fails with 502)
    await harness.behavior.setSettings({ omnirouteCodexKey: keyB });
    const listB = (await harness.behavior.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as ListResourcesOutput;
    expect(listB.resources.map((r) => r.id)).toEqual(["omniroute:codex:r2"]);
    expect(listB.resources[0]?.id).not.toContain(keyB);

    // Old ID from Account A is gone -> not_found triggers eviction in BB consumer
    await expect(
      harness.behavior.callRpc("provider-usage.v1.getResource", {
        resourceId: "omniroute:codex",
        refresh: false,
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    // New ID for Account B returns error with observedAt: null (never Account A's 12% or timestamp)
    const resB = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: "omniroute:codex:r2", refresh: false },
    )) as GetResourceOutput;
    expect(resB.usage.status).toBe("error");
    expect(resB.observedAt).toBeNull();

    // 4. Rotating back A -> B -> A increments revision monotonically (:r3), never reusing :r1
    await harness.behavior.setSettings({ omnirouteCodexKey: keyA });
    const listA2 = (await harness.behavior.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as ListResourcesOutput;
    expect(listA2.resources.map((r) => r.id)).toEqual(["omniroute:codex:r3"]);

    // 5. Removing and re-adding the target also increments revision (:r4)
    await harness.behavior.setSettings({ omnirouteCodexKey: "" });
    await harness.behavior.callRpc("provider-usage.v1.listResources", {});
    await harness.behavior.setSettings({ omnirouteCodexKey: keyA });
    const listReadded = (await harness.behavior.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as ListResourcesOutput;
    expect(listReadded.resources.map((r) => r.id)).toEqual([
      "omniroute:codex:r4",
    ]);

    await harness.lifecycle.dispose();
  });
});
