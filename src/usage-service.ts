import { experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";

import type { GatewayAdapterRegistry } from "./adapters/registry.js";
import type { GatewayKeyTarget, GatewayUsageResult } from "./adapters/types.js";
import type { UsageResource } from "./contract.js";

export interface UsageServiceOptions {
  registry: GatewayAdapterRegistry;
  getConfig: () => { sourceLabel: string; targets: readonly GatewayKeyTarget[] };
  now?: () => number;
  cacheTtlMs?: number;
  refreshMinIntervalMs?: number;
}

interface CacheEntry {
  result: GatewayUsageResult;
  fetchedAtMs: number;
  lastObservedAt: number | null;
}

interface InFlightEntry {
  promise: Promise<GatewayUsageResult>;
  controller: AbortController;
}

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_REFRESH_MIN_INTERVAL_MS = 5_000;

export class UsageService {
  private readonly registry: GatewayAdapterRegistry;
  private readonly getConfig: UsageServiceOptions["getConfig"];
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly refreshMinIntervalMs: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private disposed = false;

  constructor(options: UsageServiceOptions) {
    this.registry = options.registry;
    this.getConfig = options.getConfig;
    this.now = options.now ?? (() => Date.now());
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.refreshMinIntervalMs =
      options.refreshMinIntervalMs ?? DEFAULT_REFRESH_MIN_INTERVAL_MS;
  }

  listResources(): { label?: string; resources: UsageResource[] } {
    const { sourceLabel, targets } = this.getConfig();
    if (targets.length === 0) {
      return { resources: [] };
    }
    return {
      label: sourceLabel,
      resources: targets.map((target) => ({
        accountKey: null,
        id: target.id,
        providerId: target.providerId,
        label: target.label,
        scope: { kind: "shared" as const },
      })),
    };
  }

  async getResource(input: {
    resourceId: string;
    refresh: boolean;
  }): Promise<GatewayUsageResult> {
    if (this.disposed) {
      throw new Error("Plugin instance has been disposed.");
    }

    const { targets } = this.getConfig();
    const target = targets.find((candidate) => candidate.id === input.resourceId);
    if (!target) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: `Unknown gateway usage resource "${input.resourceId}".`,
      });
    }

    const nowMs = this.now();
    const cached = this.cache.get(target.id);

    if (cached) {
      const ageMs = nowMs - cached.fetchedAtMs;
      if (!input.refresh) {
        if (cached.result.usage.status === "ok" && ageMs < this.cacheTtlMs) {
          return cached.result;
        }
      } else if (ageMs < this.refreshMinIntervalMs) {
        return cached.result;
      }
    }

    const existing = this.inFlight.get(target.id);
    if (existing) {
      return existing.promise;
    }

    const adapter = this.registry.get(target.adapter);
    if (!adapter) {
      throw new experimental_PluginRpcRefusal({
        code: "invalid",
        message: `Unsupported gateway adapter "${target.adapter}".`,
      });
    }

    const controller = new AbortController();
    const fetchPromise = (async (): Promise<GatewayUsageResult> => {
      try {
        const result = await adapter.collect(target, {
          refresh: input.refresh,
          signal: controller.signal,
          nowMs: this.now(),
        });

        const completedAtMs = this.now();
        const prior = this.cache.get(target.id);
        const priorObservedAt = prior?.lastObservedAt ?? null;

        let normalizedResult = result;
        let nextLastObservedAt = priorObservedAt;

        if (result.usage.status === "ok") {
          const observedAt = result.observedAt ?? completedAtMs;
          normalizedResult = { ...result, observedAt };
          nextLastObservedAt = observedAt;
        } else if (result.usage.status === "error") {
          normalizedResult = {
            ...result,
            observedAt: result.observedAt ?? priorObservedAt,
          };
        } else if (result.observedAt !== null) {
          nextLastObservedAt = result.observedAt;
        }

        if (!this.disposed) {
          this.cache.set(target.id, {
            result: normalizedResult,
            fetchedAtMs: completedAtMs,
            lastObservedAt: nextLastObservedAt,
          });
        }

        return normalizedResult;
      } finally {
        const current = this.inFlight.get(target.id);
        if (current?.controller === controller) {
          this.inFlight.delete(target.id);
        }
      }
    })();

    this.inFlight.set(target.id, { promise: fetchPromise, controller });
    return fetchPromise;
  }

  clearCache(): void {
    this.cache.clear();
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.inFlight.values()) {
      entry.controller.abort(new Error("Plugin disposed"));
    }
    this.inFlight.clear();
    this.cache.clear();
  }
}
