import type { UsageWindow, UsageWindowKind } from "../contract.js";
import {
  omniRouteQuotaResponseSchema,
  omniRouteStatusResponseSchema,
  type OmniRouteAccountQuota,
  type OmniRouteLimitEntry,
  type OmniRouteQuotaEntry,
  type OmniRouteQuotaResponse,
  type OmniRouteStatusResponse,
} from "./omniroute-schemas.js";
import type {
  GatewayCollectOptions,
  GatewayKeyTarget,
  GatewayUsageAdapter,
  GatewayUsageResult,
} from "./types.js";

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface OmniRouteAdapterOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

type CanonicalProvider = "agy" | "claude" | "codex" | "other";

function canonicalizeProvider(raw: string | undefined): CanonicalProvider {
  if (!raw) {
    return "other";
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "agy" ||
    normalized === "antigravity" ||
    normalized === "acp-antigravity" ||
    normalized === "google-antigravity"
  ) {
    return "agy";
  }
  if (
    normalized === "claude" ||
    normalized === "anthropic" ||
    normalized === "claude-code"
  ) {
    return "claude";
  }
  if (
    normalized === "codex" ||
    normalized === "openai" ||
    normalized === "openai-codex"
  ) {
    return "codex";
  }
  return "other";
}

function roundPercent(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.round(value * 100) / 100;
}

export function normalizeResetsAt(
  raw: string | null | undefined,
  nowMs: number,
): string | null {
  if (!raw || typeof raw !== "string") {
    return null;
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || parsed <= nowMs) {
    return null;
  }
  return new Date(parsed).toISOString();
}

function titleCaseToken(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length === 0) {
    return "";
  }
  if (/^\d+x$/iu.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (/^(gpt|ai|pro|max|ultra|api)$/iu.test(trimmed)) {
    if (trimmed.toLowerCase() === "gpt" || trimmed.toLowerCase() === "ai") {
      return trimmed.toUpperCase();
    }
  }
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
}

export function formatPlanName(rawPlan: string | null | undefined): string | null {
  if (!rawPlan || typeof rawPlan !== "string") {
    return null;
  }
  const trimmed = rawPlan.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let cleaned = trimmed.replace(/^default[_-]+/iu, "");
  cleaned = cleaned.replace(
    /^(?:claude|anthropic|codex|openai|agy|antigravity)[_-]+/iu,
    "",
  );
  const parts = cleaned
    .split(/[_\-\s]+/u)
    .map((part) => titleCaseToken(part))
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return titleCaseToken(trimmed);
  }
  return parts.join(" ");
}

function extractWeeklySpendUsd(status: OmniRouteStatusResponse): number | null {
  const weekly = status.usage?.weekly;
  if (!weekly) {
    return null;
  }
  const candidate = weekly.listPriceUsd ?? weekly.costUsd;
  if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) {
    return candidate;
  }
  return null;
}

export function formatPlanLabel(
  rawPlan: string | null | undefined,
  weeklySpendUsd: number | null,
): string | null {
  const plan = formatPlanName(rawPlan);
  const spend =
    weeklySpendUsd !== null ? `7d $${weeklySpendUsd.toFixed(2)}` : null;
  if (plan && spend) {
    return `${plan} · ${spend}`;
  }
  return plan ?? spend;
}

function selectPrimaryAccount(
  status: OmniRouteStatusResponse,
  expectedProvider: CanonicalProvider,
): OmniRouteAccountQuota | null {
  const accounts = status.accountQuotas;
  if (!accounts || accounts.length === 0) {
    return null;
  }
  if (expectedProvider !== "other") {
    const matching = accounts.filter(
      (account) => canonicalizeProvider(account.provider) === expectedProvider,
    );
    if (matching.length > 0) {
      const availableWithQuotas = matching.find(
        (account) =>
          account.available !== false &&
          account.quotas !== null &&
          account.quotas !== undefined &&
          Object.keys(account.quotas).length > 0,
      );
      return availableWithQuotas ?? matching[0]!;
    }
    return null;
  }
  return accounts[0] ?? null;
}

