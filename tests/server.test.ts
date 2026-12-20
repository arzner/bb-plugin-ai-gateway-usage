import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createGatewayUsagePlugin } from "../server.js";
import { OmniRouteUsageAdapter } from "../src/adapters/omniroute.js";
import { GatewayAdapterRegistry } from "../src/adapters/registry.js";
import type { providerUsageV1Contract } from "../src/contract.js";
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

async function listFirstResourceId(
  callRpc: (method: string, input?: unknown) => Promise<unknown>,
  providerId = "codex",
): Promise<string> {
  const list = (await callRpc(
    "provider-usage.v1.listResources",
    {},
  )) as ListResourcesOutput;
  const match = list.resources.find((r) => r.providerId === providerId);
  if (!match) {
    throw new Error(`No resource found for providerId "${providerId}"`);
  }
  return match.id;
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
    expect(list.resources).toHaveLength(1);
    const codexResource = list.resources[0]!;
    expect(codexResource.id).toMatch(/^omniroute:codex~[0-9a-f]{12}$/);
    expect(codexResource.accountKey).toBeNull();
    expect(codexResource.providerId).toBe("codex");
    expect(codexResource.label).toBe("Codex (OmniRoute)");
    expect(codexResource.scope).toEqual({ kind: "shared" });

    const resource = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      {
        resourceId: codexResource.id,
        refresh: false,
      },
    )) as GetResourceOutput;

    expect(resource.accountKey).toBeNull();
    expect(resource.usage.status).toBe("ok");
    expect(resource.usage.planLabel).toBe("Prolite · 7d $0.45");

    // Verify secret never leaks in responses, KV storage, or log entries
    const kvState = await bb.storage.kv.get("resource-bindings.v1");
    const serialized = JSON.stringify({
      list,
      resource,
      kvState,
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

    const initialId = await listFirstResourceId(harness.behavior.callRpc);

    // 1. Initial fetch
    const first = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: initialId, refresh: false },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(1);
    expect(first.observedAt).toBe(nowMs);

    // 2. Within 60s TTL with refresh: false -> cache hit
    nowMs += 30_000;
    const cached = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: initialId, refresh: false },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(1);
    expect(cached.observedAt).toBe(first.observedAt);

    // 3. Past 5s anti-burst floor with refresh: true -> fresh fetch
    const secondRefreshTime = nowMs;
    const refreshed = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: initialId, refresh: true },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(2);
    expect(refreshed.observedAt).toBe(secondRefreshTime);

    // 4. Within 5s anti-burst floor with refresh: true -> served from cache
    nowMs += 2_000;
    const burstBlocked = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: initialId, refresh: true },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(2);
    expect(burstBlocked.observedAt).toBe(secondRefreshTime);

    // 5. Later refresh returns error -> preserves prior observedAt
    nowMs += 10_000;
    nextFailure = true;
    const errored = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: initialId, refresh: true },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(3);
    expect(errored.usage.status).toBe("error");
    expect(errored.observedAt).toBe(secondRefreshTime);

    // 6. Rotating key issues a brand-new opaque public resource ID, clears cache, and fetches fresh data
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
    expect(rotatedId).toMatch(/^omniroute:codex~[0-9a-f]{12}$/);
    expect(rotatedId).not.toBe(initialId);
    expect(rotatedId).not.toContain("sk-codex-rotated");

    // Old resource ID now returns not_found so BB's consumer cache evicts the previous account
    await expect(
      harness.behavior.callRpc("provider-usage.v1.getResource", {
        resourceId: initialId,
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

    const codexId = await listFirstResourceId(harness.behavior.callRpc);

    const p1 = harness.behavior.callRpc("provider-usage.v1.getResource", {
      resourceId: codexId,
      refresh: true,
    });
    const p2 = harness.behavior.callRpc("provider-usage.v1.getResource", {
      resourceId: codexId,
      refresh: true,
    });
    const p3 = harness.behavior.callRpc("provider-usage.v1.getResource", {
      resourceId: codexId,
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

    const codexId = await listFirstResourceId(harness.behavior.callRpc);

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
        resourceId: codexId,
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

    const oldId = await listFirstResourceId(harness.behavior.callRpc);

    const oldCall = harness.behavior
      .callRpc("provider-usage.v1.getResource", {
        resourceId: oldId,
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

    const newId = await listFirstResourceId(harness.behavior.callRpc);
    expect(newId).toMatch(/^omniroute:codex~[0-9a-f]{12}$/);
    expect(newId).not.toBe(oldId);

    // Old resource ID must be rejected as not_found
    await expect(
      harness.behavior.callRpc("provider-usage.v1.getResource", {
        resourceId: oldId,
        refresh: false,
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    const newResult = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      {
        resourceId: newId,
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

    const codexId = await listFirstResourceId(harness.behavior.callRpc);

    // 401 -> observedAt is null
    const r401 = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: codexId, refresh: true },
    )) as GetResourceOutput;
    expect(r401.usage.status).toBe("unauthenticated");
    expect(r401.observedAt).toBeNull();

    // 401 -> 502: observedAt stays null
    nowMs += 10_000;
    mode = "502";
    const r502After401 = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: codexId, refresh: true },
    )) as GetResourceOutput;
    expect(r502After401.usage.status).toBe("error");
    expect(r502After401.observedAt).toBeNull();

    // ok(t1) -> stamps observedAt = t1
    nowMs += 10_000;
    const t1 = nowMs;
    mode = "ok";
    const rOk = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: codexId, refresh: true },
    )) as GetResourceOutput;
    expect(rOk.usage.status).toBe("ok");
    expect(rOk.observedAt).toBe(t1);

    // ok(t1) -> 401(t2): preserves t1
    nowMs += 10_000;
    mode = "401";
    const r401AfterOk = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: codexId, refresh: true },
    )) as GetResourceOutput;
    expect(r401AfterOk.usage.status).toBe("unauthenticated");
    expect(r401AfterOk.observedAt).toBe(t1);

    // ok(t1) -> 401(t2) -> 502(t3): still preserves t1
    nowMs += 10_000;
    mode = "502";
    const r502AfterOk = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: codexId, refresh: true },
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

    const codexId = await listFirstResourceId(harness.behavior.callRpc);

    const first = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: codexId, refresh: false },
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
      { resourceId: codexId, refresh: true },
    )) as GetResourceOutput;
    expect(fetchCount).toBe(1);
    if (antiBurstHit.usage.status === "ok") {
      // Elapsed reset must be sanitized to null on output
      expect(antiBurstHit.usage.windows[0]?.resetsAt).toBeNull();
    }

    // refresh: false must notice earliestResetAtMs elapsed and re-fetch despite 60s TTL
    const afterReset = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: codexId, refresh: false },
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

    const codexId = service.listResources().resources[0]!.id;

    const caller1 = new AbortController();
    const caller2 = new AbortController();

    const p1 = service.getResource(
      { resourceId: codexId, refresh: true },
      caller1.signal,
    );
    const p2 = service.getResource(
      { resourceId: codexId, refresh: true },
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

  it("persists opaque CSPRNG resourceId across plugin reloads, rotates on key change across reloads, and preserves cache/observedAt on sourceLabel-only updates", async () => {
    let nowMs = Date.parse("2026-12-17T22:00:00.000Z");
    const keyA = "sk-account-a-secret";
    const keyB = "sk-account-b-secret";
    let failKeyA = false;
    let statusCalls = 0;

    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = new Headers(init?.headers);
        const auth = headers.get("authorization") ?? "";
        if (url.endsWith("/v1/me/status")) {
          statusCalls += 1;
          if (auth === `Bearer ${keyA}`) {
            if (failKeyA) {
              return new Response("Bad Gateway", { status: 502 });
            }
            return okCodexStatus(12, 0.12);
          }
          if (auth === `Bearer ${keyB}`) {
            return new Response("Bad Gateway", { status: 502 });
          }
        }
        return new Response("Not Found", { status: 404 });
      },
    );

    // Simulated BB consumer cache keyed by (pluginId, resource.id)
    const bbConsumerCache = new Map<string, GetResourceOutput>();

    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: {
        sourceLabel: "AI Gateway",
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "https://gateway.example.com",
        omnirouteCodexKey: keyA,
      },
    });

    const pluginFactory = createGatewayUsagePlugin({
      fetchImpl: fetchMock,
      now: () => nowMs,
    });
    await pluginFactory(bb);

    // 1. Instance 1 loads with Key A -> succeeds at 12%
    const idA1 = await listFirstResourceId(harness.behavior.callRpc);
    expect(idA1).toMatch(/^omniroute:codex~[0-9a-f]{12}$/);
    expect(idA1).not.toContain(keyA);

    const t1 = nowMs;
    const resA = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: idA1, refresh: false },
    )) as GetResourceOutput;
    expect(resA.usage.status).toBe("ok");
    expect(resA.observedAt).toBe(t1);
    bbConsumerCache.set(idA1, resA);

    // 2. Changing ONLY sourceLabel keeps the same resourceId, keeps cached measurement,
    //    and preserves lastObservedAt even when a subsequent refresh returns 502
    nowMs += 10_000;
    await harness.behavior.setSettings({ sourceLabel: "Custom Gateway Label" });
    const listAfterLabelChange = (await harness.behavior.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as ListResourcesOutput;
    expect(listAfterLabelChange.label).toBe("Custom Gateway Label");
    expect(listAfterLabelChange.resources.map((r) => r.id)).toEqual([idA1]);

    // Still served from TTL cache without extra fetch
    const cachedAfterLabel = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: idA1, refresh: false },
    )) as GetResourceOutput;
    expect(statusCalls).toBe(1);
    expect(cachedAfterLabel.observedAt).toBe(t1);

    // Expire TTL and fail Key A with 502 -> observedAt still preserves t1
    nowMs += 70_000;
    failKeyA = true;
    const failedAfterLabel = (await harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: idA1, refresh: false },
    )) as GetResourceOutput;
    expect(statusCalls).toBe(2);
    expect(failedAfterLabel.usage.status).toBe("error");
    expect(failedAfterLabel.observedAt).toBe(t1);

    // 3. Reload plugin with the SAME Key A -> persisted KV keeps exact same resourceId & lastObservedAt
    const reloadedSame = await harness.lifecycle.reload(pluginFactory);
    const idA2 = await listFirstResourceId(reloadedSame.harness.behavior.callRpc);
    expect(idA2).toBe(idA1);

    // Even right after reload, if Key A fails with 502, persisted lastObservedAt (t1) is preserved
    const failedAfterReload = (await reloadedSame.harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: idA2, refresh: false },
    )) as GetResourceOutput;
    expect(failedAfterReload.usage.status).toBe("error");
    expect(failedAfterReload.observedAt).toBe(t1);

    // 4. Rotate to Key B (returns 502) and reload plugin -> brand-new never-reused resourceId
    await reloadedSame.harness.behavior.setSettings({ omnirouteCodexKey: keyB });
    const reloadedKeyB = await reloadedSame.harness.lifecycle.reload(pluginFactory);

    const listB = (await reloadedKeyB.harness.behavior.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as ListResourcesOutput;
    expect(listB.resources).toHaveLength(1);
    const idB = listB.resources[0]!.id;
    expect(idB).toMatch(/^omniroute:codex~[0-9a-f]{12}$/);
    expect(idB).not.toBe(idA1);
    expect(idB).not.toContain(keyB);

    // Consumer evicts any ID not present in listResources -> Account A's 12% is gone
    for (const cachedId of [...bbConsumerCache.keys()]) {
      if (!listB.resources.some((r) => r.id === cachedId)) {
        bbConsumerCache.delete(cachedId);
      }
    }
    expect(bbConsumerCache.has(idA1)).toBe(false);

    // Old resource ID from Account A returns not_found
    await expect(
      reloadedKeyB.harness.behavior.callRpc("provider-usage.v1.getResource", {
        resourceId: idA1,
        refresh: false,
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    // Account B returns error with observedAt: null (never Account A's 12% or timestamp)
    const resB = (await reloadedKeyB.harness.behavior.callRpc(
      "provider-usage.v1.getResource",
      { resourceId: idB, refresh: false },
    )) as GetResourceOutput;
    expect(resB.usage.status).toBe("error");
    expect(resB.observedAt).toBeNull();

    // 5. Rotating back A -> B -> A allocates a brand-new ID (never reusing idA1)
    failKeyA = false;
    await reloadedKeyB.harness.behavior.setSettings({ omnirouteCodexKey: keyA });
    const idA3 = await listFirstResourceId(reloadedKeyB.harness.behavior.callRpc);
    expect(idA3).toMatch(/^omniroute:codex~[0-9a-f]{12}$/);
    expect(idA3).not.toBe(idA1);
    expect(idA3).not.toBe(idB);

    await reloadedKeyB.harness.lifecycle.dispose();
  });

  it("drains queued KV persistence writes during async dispose so rotated bindings survive immediate reload", async () => {
    const store = new Map<string, unknown>();
    let kvSetStartedResolve!: () => void;
    const kvSetStarted = new Promise<void>((resolve) => {
      kvSetStartedResolve = resolve;
    });
    let releaseKvSet!: () => void;
    let delayNextSet = false;
    let setGate = Promise.resolve();

    const delayedKv = {
      async get<T>(key: string): Promise<T | undefined> {
        return store.get(key) as T | undefined;
      },
      async set(key: string, value: unknown): Promise<void> {
        if (delayNextSet) {
          delayNextSet = false;
          kvSetStartedResolve();
          await setGate;
        }
        store.set(key, structuredClone(value));
      },
      async delete(key: string): Promise<void> {
        store.delete(key);
      },
      async list(prefix?: string): Promise<string[]> {
        return [...store.keys()].filter((k) => !prefix || k.startsWith(prefix));
      },
    };

    let activeKey = "sk-key-a";
    let nowMs = Date.parse("2026-12-17T22:00:00.000Z");
    const adapter = new OmniRouteUsageAdapter({
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/v1/me/status")) {
          return okCodexStatus(25, 0.5);
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    const registry = new GatewayAdapterRegistry([adapter]);
    const makeConfig = () => ({
      sourceLabel: "AI Gateway",
      targets: [
        {
          id: "omniroute:codex",
          adapter: "omniroute" as const,
          providerId: "codex",
          gatewayProviderHint: "codex",
          label: "Codex (OmniRoute)",
          baseUrl: "https://gateway.example.com",
          apiKey: activeKey,
        },
      ],
    });

    const service1 = new UsageService({
      registry,
      getConfig: makeConfig,
      kv: delayedKv,
      now: () => nowMs,
    });
    await service1.init();

    const id1 = service1.listResources().resources[0]!.id;
    // Rotate key and observe with delayed kv.set
    activeKey = "sk-key-b";
    service1.reconcileConfiguration();
    const id2 = service1.listResources().resources[0]!.id;
    expect(id2).not.toBe(id1);

    // Queue a delayed KV write via getResource (persisting lastObservedAt) and immediately call dispose()
    delayNextSet = true;
    setGate = new Promise<void>((resolve) => {
      releaseKvSet = resolve;
    });
    const tObs = nowMs;
    const res = await service1.getResource({ resourceId: id2, refresh: false });
    expect(res.observedAt).toBe(tObs);
    await kvSetStarted;

    let disposeResolved = false;
    const disposePromise = service1.dispose().then(() => {
      disposeResolved = true;
    });
    await Promise.resolve();
    expect(disposeResolved).toBe(false);

    releaseKvSet();
    await disposePromise;
    expect(disposeResolved).toBe(true);

    // A fresh UsageService instance on the same KV must see the exact rotated id2 and persisted tObs
    const service2 = new UsageService({
      registry: new GatewayAdapterRegistry([
        new OmniRouteUsageAdapter({
          fetchImpl: async () => new Response("Bad Gateway", { status: 502 }),
        }),
      ]),
      getConfig: makeConfig,
      kv: delayedKv,
      now: () => nowMs + 60_000,
    });
    await service2.init();

    expect(service2.listResources().resources[0]!.id).toBe(id2);
    const failedRes = await service2.getResource({
      resourceId: id2,
      refresh: false,
    });
    expect(failedRes.usage.status).toBe("error");
    expect(failedRes.observedAt).toBe(tObs);

    await service2.dispose();
  });

  it("retries kv.get once and refuses to overwrite healthy persisted KV bindings on persistent kv.get errors", async () => {
    const store = new Map<string, unknown>();
    let failGetCount = 0;
    let setCalls = 0;

    const flakyKv = {
      async get<T>(key: string): Promise<T | undefined> {
        if (failGetCount > 0) {
          failGetCount -= 1;
          throw new Error("transient sqlite busy");
        }
        return store.get(key) as T | undefined;
      },
      async set(key: string, value: unknown): Promise<void> {
        setCalls += 1;
        store.set(key, structuredClone(value));
      },
      async delete(key: string): Promise<void> {
        store.delete(key);
      },
      async list(prefix?: string): Promise<string[]> {
        return [...store.keys()].filter((k) => !prefix || k.startsWith(prefix));
      },
    };

    let nowMs = Date.parse("2026-12-17T22:00:00.000Z");
    let failUpstream = false;
    const makeRegistry = () =>
      new GatewayAdapterRegistry([
        new OmniRouteUsageAdapter({
          fetchImpl: async (input) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.endsWith("/v1/me/status")) {
              if (failUpstream) {
                return new Response("Bad Gateway", { status: 502 });
              }
              return okCodexStatus(25, 0.5);
            }
            return new Response("Not Found", { status: 404 });
          },
        }),
      ]);

    const makeConfig = () => ({
      sourceLabel: "AI Gateway",
      targets: [
        {
          id: "omniroute:codex",
          adapter: "omniroute" as const,
          providerId: "codex",
          gatewayProviderHint: "codex",
          label: "Codex (OmniRoute)",
          baseUrl: "https://gateway.example.com",
          apiKey: "sk-key-stable",
        },
      ],
    });

    // 1. Healthy initial instance writes persisted binding + tObs to KV
    const service1 = new UsageService({
      registry: makeRegistry(),
      getConfig: makeConfig,
      kv: flakyKv,
      now: () => nowMs,
    });
    await service1.init();
    const id1 = service1.listResources().resources[0]!.id;
    const tObs = nowMs;
    const res1 = await service1.getResource({ resourceId: id1, refresh: false });
    expect(res1.usage.status).toBe("ok");
    expect(res1.observedAt).toBe(tObs);
    await service1.dispose();

    // 2. Subcase A: kv.get fails once, then succeeds on immediate retry in init()
    failGetCount = 1;
    failUpstream = true;
    nowMs += 60_000;
    const serviceRetry = new UsageService({
      registry: makeRegistry(),
      getConfig: makeConfig,
      kv: flakyKv,
      now: () => nowMs,
    });
    await serviceRetry.init();
    expect(serviceRetry.listResources().resources[0]!.id).toBe(id1);
    const retryRes = await serviceRetry.getResource({
      resourceId: id1,
      refresh: false,
    });
    expect(retryRes.usage.status).toBe("error");
    expect(retryRes.observedAt).toBe(tObs);
    await serviceRetry.dispose();

    // 3. Subcase B: kv.get fails persistently throughout service2.init() ->
    //    service2 must NOT overwrite KV (zero kv.set calls)
    const setCallsBefore = setCalls;
    failGetCount = 10;
    failUpstream = false;
    nowMs += 60_000;
    const service2 = new UsageService({
      registry: makeRegistry(),
      getConfig: makeConfig,
      kv: flakyKv,
      now: () => nowMs,
    });
    await service2.init();
    const ephemeralId = service2.listResources().resources[0]!.id;
    expect(ephemeralId).not.toBe(id1);
    // Fetching & reconciling under kvReadFailed must still not clobber KV
    await service2.getResource({ resourceId: ephemeralId, refresh: false });
    service2.reconcileConfiguration();
    await service2.dispose();
    expect(setCalls).toBe(setCallsBefore);

    // 4. Subsequent service3.init() once kv.get recovers still gets original id1 & tObs
    failGetCount = 0;
    failUpstream = true;
    nowMs += 60_000;
    const service3 = new UsageService({
      registry: makeRegistry(),
      getConfig: makeConfig,
      kv: flakyKv,
      now: () => nowMs,
    });
    await service3.init();
    expect(service3.listResources().resources[0]!.id).toBe(id1);
    const recoveredRes = await service3.getResource({
      resourceId: id1,
      refresh: false,
    });
    expect(recoveredRes.usage.status).toBe("error");
    expect(recoveredRes.observedAt).toBe(tObs);
    await service3.dispose();
  });
});

