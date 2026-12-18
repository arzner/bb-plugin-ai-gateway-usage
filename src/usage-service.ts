import { createHash } from "node:crypto";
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
  generation: number;
  fingerprint: string;
}

interface InFlightEntry {
  promise: Promise<GatewayUsageResult>;
  controller: AbortController;
  generation: number;
  fingerprint: string;
}

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_REFRESH_MIN_INTERVAL_MS = 5_000;

function computeTargetFingerprint(target: GatewayKeyTarget): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        target.adapter,
        target.providerId,
        target.gatewayProviderHint ?? "",
        target.baseUrl,
        target.apiKey,
      ]),
    )
    .digest("hex");
}

function getEarliestResetAtMs(result: GatewayUsageResult): number | null {
  if (result.usage.status !== "ok") {
    return null;
  }
  let earliest: number | null = null;
  for (const window of result.usage.windows) {
    if (!window.resetsAt) {
      continue;
    }
    const parsed = Date.parse(window.resetsAt);
    if (!Number.isFinite(parsed)) {
      continue;
    }
    if (earliest === null || parsed < earliest) {
      earliest = parsed;
    }
  }
  return earliest;
}

function sanitizeElapsedResets(
  result: GatewayUsageResult,
  nowMs: number,
): GatewayUsageResult {
  if (result.usage.status !== "ok") {
    return result;
  }

  let changed = false;
  const windows = result.usage.windows.map((window) => {
    if (!window.resetsAt) {
      return window;
    }
    const parsed = Date.parse(window.resetsAt);
    if (!Number.isFinite(parsed) || parsed <= nowMs) {
      changed = true;
      return { ...window, resetsAt: null };
    }
    return window;
  });

  if (!changed) {
    return result;
  }

  return {
    ...result,
    usage: {
      ...result.usage,
      windows,
    },
  };
}

function abortErrorFromSignal(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function raceWithSignal<T>(
  promise: Promise<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  if (!callerSignal) {
    return promise;
  }
  if (callerSignal.aborted) {
    return Promise.reject(abortErrorFromSignal(callerSignal));
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortErrorFromSignal(callerSignal));
    };

    callerSignal.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        callerSignal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        callerSignal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export class UsageService {
  private readonly registry: GatewayAdapterRegistry;
  private readonly getConfig: UsageServiceOptions["getConfig"];
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly refreshMinIntervalMs: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private configGeneration = 0;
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

  async getResource(
    input: {
      resourceId: string;
      refresh: boolean;
    },
    callerSignal?: AbortSignal,
  ): Promise<GatewayUsageResult> {
    if (this.disposed) {
      throw new Error("Plugin instance has been disposed.");
    }
    if (callerSignal?.aborted) {
      throw abortErrorFromSignal(callerSignal);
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
    const requestGeneration = this.configGeneration;
    const fingerprint = computeTargetFingerprint(target);
    const cached = this.cache.get(target.id);

    if (
      cached &&
      cached.generation === requestGeneration &&
      cached.fingerprint === fingerprint
    ) {
      const ageMs = nowMs - cached.fetchedAtMs;
      if (!input.refresh) {
        const earliestResetMs = getEarliestResetAtMs(cached.result);
        const resetElapsed = earliestResetMs !== null && nowMs >= earliestResetMs;
        if (
          cached.result.usage.status === "ok" &&
          ageMs < this.cacheTtlMs &&
          !resetElapsed
        ) {
          return sanitizeElapsedResets(cached.result, nowMs);
        }
      } else if (ageMs < this.refreshMinIntervalMs) {
        return sanitizeElapsedResets(cached.result, nowMs);
      }
    }

    const existing = this.inFlight.get(target.id);
    if (
      existing &&
      existing.generation === requestGeneration &&
      existing.fingerprint === fingerprint
    ) {
      const result = await raceWithSignal(existing.promise, callerSignal);
      return sanitizeElapsedResets(result, this.now());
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
          now: this.now,
        });

        const completedAtMs = this.now();
        const prior = this.cache.get(target.id);
        const priorMatches =
          prior &&
          prior.generation === requestGeneration &&
          prior.fingerprint === fingerprint;
        const priorObservedAt = priorMatches ? prior.lastObservedAt : null;

        let normalizedResult: GatewayUsageResult;
        let nextLastObservedAt: number | null = priorObservedAt;

        if (result.usage.status === "ok") {
          const observedAt = result.observedAt ?? completedAtMs;
          normalizedResult = sanitizeElapsedResets(
            { ...result, observedAt },
            completedAtMs,
          );
          nextLastObservedAt = observedAt;
        } else {
          // Non-"ok" states ("unauthenticated", "expired", "not_installed", "error")
          // never stamp failure timestamps into observedAt; preserve the last successful observation.
          normalizedResult = {
            ...result,
            observedAt: priorObservedAt,
          };
          nextLastObservedAt = priorObservedAt;
        }

        if (!this.disposed && requestGeneration === this.configGeneration) {
          this.cache.set(target.id, {
            result: normalizedResult,
            fetchedAtMs: completedAtMs,
            lastObservedAt: nextLastObservedAt,
            generation: requestGeneration,
            fingerprint,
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

    // Prevent unhandled rejections if all callers disconnect or config invalidates while in flight.
    fetchPromise.catch(() => {});

    this.inFlight.set(target.id, {
      promise: fetchPromise,
      controller,
      generation: requestGeneration,
      fingerprint,
    });

    const result = await raceWithSignal(fetchPromise, callerSignal);
    return sanitizeElapsedResets(result, this.now());
  }

  invalidateConfiguration(): void {
    this.configGeneration += 1;
    this.cache.clear();
    for (const entry of this.inFlight.values()) {
      entry.controller.abort(new Error("Gateway configuration changed"));
    }
    this.inFlight.clear();
  }

  clearCache(): void {
    this.invalidateConfiguration();
  }

  dispose(): void {
    this.disposed = true;
    this.configGeneration += 1;
    for (const entry of this.inFlight.values()) {
      entry.controller.abort(new Error("Plugin disposed"));
    }
    this.inFlight.clear();
    this.cache.clear();
  }
}