function makeStandardWindow(
  id: string,
  kind: UsageWindowKind,
  model: string | null,
  usedPercent: number,
  resetsAt: string | null,
): UsageWindow {
  let label: string;
  switch (kind) {
    case "five-hour":
      label = model ? `Five-hour limit · ${model}` : "Five-hour limit";
      break;
    case "daily":
      label = model ? `Daily limit · ${model}` : "Daily limit";
      break;
    case "weekly":
      label = model ? `Weekly · ${model}` : "Weekly limit";
      break;
    case "custom":
      label = model ?? id;
      break;
  }
  return {
    id,
    kind,
    label,
    usedPercent: roundPercent(usedPercent),
    resetsAt,
    model,
    cost: null,
  };
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

function parseModelWindowLabel(rawLabel: string): {
  kind: UsageWindowKind;
  model: string | null;
} {
  const lower = rawLabel.trim().toLowerCase();
  let kind: UsageWindowKind = "custom";
  if (
    lower.includes("weekly") ||
    lower.includes("7d") ||
    lower.includes("week")
  ) {
    kind = "weekly";
  } else if (
    lower.includes("session") ||
    lower.includes("5h") ||
    lower.includes("five-hour") ||
    lower.includes("five_hour")
  ) {
    kind = "five-hour";
  } else if (lower.includes("daily") || lower.includes("1d")) {
    kind = "daily";
  }

  let remainder = rawLabel
    .replace(/\(\s*(?:5h|7d|1d|30d)\s*\)/giu, " ")
    .replace(/\b(?:weekly|session|five[-_\s]?hour|daily|limit|quota|5h|7d|1d)\b/giu, " ")
    .replace(/[·:/_-]+/gu, " ")
    .trim();

  if (remainder.length === 0) {
    return { kind, model: null };
  }

  remainder = remainder
    .split(/\s+/u)
    .map((part) => titleCaseToken(part))
    .join(" ");

  return { kind, model: remainder };
}

function mapAntigravityQuotas(
  quotas: Record<string, OmniRouteQuotaEntry>,
  nowMs: number,
): UsageWindow[] {
  const windows: UsageWindow[] = [];

  const geminiSession = quotas["gemini_session"];
  if (geminiSession) {
    windows.push(
      makeStandardWindow(
        "gemini_session",
        "five-hour",
        "Gemini",
        geminiSession.usedPercentage,
        normalizeResetsAt(geminiSession.resetAt, nowMs),
      ),
    );
  }

  const geminiWeekly = quotas["gemini_weekly"];
  if (geminiWeekly) {
    windows.push(
      makeStandardWindow(
        "gemini_weekly",
        "weekly",
        "Gemini",
        geminiWeekly.usedPercentage,
        normalizeResetsAt(geminiWeekly.resetAt, nowMs),
      ),
    );
  }

  const claudeGptSession = quotas["claude_gpt_session"];
  if (claudeGptSession) {
    windows.push(
      makeStandardWindow(
        "claude_gpt_session",
        "five-hour",
        "Claude/GPT",
        claudeGptSession.usedPercentage,
        normalizeResetsAt(claudeGptSession.resetAt, nowMs),
      ),
    );
  } else {
    let maxUsed: number | null = null;
    let earliestFutureResetMs: number | null = null;
    for (const [key, entry] of Object.entries(quotas)) {
      const lower = key.toLowerCase();
      if (!lower.startsWith("claude-")) {
        continue;
      }
      if (lower.includes("weekly") || lower.includes("7d")) {
        continue;
      }
      if (maxUsed === null || entry.usedPercentage > maxUsed) {
        maxUsed = entry.usedPercentage;
      }
      const normalizedReset = normalizeResetsAt(entry.resetAt, nowMs);
      if (normalizedReset !== null) {
        const parsedMs = Date.parse(normalizedReset);
        if (
          earliestFutureResetMs === null ||
          parsedMs < earliestFutureResetMs
        ) {
          earliestFutureResetMs = parsedMs;
        }
      }
    }
    if (maxUsed !== null) {
      windows.push(
        makeStandardWindow(
          "claude_gpt_session",
          "five-hour",
          "Claude/GPT",
          maxUsed,
          earliestFutureResetMs !== null
            ? new Date(earliestFutureResetMs).toISOString()
            : null,
        ),
      );
    }
  }

  const claudeGptWeekly = quotas["claude_gpt_weekly"];
  if (claudeGptWeekly) {
    windows.push(
      makeStandardWindow(
        "claude_gpt_weekly",
        "weekly",
        "Claude/GPT",
        claudeGptWeekly.usedPercentage,
        normalizeResetsAt(claudeGptWeekly.resetAt, nowMs),
      ),
    );
  }

  return windows;
}

function mapClaudeQuotas(
  quotas: Record<string, OmniRouteQuotaEntry>,
  nowMs: number,
): UsageWindow[] {
  const windows: UsageWindow[] = [];
  const handled = new Set<string>();

  const sessionKey = ["session (5h)", "session", "5h"].find(
    (key) => quotas[key] !== undefined,
  );
  if (sessionKey) {
    const entry = quotas[sessionKey]!;
    handled.add(sessionKey);
    windows.push(
      makeStandardWindow(
        "session_5h",
        "five-hour",
        null,
        entry.usedPercentage,
        normalizeResetsAt(entry.resetAt, nowMs),
      ),
    );
  }

  const weeklyKey = ["weekly (7d)", "weekly", "7d"].find(
    (key) => quotas[key] !== undefined,
  );
  if (weeklyKey) {
    const entry = quotas[weeklyKey]!;
    handled.add(weeklyKey);
    windows.push(
      makeStandardWindow(
        "weekly_7d",
        "weekly",
        null,
        entry.usedPercentage,
        normalizeResetsAt(entry.resetAt, nowMs),
      ),
    );
  }

  for (const [key, entry] of Object.entries(quotas)) {
    if (handled.has(key)) {
      continue;
    }
    const { kind, model } = parseModelWindowLabel(key);
    windows.push(
      makeStandardWindow(
        `claude:${slugify(key)}`,
        kind,
        model,
        entry.usedPercentage,
        normalizeResetsAt(entry.resetAt, nowMs),
      ),
    );
  }

  return windows;
}

function mapCodexQuotas(
  quotas: Record<string, OmniRouteQuotaEntry>,
  nowMs: number,
): UsageWindow[] {
  const windows: UsageWindow[] = [];
  const handled = new Set<string>();

  const sessionKey = ["session", "session (5h)", "5h"].find(
    (key) => quotas[key] !== undefined,
  );
  if (sessionKey) {
    const entry = quotas[sessionKey]!;
    handled.add(sessionKey);
    windows.push(
      makeStandardWindow(
        "session_5h",
        "five-hour",
        null,
        entry.usedPercentage,
        normalizeResetsAt(entry.resetAt, nowMs),
      ),
    );
  }

  const weeklyKey = ["weekly", "weekly (7d)", "7d"].find(
    (key) => quotas[key] !== undefined,
  );
  if (weeklyKey) {
    const entry = quotas[weeklyKey]!;
    handled.add(weeklyKey);
    windows.push(
      makeStandardWindow(
        "weekly_7d",
        "weekly",
        null,
        entry.usedPercentage,
        normalizeResetsAt(entry.resetAt, nowMs),
      ),
    );
  }

  for (const [key, entry] of Object.entries(quotas)) {
    if (handled.has(key)) {
      continue;
    }
    const lower = key.trim().toLowerCase();
    const resetsAt = normalizeResetsAt(entry.resetAt, nowMs);

    if (lower === "code_review" || lower === "code_review_weekly") {
      windows.push(
        makeStandardWindow(
          `codex:${slugify(key)}`,
          "weekly",
          "Code Review",
          entry.usedPercentage,
          resetsAt,
        ),
      );
      continue;
    }
    if (lower === "code_review_session" || lower === "code_review_5h") {
      windows.push(
        makeStandardWindow(
          `codex:${slugify(key)}`,
          "five-hour",
          "Code Review",
          entry.usedPercentage,
          resetsAt,
        ),
      );
      continue;
    }
    if (
      lower === "spark_session" ||
      lower === "spark_5h" ||
      lower === "spark"
    ) {
      windows.push(
        makeStandardWindow(
          `codex:${slugify(key)}`,
          "five-hour",
          "Spark",
          entry.usedPercentage,
          resetsAt,
        ),
      );
      continue;
    }
    if (lower === "spark_weekly" || lower === "spark_7d") {
      windows.push(
        makeStandardWindow(
          `codex:${slugify(key)}`,
          "weekly",
          "Spark",
          entry.usedPercentage,
          resetsAt,
        ),
      );
      continue;
    }

    const { kind, model } = parseModelWindowLabel(key);
    windows.push(
      makeStandardWindow(
        `codex:${slugify(key)}`,
        kind,
        model ?? titleCaseToken(key),
        entry.usedPercentage,
        resetsAt,
      ),
    );
  }

  return windows;
}

function mapAccountQuotaWindows(
  provider: CanonicalProvider,
  quotas: Record<string, OmniRouteQuotaEntry>,
  nowMs: number,
): UsageWindow[] {
  if (provider === "agy") {
    return mapAntigravityQuotas(quotas, nowMs);
  }
  if (provider === "claude") {
    return mapClaudeQuotas(quotas, nowMs);
  }
  if (provider === "codex") {
    return mapCodexQuotas(quotas, nowMs);
  }
  return Object.entries(quotas).map(([key, entry]) => {
    const { kind, model } = parseModelWindowLabel(key);
    return makeStandardWindow(
      `quota:${slugify(key)}`,
      kind,
      model,
      entry.usedPercentage,
      normalizeResetsAt(entry.resetAt, nowMs),
    );
  });
}

function windowDedupKey(window: UsageWindow): string {
  return `${window.kind}:${(window.model ?? "").trim().toLowerCase()}`;
}

function resolveShareLabel(
  dim: {
    id?: string;
    key?: string;
    name?: string;
    label?: string;
    window?: string;
  },
): { id: string; label: string } {
  const probe = `${dim.window ?? ""} ${dim.name ?? ""} ${dim.key ?? ""} ${dim.id ?? ""} ${dim.label ?? ""}`
    .trim()
    .toLowerCase();
  if (
    probe.includes("5h") ||
    probe.includes("five-hour") ||
    probe.includes("five_hour") ||
    probe.includes("session")
  ) {
    return { id: "share:5h", label: "Share 5h" };
  }
  if (
    probe.includes("7d") ||
    probe.includes("weekly") ||
    probe.includes("week")
  ) {
    return { id: "share:7d", label: "Share 7d" };
  }
  if (probe.includes("1d") || probe.includes("daily") || probe.includes("day")) {
    return { id: "share:1d", label: "Share 1d" };
  }
  const suffix =
    dim.window ?? dim.name ?? dim.label ?? dim.key ?? dim.id ?? "pool";
  return {
    id: `share:${slugify(suffix)}`,
    label: `Share ${suffix.trim()}`,
  };
}

function extractQuotaEnrichmentWindows(
  quotaResponse: OmniRouteQuotaResponse,
  existingWindows: UsageWindow[],
  nowMs: number,
): UsageWindow[] {
  const added: UsageWindow[] = [];
  const existingKeys = new Set(existingWindows.map(windowDedupKey));
  const existingIds = new Set(existingWindows.map((window) => window.id));

  for (const pool of quotaResponse.pools) {
    const isSharedPool =
      (pool.weight !== undefined && pool.weight < 100) ||
      (pool.cap !== undefined && pool.cap !== null);

    for (const account of pool.accounts ?? []) {
      for (const mw of account.modelWindows?.windows ?? []) {
        const parsed = parseModelWindowLabel(mw.label);
        const kind: UsageWindowKind =
          parsed.kind === "custom" && mw.kind
            ? parseModelWindowLabel(mw.kind).kind
            : parsed.kind;
        const candidate = makeStandardWindow(
          `model:${slugify(mw.id ?? mw.label)}`,
          kind,
          parsed.model ?? mw.label.trim(),
          mw.usedPercent,
          normalizeResetsAt(mw.resetAt, nowMs),
        );
        const dedupKey = windowDedupKey(candidate);
        if (existingKeys.has(dedupKey) || existingIds.has(candidate.id)) {
          continue;
        }
        existingKeys.add(dedupKey);
        existingIds.add(candidate.id);
        added.push(candidate);
      }

      if (!isSharedPool) {
        continue;
      }

      for (const dim of account.dimensions ?? []) {
        if (dim.unit !== "percent") {
          continue;
        }
        const share = dim.yourShare;
        if (!share || share.status === "unavailable") {
          continue;
        }
        if (
          typeof share.consumed !== "number" ||
          !Number.isFinite(share.consumed) ||
          typeof share.fairShare !== "number" ||
          !Number.isFinite(share.fairShare) ||
          share.fairShare <= 0
        ) {
          continue;
        }
        const ceiling =
          pool.cap?.unit === "percent"
            ? Math.min(share.fairShare, pool.cap.value)
            : share.fairShare;
        if (!(ceiling > 0)) {
          continue;
        }
        const { id, label } = resolveShareLabel(dim);
        if (existingIds.has(id)) {
          continue;
        }
        existingIds.add(id);
        added.push({
          id,
          kind: "custom",
          label,
          usedPercent: roundPercent((share.consumed / ceiling) * 100),
          resetsAt: normalizeResetsAt(dim.account?.resetAt, nowMs),
          model: null,
          cost: null,
        });
      }
    }
  }

  return added;
}

const LIMIT_WINDOW_LABELS: Readonly<Record<string, string>> = {
  daily: "Key 1d",
  weekly: "Key 7d",
  monthly: "Key 30d",
};

function metricSuffix(metric: string, hasMultipleInWindow: boolean): string {
  const lower = metric.trim().toLowerCase();
  if (lower === "usd") {
    return hasMultipleInWindow ? " $" : "";
  }
  if (lower === "tokens") {
    return " tok";
  }
  if (lower === "requests") {
    return " req";
  }
  return ` ${lower}`;
}

function mapKeyLimits(
  limits: readonly OmniRouteLimitEntry[] | undefined,
  nowMs: number,
): UsageWindow[] {
  if (!limits || limits.length === 0) {
    return [];
  }

  const eligible = limits.filter((entry) => {
    const windowKey = entry.window.trim().toLowerCase();
    return windowKey !== "minute" && windowKey in LIMIT_WINDOW_LABELS;
  });

  const windowCounts = new Map<string, number>();
  for (const entry of eligible) {
    const windowKey = entry.window.trim().toLowerCase();
    windowCounts.set(windowKey, (windowCounts.get(windowKey) ?? 0) + 1);
  }

  const seenIds = new Set<string>();
  const windows: UsageWindow[] = [];

  for (const entry of eligible) {
    const windowKey = entry.window.trim().toLowerCase();
    const metricKey = entry.metric.trim().toLowerCase();
    const baseLabel = LIMIT_WINDOW_LABELS[windowKey]!;
    const hasMultiple = (windowCounts.get(windowKey) ?? 0) > 1;
    const label = `${baseLabel}${metricSuffix(metricKey, hasMultiple)}`;

    let id = `limit:${windowKey}:${metricKey}`;
    if (seenIds.has(id)) {
      id = `${id}:${entry.source ?? windows.length}`;
    }
    seenIds.add(id);

    const usedPercent = roundPercent((entry.used / entry.limit) * 100);
    let cost: UsageWindow["cost"] = null;
    if (metricKey === "usd") {
      const limitUsdCents = Math.round(entry.limit * 100);
      const usedUsdCents = Math.round(entry.used * 100);
      if (limitUsdCents > 0) {
        cost = {
          usedUsdCents: Math.max(0, usedUsdCents),
          limitUsdCents,
        };
      }
    }

    windows.push({
      id,
      kind: "custom",
      label,
      usedPercent,
      resetsAt: normalizeResetsAt(entry.resetAt, nowMs),
      model: null,
      cost,
    });
  }

  return windows;
}

class FetchTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = "FetchTimeoutError";
  }
}

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  apiKey: string,
  callerSignal: AbortSignal,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    controller.abort(callerSignal.reason);
  };
  if (callerSignal.aborted) {
    controller.abort(callerSignal.reason);
  } else {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new FetchTimeoutError(timeoutMs));
  }, timeoutMs);

  try {
    return await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
  } catch (error) {
    if (timedOut) {
      throw new FetchTimeoutError(timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal.removeEventListener("abort", onCallerAbort);
  }
}

function errorResult(
  message: string,
  planLabel: string | null = null,
): GatewayUsageResult {
  return {
    accountKey: null,
    observedAt: null,
    usage: {
      status: "error",
      plan: null,
      accountEmail: null,
      planLabel,
      message,
    },
  };
}

export class OmniRouteUsageAdapter implements GatewayUsageAdapter {
  readonly kind = "omniroute" as const;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: OmniRouteAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async collect(
    target: GatewayKeyTarget,
    options: GatewayCollectOptions,
  ): Promise<GatewayUsageResult> {
    const nowMs = options.nowMs ?? Date.now();
    const statusUrl = `${target.baseUrl}/v1/me/status`;

    let statusResponse: Response;
    try {
      statusResponse = await fetchWithTimeout(
        this.fetchImpl,
        statusUrl,
        target.apiKey,
        options.signal,
        this.timeoutMs,
      );
    } catch (error) {
      if (options.signal.aborted && !(error instanceof FetchTimeoutError)) {
        throw error;
      }
      if (error instanceof FetchTimeoutError) {
        return errorResult(
          `OmniRoute request timed out after ${Math.round(this.timeoutMs / 1000)}s.`,
        );
      }
      return errorResult(
        "Failed to reach OmniRoute gateway. Verify omnirouteBaseUrl and network connectivity.",
      );
    }

    if (statusResponse.status === 401) {
      return {
        accountKey: null,
        observedAt: nowMs,
        usage: {
          status: "unauthenticated",
          plan: null,
          accountEmail: null,
          planLabel: null,
        },
      };
    }

    if (statusResponse.status === 403) {
      return errorResult(
        "Virtual key lacks the self:usage scope in OmniRoute.",
      );
    }

    if (!statusResponse.ok) {
      return errorResult(
        `OmniRoute returned HTTP ${statusResponse.status} for /v1/me/status.`,
      );
    }

    let rawJson: unknown;
    try {
      rawJson = await statusResponse.json();
    } catch {
      return errorResult(
        "OmniRoute returned a non-JSON response for /v1/me/status.",
      );
    }

    const parsedStatus = omniRouteStatusResponseSchema.safeParse(rawJson);
    if (!parsedStatus.success) {
      return errorResult(
        "OmniRoute returned an unexpected /v1/me/status payload.",
      );
    }

    const status = parsedStatus.data;
    const expectedProvider = canonicalizeProvider(
      target.gatewayProviderHint ?? target.providerId,
    );
    const primaryAccount = selectPrimaryAccount(status, expectedProvider);
    const weeklySpendUsd = extractWeeklySpendUsd(status);
    const planLabel = formatPlanLabel(primaryAccount?.plan, weeklySpendUsd);

    if (primaryAccount && primaryAccount.available === false) {
      const reason = primaryAccount.reason?.trim();
      return errorResult(
        reason && reason.length > 0
          ? reason
          : "Upstream subscription quota is currently unavailable in OmniRoute.",
        planLabel,
      );
    }

    const windows: UsageWindow[] = [];
    if (primaryAccount?.quotas) {
      const effectiveProvider =
        expectedProvider !== "other"
          ? expectedProvider
          : canonicalizeProvider(primaryAccount.provider);
      windows.push(
        ...mapAccountQuotaWindows(
          effectiveProvider,
          primaryAccount.quotas,
          nowMs,
        ),
      );
    }

    if (expectedProvider === "claude" || expectedProvider === "codex") {
      const quotaEnrichment = await this.fetchQuotaEnrichment(
        target,
        expectedProvider,
        options.signal,
      );
      if (quotaEnrichment !== null) {
        windows.push(
          ...extractQuotaEnrichmentWindows(quotaEnrichment, windows, nowMs),
        );
      }
    }

    windows.push(...mapKeyLimits(status.limits, nowMs));

    if (windows.length === 0) {
      const spendNote =
        weeklySpendUsd !== null
          ? ` Active 7d spend: $${weeklySpendUsd.toFixed(2)}.`
          : "";
      if (status.accountQuotas === undefined) {
        return errorResult(
          `Virtual key only has self:usage. Grant the self:account-quota scope in OmniRoute or configure a per-key budget limit to display quota bars.${spendNote}`,
          planLabel,
        );
      }
      return errorResult(
        `OmniRoute reported no active quota windows for this virtual key. Verify allowed connections and self:account-quota, or configure a per-key budget limit.${spendNote}`,
        planLabel,
      );
    }

    return {
      accountKey: null,
      observedAt: nowMs,
      usage: {
        status: "ok",
        plan: null,
        accountEmail: null,
        planLabel,
        windows,
      },
    };
  }

  private async fetchQuotaEnrichment(
    target: GatewayKeyTarget,
    providerSlug: "claude" | "codex",
    signal: AbortSignal,
  ): Promise<OmniRouteQuotaResponse | null> {
    const quotaUrl = `${target.baseUrl}/v1/me/quota/${providerSlug}`;
    try {
      const response = await fetchWithTimeout(
        this.fetchImpl,
        quotaUrl,
        target.apiKey,
        signal,
        this.timeoutMs,
      );
      if (!response.ok) {
        return null;
      }
      const json: unknown = await response.json();
      const parsed = omniRouteQuotaResponseSchema.safeParse(json);
      return parsed.success ? parsed.data : null;
    } catch (error) {
      if (signal.aborted && !(error instanceof FetchTimeoutError)) {
        throw error;
      }
      return null;
    }
  }
}