describe("UsageService binding persistence failures", () => {
  it("retries an unsaved binding on dispose and reports the failure without secrets", async () => {
    const store = new Map<string, unknown>();
    let failSets = 1;
    const kv = {
      async get<T>(key: string): Promise<T | undefined> {
        return store.get(key) as T | undefined;
      },
      async set(key: string, value: unknown): Promise<void> {
        if (failSets > 0) {
          failSets -= 1;
          throw new Error("disk full: sk-secret-must-not-leak");
        }
        store.set(key, structuredClone(value));
      },
      async delete(key: string): Promise<void> {
        store.delete(key);
      },
      async list(): Promise<string[]> {
        return [...store.keys()];
      },
    };
    const config = () => ({
      sourceLabel: "AI Gateway",
      targets: [
        {
          id: "omniroute:codex",
          adapter: "omniroute" as const,
          providerId: "codex",
          gatewayProviderHint: "codex",
          label: "Codex (OmniRoute)",
          baseUrl: "https://gateway.example.com",
          apiKey: "sk-key-stable",
        },
      ],
    });
    const registry = new GatewayAdapterRegistry([
      new OmniRouteUsageAdapter({ fetchImpl: async () => okCodexStatus() }),
    ]);

    // The first write fails; the plugin reloads before any successful measurement.
    const errors: string[] = [];
    const service1 = new UsageService({
      registry,
      getConfig: config,
      kv,
      onPersistError: (message) => errors.push(message),
    });
    await service1.init();
    const id1 = service1.listResources().resources[0]!.id;
    expect(store.size).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain("sk-");
    await service1.dispose();
    expect(store.size).toBe(1);

    const service2 = new UsageService({ registry, getConfig: config, kv });
    await service2.init();
    expect(service2.listResources().resources[0]!.id).toBe(id1);
    await service2.dispose();
  });

  it("reports when the binding still cannot be saved on dispose", async () => {
    const kv = {
      async get<T>(): Promise<T | undefined> {
        return undefined;
      },
      async set(): Promise<void> {
        throw new Error("read-only storage");
      },
      async delete(): Promise<void> {},
      async list(): Promise<string[]> {
        return [];
      },
    };
    const errors: string[] = [];
    const service = new UsageService({
      registry: new GatewayAdapterRegistry([
        new OmniRouteUsageAdapter({ fetchImpl: async () => okCodexStatus() }),
      ]),
      getConfig: () => ({
        sourceLabel: "AI Gateway",
        targets: [
          {
            id: "omniroute:codex",
            adapter: "omniroute" as const,
            providerId: "codex",
            label: "Codex (OmniRoute)",
            baseUrl: "https://gateway.example.com",
            apiKey: "sk-key",
          },
        ],
      }),
      kv,
      onPersistError: (message) => errors.push(message),
    });
    await service.init();
    await service.dispose();
    expect(errors).toHaveLength(2);
  });
});
