import type { UsageWindow, UsageWindowKind } from "../contract.js";
import {
  omniRouteQuotaResponseSchema,
  omniRouteStatusResponseSchema,
  type OmniRouteAccountQuota,
  type OmniRouteLimitEntry,
  type OmniRoutePlanValue,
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

const SANITIZED_UNAVAILABLE_REASONS: Readonly<Record<string, string>> = {
  connection_lookup_failed:
    "Upstream account connection could not be resolved in OmniRoute.",
  not_supported:
    "Upstream subscription quota reporting is not supported for this provider in OmniRoute.",
  fetch_failed: "OmniRoute could not fetch upstream subscription quota.",
  not_available: "Upstream subscription quota is currently unavailable in OmniRoute.",
  store_unavailable: "OmniRoute quota store is temporarily unavailable.",
  percent_attribution_unavailable:
    "Percentage quota attribution is unavailable for this account in OmniRoute.",
  window_not_reported:
    "Upstream provider did not report an active quota window.",
};

const DEFAULT_UNAVAILABLE_MESSAGE =
  "Upstream subscription quota is temporarily unavailable in OmniRoute.";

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

export function sanitizeUnavailableReason(
  rawReason: string | null | undefined,
): string {
  if (!rawReason || typeof rawReason !== "string") {
    return DEFAULT_UNAVAILABLE_MESSAGE;
  }
  const normalized = rawReason.trim().toLowerCase();
  return SANITIZED_UNAVAILABLE_REASONS[normalized] ?? DEFAULT_UNAVAILABLE_MESSAGE;
}

function titleCaseToken(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length === 0) {
    return "";
  }
  if (/^\d+x$/iu.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (/^(gpt|ai|api)$/iu.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
}

export function formatPlanName(
  rawPlan: OmniRoutePlanValue | undefined,
): string | null {
  if (rawPlan === null || rawPlan === undefined || typeof rawPlan === "boolean") {
    return null;
  }
  if (typeof rawPlan === "number") {
    return Number.isFinite(rawPlan) ? String(rawPlan) : null;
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
  if (
    typeof candidate === "number" &&
    Number.isFinite(candidate) &&
    candidate >= 0
  ) {
    return candidate;
  }
  return null;
}

export function formatPlanLabel(
  rawPlan: OmniRoutePlanValue | undefined,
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

function resolveQuotaUsedPercent(entry: OmniRouteQuotaEntry): number | null {
  if (
    typeof entry.usedPercentage === "number" &&
    Number.isFinite(entry.usedPercentage)
  ) {
    return roundPercent(entry.usedPercentage);
  }
  if (
    typeof entry.remainingPercentage === "number" &&
    Number.isFinite(entry.remainingPercentage)
  ) {
    return roundPercent(Math.max(0, 100 - entry.remainingPercentage));
  }
  if (
    typeof entry.used === "number" &&
    typeof entry.total === "number" &&
    Number.isFinite(entry.used) &&
    Number.isFinite(entry.total) &&
    entry.total > 0
  ) {
    return roundPercent((entry.used / entry.total) * 100);
  }
  return null;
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
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  return slug.length > 0 ? slug : "item";
}

function isSparkIdentifier(raw: string): boolean {
  const lower = raw.toLowerCase();
  return lower.includes("spark") || lower.includes("bengalfox");
}

function isCodeReviewIdentifier(raw: string): boolean {
  const lower = raw.toLowerCase();
  return (
    lower.includes("code_review") ||
    lower.includes("code-review") ||
    lower.includes("code review")
  );
}

function isReserveIdentifier(raw: string): boolean {
  const lower = raw.toLowerCase();
  return /\breserve\b/u.test(lower.replace(/[_-]+/gu, " "));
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

  if (isSparkIdentifier(lower)) {
    return { kind, model: "Spark" };
  }
  if (isCodeReviewIdentifier(lower)) {
    return { kind, model: "Code Review" };
  }
  if (isReserveIdentifier(lower)) {
    return { kind, model: "Reserve" };
  }

  let remainder = rawLabel
    .replace(/\(\s*(?:5h|7d|1d|30d)\s*\)/giu, " ")
    .replace(
      /\b(?:weekly|session|five[-_\s]?hour|daily|limit|quota|5h|7d|1d)\b/giu,
      " ",
    )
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
    const used = resolveQuotaUsedPercent(geminiSession);
    if (used !== null) {
      windows.push(
        makeStandardWindow(
          "gemini_session",
          "five-hour",
          "Gemini",
          used,
          normalizeResetsAt(geminiSession.resetAt, nowMs),
        ),
      );
    }
  }

  const geminiWeekly = quotas["gemini_weekly"];
  if (geminiWeekly) {
    const used = resolveQuotaUsedPercent(geminiWeekly);
    if (used !== null) {
      windows.push(
        makeStandardWindow(
          "gemini_weekly",
          "weekly",
          "Gemini",
          used,
          normalizeResetsAt(geminiWeekly.resetAt, nowMs),
        ),
      );
    }
  }

  const claudeGptSession = quotas["claude_gpt_session"];
  const claudeGptSessionUsed = claudeGptSession
    ? resolveQuotaUsedPercent(claudeGptSession)
    : null;
  if (claudeGptSession && claudeGptSessionUsed !== null) {
    windows.push(
      makeStandardWindow(
        "claude_gpt_session",
        "five-hour",
        "Claude/GPT",
        claudeGptSessionUsed,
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
      const used = resolveQuotaUsedPercent(entry);
      if (used === null) {
        continue;
      }
      if (maxUsed === null || used > maxUsed) {
        maxUsed = used;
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
    const used = resolveQuotaUsedPercent(claudeGptWeekly);
    if (used !== null) {
      windows.push(
        makeStandardWindow(
          "claude_gpt_weekly",
          "weekly",
          "Claude/GPT",
          used,
          normalizeResetsAt(claudeGptWeekly.resetAt, nowMs),
        ),
      );
    }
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
    const used = resolveQuotaUsedPercent(entry);
    if (used !== null) {
      windows.push(
        makeStandardWindow(
          "session_5h",
          "five-hour",
          null,
          used,
          normalizeResetsAt(entry.resetAt, nowMs),
        ),
      );
    }
  }

  const weeklyKey = ["weekly (7d)", "weekly", "7d"].find(
    (key) => quotas[key] !== undefined,
  );
  if (weeklyKey) {
    const entry = quotas[weeklyKey]!;
    handled.add(weeklyKey);
    const used = resolveQuotaUsedPercent(entry);
    if (used !== null) {
      windows.push(
        makeStandardWindow(
          "weekly_7d",
          "weekly",
          null,
          used,
          normalizeResetsAt(entry.resetAt, nowMs),
        ),
      );
    }
  }

  for (const [key, entry] of Object.entries(quotas)) {
    if (handled.has(key)) {
      continue;
    }
    const used = resolveQuotaUsedPercent(entry);
    if (used === null) {
      continue;
    }
    const { kind, model } = parseModelWindowLabel(key);
    windows.push(
      makeStandardWindow(
        `claude:${slugify(key)}`,
        kind,
        model,
        used,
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
    const used = resolveQuotaUsedPercent(entry);
    if (used !== null) {
      windows.push(
        makeStandardWindow(
          "session_5h",
          "five-hour",
          null,
          used,
          normalizeResetsAt(entry.resetAt, nowMs),
        ),
      );
    }
  }

  const weeklyKey = ["weekly", "weekly (7d)", "7d"].find(
    (key) => quotas[key] !== undefined,
  );
  if (weeklyKey) {
    const entry = quotas[weeklyKey]!;
    handled.add(weeklyKey);
    const used = resolveQuotaUsedPercent(entry);
    if (used !== null) {
      windows.push(
        makeStandardWindow(
          "weekly_7d",
          "weekly",
          null,
          used,
          normalizeResetsAt(entry.resetAt, nowMs),
        ),
      );
    }
  }

  const hasCodeReviewWeekly = Object.keys(quotas).some(
    (key) => key.trim().toLowerCase() === "code_review_weekly",
  );

  for (const [key, entry] of Object.entries(quotas)) {
    if (handled.has(key)) {
      continue;
    }
    const used = resolveQuotaUsedPercent(entry);
    if (used === null) {
      continue;
    }
    const lower = key.trim().toLowerCase();
    const resetsAt = normalizeResetsAt(entry.resetAt, nowMs);

    if (lower === "code_review_weekly") {
      windows.push(
        makeStandardWindow(
          `codex:${slugify(key)}`,
          "weekly",
          "Code Review",
          used,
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
          used,
          resetsAt,
        ),
      );
      continue;
    }
    if (lower === "code_review") {
      if (hasCodeReviewWeekly) {
        windows.push({
          id: "codex:code_review",
          kind: "custom",
          label: "Code Review",
          usedPercent: used,
          resetsAt,
          model: "Code Review",
          cost: null,
        });
      } else {
        windows.push(
          makeStandardWindow(
            "codex:code_review",
            "weekly",
            "Code Review",
            used,
            resetsAt,
          ),
        );
      }
      continue;
    }

    if (isSparkIdentifier(lower)) {
      const isWeekly = lower.includes("weekly") || lower.includes("7d");
      windows.push(
        makeStandardWindow(
          `codex:${slugify(key)}`,
          isWeekly ? "weekly" : "five-hour",
          "Spark",
          used,
          resetsAt,
        ),
      );
      continue;
    }

    if (isReserveIdentifier(lower)) {
      const isWeekly = lower.includes("weekly") || lower.includes("7d");
      windows.push(
        makeStandardWindow(
          `codex:${slugify(key)}`,
          isWeekly ? "weekly" : "five-hour",
          "Reserve",
          used,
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
        used,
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
  const windows: UsageWindow[] = [];
  for (const [key, entry] of Object.entries(quotas)) {
    const used = resolveQuotaUsedPercent(entry);
    if (used === null) {
      continue;
    }
    const { kind, model } = parseModelWindowLabel(key);
    windows.push(
      makeStandardWindow(
        `quota:${slugify(key)}`,
        kind,
        model,
        used,
        normalizeResetsAt(entry.resetAt, nowMs),
      ),
    );
  }
  return windows;
}

function windowDedupKey(window: UsageWindow): string {
  return `${window.kind}:${(window.model ?? "").trim().toLowerCase()}`;
}

function resolveSharePeriod(dim: {
  id?: string;
  key?: string;
  name?: string;
  label?: string;
  window?: string;
}): { periodKey: string; baseLabel: string } {
  const probe = `${dim.window ?? ""} ${dim.name ?? ""} ${dim.key ?? ""} ${dim.id ?? ""} ${dim.label ?? ""}`
    .trim()
    .toLowerCase();
  if (
    probe.includes("5h") ||
    probe.includes("five-hour") ||
    probe.includes("five_hour") ||
    probe.includes("session")
  ) {
    return { periodKey: "5h", baseLabel: "Share 5h" };
  }
  if (
    probe.includes("7d") ||
    probe.includes("weekly") ||
    probe.includes("week")
  ) {
    return { periodKey: "7d", baseLabel: "Share 7d" };
  }
  if (probe.includes("1d") || probe.includes("daily") || probe.includes("day")) {
    return { periodKey: "1d", baseLabel: "Share 1d" };
  }
  const suffix =
    dim.window ?? dim.name ?? dim.label ?? dim.key ?? dim.id ?? "pool";
  return {
    periodKey: slugify(suffix),
    baseLabel: `Share ${suffix.trim()}`,
  };
}

interface RawShareCandidate {
  poolIndex: number;
  poolTag: string;
  accountSlot: string | number;
  periodKey: string;
  baseLabel: string;
  usedPercent: number;
  resetsAt: string | null;
}

function extractQuotaEnrichmentWindows(
  quotaResponse: OmniRouteQuotaResponse,
  existingWindows: UsageWindow[],
  nowMs: number,
): UsageWindow[] {
  const added: UsageWindow[] = [];
  const existingKeys = new Set(existingWindows.map(windowDedupKey));
  const existingIds = new Set(existingWindows.map((window) => window.id));
  const existingModels = new Set(
    existingWindows
      .map((window) => window.model?.trim().toLowerCase())
      .filter((model): model is string => Boolean(model)),
  );

  const shareCandidates: RawShareCandidate[] = [];

  for (let poolIndex = 0; poolIndex < quotaResponse.pools.length; poolIndex += 1) {
    const pool = quotaResponse.pools[poolIndex]!;
    const isSharedPool =
      (pool.weight !== undefined && pool.weight < 100) ||
      (pool.cap !== undefined && pool.cap !== null);
    const poolTag =
      pool.ref?.trim() ||
      pool.name?.trim() ||
      pool.id?.trim() ||
      `P${poolIndex + 1}`;

    const accounts = pool.accounts ?? [];
    for (let accountIndex = 0; accountIndex < accounts.length; accountIndex += 1) {
      const account = accounts[accountIndex]!;
      const accountSlot = account.slot ?? accountIndex + 1;

      for (const mw of account.modelWindows?.windows ?? []) {
        const parsed = parseModelWindowLabel(mw.label);
        let kind: UsageWindowKind =
          parsed.kind === "custom" && mw.kind
            ? parseModelWindowLabel(mw.kind).kind
            : parsed.kind;
        if (kind === "custom" && mw.window) {
          kind = parseModelWindowLabel(mw.window).kind;
        }
        const model = parsed.model ?? mw.label.trim();
        const candidate = makeStandardWindow(
          `model:${slugify(mw.id ?? mw.label)}`,
          kind,
          model,
          mw.usedPercent,
          normalizeResetsAt(mw.resetAt, nowMs),
        );
        const dedupKey = windowDedupKey(candidate);
        const normalizedModel = model.trim().toLowerCase();

        // Avoid duplicating Code Review or Spark windows that /v1/me/status already reported.
        if (existingKeys.has(dedupKey) || existingIds.has(candidate.id)) {
          continue;
        }
        if (
          (normalizedModel === "code review" ||
            normalizedModel === "spark" ||
            normalizedModel === "reserve") &&
          kind === "custom" &&
          existingModels.has(normalizedModel)
        ) {
          continue;
        }
        if (
          normalizedModel === "code review" &&
          existingKeys.has("custom:code review") &&
          kind === "weekly" &&
          existingKeys.has("weekly:code review")
        ) {
          continue;
        }

        existingKeys.add(dedupKey);
        existingIds.add(candidate.id);
        existingModels.add(normalizedModel);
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
        const { periodKey, baseLabel } = resolveSharePeriod(dim);
        shareCandidates.push({
          poolIndex,
          poolTag,
          accountSlot,
          periodKey,
          baseLabel,
          usedPercent: roundPercent((share.consumed / ceiling) * 100),
          resetsAt: normalizeResetsAt(dim.account?.resetAt, nowMs),
        });
      }
    }
  }

  const periodCounts = new Map<string, number>();
  const distinctPools = new Set<number>();
  const accountsPerPool = new Map<number, Set<string | number>>();

  for (const item of shareCandidates) {
    periodCounts.set(item.periodKey, (periodCounts.get(item.periodKey) ?? 0) + 1);
    distinctPools.add(item.poolIndex);
    let slots = accountsPerPool.get(item.poolIndex);
    if (!slots) {
      slots = new Set<string | number>();
      accountsPerPool.set(item.poolIndex, slots);
    }
    slots.add(item.accountSlot);
  }

  const hasMultiplePools = distinctPools.size > 1;

  for (const item of shareCandidates) {
    const countForPeriod = periodCounts.get(item.periodKey) ?? 1;
    let id: string;
    let label: string;

    if (countForPeriod === 1 && !hasMultiplePools) {
      id = `share:${item.periodKey}`;
      label = item.baseLabel;
    } else if (!hasMultiplePools) {
      id = `share:${slugify(item.poolTag)}:s${item.accountSlot}:${item.periodKey}`;
      label = `${item.baseLabel} #${item.accountSlot}`;
    } else {
      const poolHasMultipleAccounts =
        (accountsPerPool.get(item.poolIndex)?.size ?? 1) > 1;
      id = `share:${slugify(item.poolTag)}:s${item.accountSlot}:${item.periodKey}`;
      label = poolHasMultipleAccounts
        ? `${item.baseLabel} ${item.poolTag}#${item.accountSlot}`
        : `${item.baseLabel} ${item.poolTag}`;
    }

    if (existingIds.has(id)) {
      continue;
    }
    existingIds.add(id);
    added.push({
      id,
      kind: "custom",
      label,
      usedPercent: item.usedPercent,
      resetsAt: item.resetsAt,
      model: null,
      cost: null,
    });
  }

  return added;
}

const LIMIT_WINDOW_LABELS: Readonly<Record<string, string>> = {
  daily: "Key 1d",
  weekly: "Key 7d",
  monthly: "Key 30d",
};

function metricSuffix(
  metric: string,
  hasMultipleInWindow: boolean,
  tokenMetric?: string,
): string {
  const lower = metric.trim().toLowerCase();
  if (lower === "usd") {
    return hasMultipleInWindow ? " $" : "";
  }
  if (lower === "tokens") {
    const tm = tokenMetric?.trim().toLowerCase();
    if (tm === "input") {
      return " in";
    }
    if (tm === "output") {
      return " out";
    }
    return " tok";
  }
  if (lower === "requests") {
    return " req";
  }
  return ` ${lower}`;
}

function formatLimitSourceTag(source: string | undefined): string | null {
  if (!source) {
    return null;
  }
  const lower = source.trim().toLowerCase();
  if (lower === "key_quota") {
    return "quota";
  }
  if (lower === "token_limit") {
    return "limit";
  }
  if (lower === "budget") {
    return "budget";
  }
  if (lower === "usage_limit") {
    return "usage";
  }
  return lower;
}

function formatLimitScopeTag(
  scope: OmniRouteLimitEntry["scope"],
): string | null {
  if (!scope) {
    return null;
  }
  const value = scope.value?.trim();
  if (value && value.length > 0) {
    return value;
  }
  if (scope.type && scope.type !== "global") {
    return scope.type;
  }
  return null;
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
  const windowMetricCounts = new Map<string, number>();
  for (const entry of eligible) {
    const windowKey = entry.window.trim().toLowerCase();
    const metricKey = entry.metric.trim().toLowerCase();
    windowCounts.set(windowKey, (windowCounts.get(windowKey) ?? 0) + 1);
    const wmKey = `${windowKey}:${metricKey}`;
    windowMetricCounts.set(wmKey, (windowMetricCounts.get(wmKey) ?? 0) + 1);
  }

  const seenIds = new Set<string>();
  const windows: UsageWindow[] = [];

  for (let index = 0; index < eligible.length; index += 1) {
    const entry = eligible[index]!;
    const windowKey = entry.window.trim().toLowerCase();
    const metricKey = entry.metric.trim().toLowerCase();
    const baseLabel = LIMIT_WINDOW_LABELS[windowKey]!;
    const hasMultipleInWindow = (windowCounts.get(windowKey) ?? 0) > 1;
    const hasDuplicateMetric =
      (windowMetricCounts.get(`${windowKey}:${metricKey}`) ?? 0) > 1;

    let label = `${baseLabel}${metricSuffix(metricKey, hasMultipleInWindow, entry.tokenMetric)}`;
    if (hasDuplicateMetric) {
      const scopeTag = formatLimitScopeTag(entry.scope);
      const sourceTag = formatLimitSourceTag(entry.source);
      if (scopeTag) {
        label = `${label} ${scopeTag}`;
      } else if (!entry.tokenMetric && sourceTag) {
        label = `${label} ${sourceTag}`;
      }
    }

    let id: string;
    if (entry.id && entry.id.trim().length > 0) {
      id = `limit:${slugify(entry.id)}`;
    } else {
      id = `limit:${windowKey}:${metricKey}`;
    }
    if (seenIds.has(id)) {
      const extraPart =
        entry.tokenMetric ??
        formatLimitScopeTag(entry.scope) ??
        entry.source ??
        String(index);
      id = `${id}:${slugify(extraPart)}`;
    }
    seenIds.add(id);

    let usedPercent: number;
    let cost: UsageWindow["cost"] = null;
    if (entry.limit <= 0) {
      usedPercent = entry.exceeded || entry.used > 0 ? 100 : 0;
    } else {
      usedPercent = roundPercent((entry.used / entry.limit) * 100);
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

/**
 * Enforce unique window `id` and `label` across a measurement.
 * BB 0.52.0 uses `window.label` as the React row key in the Provider usage card,
 * so duplicate labels would collide or drop rows in the UI.
 */
function ensureUniqueWindowIdsAndLabels(
  windows: readonly UsageWindow[],
): UsageWindow[] {
  const seenIds = new Map<string, number>();
  const seenLabels = new Map<string, number>();

  return windows.map((window) => {
    let nextId = window.id;
    const idCount = seenIds.get(nextId) ?? 0;
    if (idCount > 0) {
      let suffix = idCount + 1;
      while (seenIds.has(`${window.id}:${suffix}`)) {
        suffix += 1;
      }
      nextId = `${window.id}:${suffix}`;
    }
    seenIds.set(window.id, idCount + 1);
    seenIds.set(nextId, 1);

    let nextLabel = window.label;
    const labelCount = seenLabels.get(nextLabel) ?? 0;
    if (labelCount > 0) {
      let suffix = labelCount + 1;
      while (seenLabels.has(`${window.label} #${suffix}`)) {
        suffix += 1;
      }
      nextLabel = `${window.label} #${suffix}`;
    }
    seenLabels.set(window.label, labelCount + 1);
    seenLabels.set(nextLabel, 1);

    if (nextId === window.id && nextLabel === window.label) {
      return window;
    }
    return {
      ...window,
      id: nextId,
      label: nextLabel,
    };
  });
}

class FetchTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = "FetchTimeoutError";
  }
}

type FetchJsonResult =
  | { kind: "ok"; status: number; json: unknown }
  | { kind: "http_error"; status: number }
  | { kind: "invalid_json"; status: number };

async function readResponseTextWithAbort(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  const abortError = () =>
    signal.reason instanceof Error
      ? signal.reason
      : new Error("Request aborted");

  if (signal.aborted) {
    void response.body?.cancel(signal.reason).catch(() => {});
    throw abortError();
  }

  const body = response.body;
  if (!body) {
    return response.text();
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let result = "";

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(abortError());
      void reader.cancel(signal.reason).catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    while (true) {
      if (signal.aborted) {
        throw abortError();
      }
      const readPromise = reader.read();
      readPromise.catch(() => {});
      const chunk = await Promise.race([readPromise, abortPromise]);
      if (signal.aborted) {
        throw abortError();
      }
      if (chunk.done) {
        break;
      }
      result += decoder.decode(chunk.value, { stream: true });
    }
    if (signal.aborted) {
      throw abortError();
    }
    result += decoder.decode();
    return result;
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock is already released if stream was cancelled or closed.
    }
  }
}

async function fetchJsonWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  apiKey: string,
  callerSignal: AbortSignal,
  timeoutMs: number,
): Promise<FetchJsonResult> {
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
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { kind: "http_error", status: response.status };
    }

    const rawText = await readResponseTextWithAbort(
      response,
      controller.signal,
    );
    try {
      const json: unknown = JSON.parse(rawText);
      return { kind: "ok", status: response.status, json };
    } catch {
      return { kind: "invalid_json", status: response.status };
    }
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

type QuotaEnrichmentResult =
  | { kind: "ok"; data: OmniRouteQuotaResponse }
  | { kind: "disabled" }
  | { kind: "error"; message: string };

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

function resolveObservedAt(
  primaryAccount: OmniRouteAccountQuota | null,
  completedNowMs: number,
): number {
  const rawFetchedAt = primaryAccount?.fetchedAt;
  if (typeof rawFetchedAt === "string" && rawFetchedAt.trim().length > 0) {
    const parsed = Date.parse(rawFetchedAt);
    if (Number.isFinite(parsed) && parsed >= 0) {
      if (primaryAccount?.stale === true || parsed < completedNowMs) {
        return Math.floor(Math.min(completedNowMs, parsed));
      }
    }
  }
  return Math.floor(completedNowMs);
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
    const getNowMs = () => options.now?.() ?? options.nowMs ?? Date.now();
    const statusUrl = `${target.baseUrl}/v1/me/status`;

    let statusFetch: FetchJsonResult;
    try {
      statusFetch = await fetchJsonWithTimeout(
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

    if (statusFetch.kind === "http_error") {
      if (statusFetch.status === 401) {
        return {
          accountKey: null,
          observedAt: null,
          usage: {
            status: "unauthenticated",
            plan: null,
            accountEmail: null,
            planLabel: null,
          },
        };
      }
      if (statusFetch.status === 403) {
        return errorResult(
          "Virtual key lacks the self:usage scope in OmniRoute.",
        );
      }
      return errorResult(
        `OmniRoute returned HTTP ${statusFetch.status} for /v1/me/status.`,
      );
    }

    if (statusFetch.kind === "invalid_json") {
      return errorResult(
        "OmniRoute returned a non-JSON response for /v1/me/status.",
      );
    }

    const parsedStatus = omniRouteStatusResponseSchema.safeParse(
      statusFetch.json,
    );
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

    let quotaEnrichment: QuotaEnrichmentResult = { kind: "disabled" };
    if (expectedProvider === "claude" || expectedProvider === "codex") {
      quotaEnrichment = await this.fetchQuotaEnrichment(
        target,
        expectedProvider,
        options.signal,
      );
    }

    // Use post-fetch timestamp so resetsAt values that elapsed during the HTTP
    // round-trip are normalized to null before being returned or cached.
    const completedNowMs = getNowMs();
    const windows: UsageWindow[] = [];

    if (primaryAccount && primaryAccount.available !== false && primaryAccount.quotas) {
      const effectiveProvider =
        expectedProvider !== "other"
          ? expectedProvider
          : canonicalizeProvider(primaryAccount.provider);
      windows.push(
        ...mapAccountQuotaWindows(
          effectiveProvider,
          primaryAccount.quotas,
          completedNowMs,
        ),
      );
    }

    if (quotaEnrichment.kind === "ok") {
      windows.push(
        ...extractQuotaEnrichmentWindows(
          quotaEnrichment.data,
          windows,
          completedNowMs,
        ),
      );
    }

    windows.push(...mapKeyLimits(status.limits, completedNowMs));

    const uniqueWindows = ensureUniqueWindowIdsAndLabels(windows);

    if (uniqueWindows.length === 0) {
      if (primaryAccount && primaryAccount.available === false) {
        return errorResult(
          sanitizeUnavailableReason(primaryAccount.reason),
          planLabel,
        );
      }
      if (quotaEnrichment.kind === "error") {
        return errorResult(quotaEnrichment.message, planLabel);
      }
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
      observedAt: resolveObservedAt(primaryAccount, completedNowMs),
      usage: {
        status: "ok",
        plan: null,
        accountEmail: null,
        planLabel,
        windows: uniqueWindows,
      },
    };
  }

  private async fetchQuotaEnrichment(
    target: GatewayKeyTarget,
    providerSlug: "claude" | "codex",
    signal: AbortSignal,
  ): Promise<QuotaEnrichmentResult> {
    const quotaUrl = `${target.baseUrl}/v1/me/quota/${providerSlug}`;
    try {
      const result = await fetchJsonWithTimeout(
        this.fetchImpl,
        quotaUrl,
        target.apiKey,
        signal,
        this.timeoutMs,
      );
      if (result.kind === "http_error") {
        if (result.status === 404) {
          return { kind: "disabled" };
        }
        return {
          kind: "error",
          message: `OmniRoute returned HTTP ${result.status} for /v1/me/quota/${providerSlug}.`,
        };
      }
      if (result.kind === "invalid_json") {
        return {
          kind: "error",
          message: `OmniRoute returned a non-JSON response for /v1/me/quota/${providerSlug}.`,
        };
      }
      const parsed = omniRouteQuotaResponseSchema.safeParse(result.json);
      if (!parsed.success) {
        return {
          kind: "error",
          message: `OmniRoute returned an unexpected /v1/me/quota/${providerSlug} payload.`,
        };
      }
      return { kind: "ok", data: parsed.data };
    } catch (error) {
      if (signal.aborted && !(error instanceof FetchTimeoutError)) {
        throw error;
      }
      if (error instanceof FetchTimeoutError) {
        return {
          kind: "error",
          message: `OmniRoute /v1/me/quota/${providerSlug} request timed out after ${Math.round(this.timeoutMs / 1000)}s.`,
        };
      }
      return {
        kind: "error",
        message: `Failed to reach OmniRoute /v1/me/quota/${providerSlug}.`,
      };
    }
  }
}
