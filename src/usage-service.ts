import { createHmac, randomBytes } from "node:crypto";
import {
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";

import type { GatewayAdapterRegistry } from "./adapters/registry.js";
import type { GatewayKeyTarget, GatewayUsageResult } from "./adapters/types.js";
import { KEY_ECHO_MESSAGE, readingShowsKey } from "./security/key-echo.js";
import type { UsageResource } from "./contract.js";

type PluginKvStorage = BbPluginApi["storage"]["kv"];

export interface UsageServiceOptions {
  registry: GatewayAdapterRegistry;
  getConfig: () => { sourceLabel: string; targets: readonly GatewayKeyTarget[] };
  kv?: PluginKvStorage;
  now?: () => number;
  cacheTtlMs?: number;
  refreshMinIntervalMs?: number;
  /**
   * Called when resource bindings could not be written to `bb.storage.kv`.
   * The message never contains credentials or storage error details.
   */
  onPersistError?: (message: string) => void;
}

interface CacheEntry {
  result: GatewayUsageResult;
  fetchedAtMs: number;
  fingerprint: string;
}

interface InFlightEntry {
  promise: Promise<GatewayUsageResult>;
  controller: AbortController;
  fingerprint: string;
}

interface TargetBindingRecord {
  fingerprint: string;
  publicId: string;
  lastObservedAt: number | null;
}

interface ResolvedActiveTarget {
  target: GatewayKeyTarget;
  logicalId: string;
  publicId: string;
  fingerprint: string;
}

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_REFRESH_MIN_INTERVAL_MS = 5_000;
const KV_BINDINGS_KEY = "resource-bindings.v1";
const MAX_ALLOCATED_ID_HISTORY = 256;

const persistedBindingEntrySchema = z.object({
  fingerprint: z.string().min(1),
  publicId: z.string().min(1),
  lastObservedAt: z.number().int().nonnegative().nullable(),
});

const persistedBindingsStateSchema = z.object({
  salt: z.string().min(16),
  bindings: z.record(z.string(), persistedBindingEntrySchema),
  allocatedIds: z.array(z.string().min(1)).max(MAX_ALLOCATED_ID_HISTORY).optional(),
});

function computeTargetFingerprint(
  salt: string,
  target: GatewayKeyTarget,
): string {
  // Intentionally omit `target.label` and `sourceLabel`: display-label edits
  // do not change the underlying gateway account or quota identity.
  return createHmac("sha256", salt)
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

function keyEchoResult(): GatewayUsageResult {
  return {
    accountKey: null,
    observedAt: null,
    usage: {
      status: "error",
      plan: null,
      accountEmail: null,
      planLabel: null,
      message: KEY_ECHO_MESSAGE,
    },
  };
}

export class UsageService {
  private readonly registry: GatewayAdapterRegistry;
  private readonly getConfig: UsageServiceOptions["getConfig"];
  private readonly kv?: PluginKvStorage;
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly refreshMinIntervalMs: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly targetBindings = new Map<string, TargetBindingRecord>();
  private readonly allocatedIds: string[] = [];
  private readonly allocatedIdSet = new Set<string>();
  private salt: string;
  private persistChain: Promise<void> = Promise.resolve();
  /** Bumped on every binding change that must reach `bb.storage.kv`. */
  private bindingsVersion = 0;
  /** Latest `bindingsVersion` known to be written to `bb.storage.kv`. */
  private persistedVersion = 0;
  private readonly onPersistError?: (message: string) => void;
  private kvReadFailed = false;
  private disposed = false;

  constructor(options: UsageServiceOptions) {
    this.registry = options.registry;
    this.getConfig = options.getConfig;
    this.kv = options.kv;
    this.now = options.now ?? (() => Date.now());
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.refreshMinIntervalMs =
      options.refreshMinIntervalMs ?? DEFAULT_REFRESH_MIN_INTERVAL_MS;
    this.onPersistError = options.onPersistError;
    this.salt = randomBytes(16).toString("hex");
    if (!this.kv) {
      this.syncTargetBindings(this.getConfig().targets);
    }
  }

  /**
   * Load persisted opaque resource bindings and HMAC salt from `bb.storage.kv`
   * so identical gateway bindings retain their `publicId` and `lastObservedAt`
   * across plugin reloads, while rotated credentials always receive a fresh,
   * never-reused opaque `publicId`.
   */
  async init(): Promise<void> {
    let loadedValidState = false;
    let kvReadSucceeded = false;

    if (this.kv) {
      let raw: unknown;
      let readOk = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          raw = await this.kv.get<unknown>(KV_BINDINGS_KEY);
          readOk = true;
          break;
        } catch {
          // Retry once on transient KV read error before entering read-only fallback.
        }
      }

      if (!readOk) {
        this.kvReadFailed = true;
      } else {
        kvReadSucceeded = true;
        if (raw !== undefined) {
          const parsed = persistedBindingsStateSchema.safeParse(raw);
          if (parsed.success) {
            loadedValidState = true;
            this.salt = parsed.data.salt;
            this.targetBindings.clear();
            this.allocatedIds.length = 0;
            this.allocatedIdSet.clear();

            for (const id of parsed.data.allocatedIds ?? []) {
              this.recordAllocatedId(id);
            }
            for (const [logicalId, entry] of Object.entries(parsed.data.bindings)) {
              this.targetBindings.set(logicalId, {
                fingerprint: entry.fingerprint,
                publicId: entry.publicId,
                lastObservedAt: entry.lastObservedAt,
              });
              this.recordAllocatedId(entry.publicId);
            }
          }
        }
      }
    }

    const { changed } = this.syncTargetBindings(this.getConfig().targets);
    if (
      this.kv &&
      kvReadSucceeded &&
      !this.kvReadFailed &&
      (!loadedValidState || changed)
    ) {
      await this.schedulePersist();
    }
  }

  private recordAllocatedId(publicId: string): void {
    if (this.allocatedIdSet.has(publicId)) {
      return;
    }
    this.allocatedIds.push(publicId);
    this.allocatedIdSet.add(publicId);
    while (this.allocatedIds.length > MAX_ALLOCATED_ID_HISTORY) {
      const oldest = this.allocatedIds.shift();
      if (oldest !== undefined) {
        this.allocatedIdSet.delete(oldest);
      }
    }
  }

  private allocatePublicId(logicalId: string, blocked: ReadonlySet<string>): string {
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const candidate = `${logicalId}~${randomBytes(6).toString("hex")}`;
      if (!blocked.has(candidate) && !this.allocatedIdSet.has(candidate)) {
        this.recordAllocatedId(candidate);
        return candidate;
      }
    }
    // Practically unreachable with 48-bit CSPRNG, fallback to 96 bits.
    const fallback = `${logicalId}~${randomBytes(12).toString("hex")}`;
    this.recordAllocatedId(fallback);
    return fallback;
  }

  /**
   * Queue a write of the current bindings. Writes always store the latest
   * state; a failed write leaves the version unpersisted so the next write,
   * or `dispose()`, retries it instead of silently losing it.
   */
  private schedulePersist(): Promise<void> {
    if (!this.kv || this.disposed || this.kvReadFailed) {
      return this.persistChain;
    }
    this.bindingsVersion += 1;
    this.persistChain = this.persistChain.then(async () => {
      await this.writeLatestBindings();
    });
    return this.persistChain;
  }

  private async writeLatestBindings(): Promise<boolean> {
    const kv = this.kv;
    if (!kv || this.kvReadFailed) {
      return false;
    }
    const version = this.bindingsVersion;
    if (this.persistedVersion >= version) {
      return true;
    }
    const bindingsObj: Record<string, TargetBindingRecord> = Object.create(null);
    for (const [logicalId, record] of this.targetBindings.entries()) {
      bindingsObj[logicalId] = {
        fingerprint: record.fingerprint,
        publicId: record.publicId,
        lastObservedAt: record.lastObservedAt,
      };
    }
    const snapshot = {
      salt: this.salt,
      bindings: bindingsObj,
      allocatedIds: [...this.allocatedIds],
    };
    try {
      await kv.set(KV_BINDINGS_KEY, snapshot);
      this.persistedVersion = Math.max(this.persistedVersion, version);
      return true;
    } catch {
      this.onPersistError?.(
        "Could not save usage resource bindings to plugin storage; resource IDs may change after the plugin reloads.",
      );
      return false;
    }
  }

  /**
   * Reconcile configured targets against the persisted opaque binding table.
   * Identical `(adapter, providerId, gatewayProviderHint, baseUrl, apiKey)` keeps
   * its `publicId` and `lastObservedAt`; any credential/destination change or
   * removal+re-addition allocates a fresh CSPRNG `<id>~<12-hex>` ID that can
   * never collide with user-configured IDs or previously issued IDs.
   */
  private syncTargetBindings(
    targets: readonly GatewayKeyTarget[],
  ): { resolved: ResolvedActiveTarget[]; changed: boolean } {
    let changed = false;
    const activeLogicalIds = new Set(targets.map((target) => target.id));

    for (const logicalId of [...this.targetBindings.keys()]) {
      if (!activeLogicalIds.has(logicalId)) {
        this.targetBindings.delete(logicalId);
        changed = true;
      }
    }

    const usedPublicIds = new Set<string>();
    const resolved: ResolvedActiveTarget[] = [];

    for (const target of targets) {
      const fingerprint = computeTargetFingerprint(this.salt, target);
      const existing = this.targetBindings.get(target.id);

      if (
        existing &&
        existing.fingerprint === fingerprint &&
        !usedPublicIds.has(existing.publicId)
      ) {
        usedPublicIds.add(existing.publicId);
        resolved.push({
          target,
          logicalId: target.id,
          publicId: existing.publicId,
          fingerprint,
        });
        continue;
      }

      const publicId = this.allocatePublicId(target.id, usedPublicIds);
      this.targetBindings.set(target.id, {
        fingerprint,
        publicId,
        lastObservedAt: null,
      });
      usedPublicIds.add(publicId);
      changed = true;
      resolved.push({
        target,
        logicalId: target.id,
        publicId,
        fingerprint,
      });
    }

    return { resolved, changed };
  }

  listResources(): { label?: string; resources: UsageResource[] } {
    const { sourceLabel, targets } = this.getConfig();
    const { resolved, changed } = this.syncTargetBindings(targets);
    if (changed) {
      void this.schedulePersist();
    }
    if (resolved.length === 0) {
      return { resources: [] };
    }
    return {
      label: sourceLabel,
      resources: resolved.map(({ target, publicId }) => ({
        accountKey: null,
        id: publicId,
        providerId: target.providerId,
        label: target.label,
        scope: { kind: "shared" as const },
      })),
    };
  }

  /**
   * A reading, checked against the keys configured now: one cached or fetched
   * before a key was added or rotated must not show it either.
   */
  async getResource(
    input: {
      resourceId: string;
      refresh: boolean;
    },
    callerSignal?: AbortSignal,
  ): Promise<GatewayUsageResult> {
    const result = await this.getResourceUnchecked(input, callerSignal);
    if (!readingShowsKey(result, this.currentKeys())) {
      return result;
    }
    this.cache.delete(input.resourceId);
    // Keep the time of the last successful reading, as the next error would.
    return { ...keyEchoResult(), observedAt: result.observedAt };
  }

  private currentKeys(): string[] {
    return this.getConfig().targets.map((target) => target.apiKey);
  }

  private async getResourceUnchecked(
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
    const { resolved, changed } = this.syncTargetBindings(targets);
    if (changed) {
      void this.schedulePersist();
    }
    const match = resolved.find((entry) => entry.publicId === input.resourceId);
    if (!match) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: `Unknown gateway usage resource "${input.resourceId}".`,
      });
    }

    const { target, logicalId, publicId, fingerprint } = match;
    const nowMs = this.now();
    const cached = this.cache.get(publicId);

    if (cached && cached.fingerprint === fingerprint) {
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

    const existing = this.inFlight.get(publicId);
    if (existing && existing.fingerprint === fingerprint) {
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
        const collected = await adapter.collect(target, {
          knownKeys: this.getConfig().targets.map((t) => t.apiKey),
          refresh: input.refresh,
          signal: controller.signal,
          nowMs: this.now(),
          now: this.now,
        });

        // Checked again against the keys configured now (one may have been
        // added or rotated during the request), before anything is cached or
        // counted as a successful observation, whoever is still waiting.
        const result = readingShowsKey(collected, this.currentKeys())
          ? keyEchoResult()
          : collected;

        const completedAtMs = this.now();
        const currentBinding = this.targetBindings.get(logicalId);
        const bindingStillActive =
          !this.disposed &&
          currentBinding !== undefined &&
          currentBinding.publicId === publicId &&
          currentBinding.fingerprint === fingerprint;

        const priorObservedAt = bindingStillActive
          ? currentBinding.lastObservedAt
          : null;

        let normalizedResult: GatewayUsageResult;

        if (result.usage.status === "ok") {
          const observedAt = result.observedAt ?? completedAtMs;
          normalizedResult = sanitizeElapsedResets(
            { ...result, observedAt },
            completedAtMs,
          );
          if (bindingStillActive && currentBinding.lastObservedAt !== observedAt) {
            currentBinding.lastObservedAt = observedAt;
            void this.schedulePersist();
          }
        } else {
          // Non-"ok" states ("unauthenticated", "expired", "not_installed", "error")
          // never stamp failure timestamps into observedAt; preserve the last successful observation.
          normalizedResult = {
            ...result,
            observedAt: priorObservedAt,
          };
        }

        if (bindingStillActive) {
          this.cache.set(publicId, {
            result: normalizedResult,
            fetchedAtMs: completedAtMs,
            fingerprint,
          });
        }

        return normalizedResult;
      } finally {
        const current = this.inFlight.get(publicId);
        if (current?.controller === controller) {
          this.inFlight.delete(publicId);
        }
      }
    })();

    // Prevent unhandled rejections if all callers disconnect or config invalidates while in flight.
    fetchPromise.catch(() => {});

    this.inFlight.set(publicId, {
      promise: fetchPromise,
      controller,
      fingerprint,
    });

    const result = await raceWithSignal(fetchPromise, callerSignal);
    return sanitizeElapsedResets(result, this.now());
  }

  /**
   * Reconcile cache and in-flight fetches after settings change.
   * Only evicts/aborts targets whose binding fingerprint changed or that were
   * removed; unchanged targets keep their `publicId`, cache, in-flight work,
   * and `lastObservedAt` (for example across `sourceLabel`-only updates).
   */
  reconcileConfiguration(): void {
    const { targets } = this.getConfig();
    const { resolved, changed } = this.syncTargetBindings(targets);

    const activeFingerprints = new Map<string, string>();
    for (const entry of resolved) {
      activeFingerprints.set(entry.publicId, entry.fingerprint);
    }

    for (const [publicId, cached] of [...this.cache.entries()]) {
      if (activeFingerprints.get(publicId) !== cached.fingerprint) {
        this.cache.delete(publicId);
      }
    }

    for (const [publicId, entry] of [...this.inFlight.entries()]) {
      if (activeFingerprints.get(publicId) !== entry.fingerprint) {
        entry.controller.abort(new Error("Gateway configuration changed"));
        this.inFlight.delete(publicId);
      }
    }

    if (changed) {
      void this.schedulePersist();
    }
  }

  invalidateConfiguration(): void {
    this.reconcileConfiguration();
  }

  clearCache(): void {
    this.cache.clear();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const entry of this.inFlight.values()) {
      entry.controller.abort(new Error("Plugin disposed"));
    }
    this.inFlight.clear();
    this.cache.clear();
    await this.persistChain;
    // Retry once if the latest bindings never reached storage, so a single
    // failed write before shutdown does not change resource IDs on reload.
    if (this.persistedVersion < this.bindingsVersion) {
      await this.writeLatestBindings();
    }
  }
}
