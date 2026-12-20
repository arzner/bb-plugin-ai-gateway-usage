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
  maxResponseBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;

const SANITIZED_UNAVAILABLE_REASONS = new Map<string, string>([
  [
    "connection_lookup_failed",
    "Upstream account connection could not be resolved in OmniRoute.",
  ],
  [
    "not_supported",
    "Upstream subscription quota reporting is not supported for this provider in OmniRoute.",
  ],
  [
    "fetch_failed",
    "OmniRoute could not fetch upstream subscription quota.",
  ],
  [
    "not_available",
    "Upstream subscription quota is currently unavailable in OmniRoute.",
  ],
  [
    "store_unavailable",
    "OmniRoute quota store is temporarily unavailable.",
  ],
  [
    "percent_attribution_unavailable",
    "Percentage quota attribution is unavailable for this account in OmniRoute.",
  ],
  [
    "window_not_reported",
    "Upstream provider did not report an active quota window.",
  ],
]);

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

/**
 * Thrown while mapping a gateway payload whose numbers cannot form a valid
 * reading (for example a percentage that overflows to Infinity). `collect()`
 * turns it into an error result: a broken reading is never shown as 0%.
 */
class InvalidReadingError extends Error {}

function roundPercent(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  if (!Number.isFinite(rounded) || rounded < 0) {
    throw new InvalidReadingError("percentage is not a finite non-negative number");
  }
  return rounded;
}

function toUsdCents(usd: number): number {
  const cents = Math.round(usd * 100);
  if (!Number.isSafeInteger(cents)) {
    throw new InvalidReadingError("USD amount is out of range");
  }
  return cents;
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
  return SANITIZED_UNAVAILABLE_REASONS.get(normalized) ?? DEFAULT_UNAVAILABLE_MESSAGE;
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

/** Lowercase letters and digits only, so `sk-Abc_1` and `Sk Abc 1` compare equal. */
export function normalizeForKeyMatch(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/gu, "");
}

function keyTokens(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
}

/** Normalized keys at least this long also match inside joined text. */
const MIN_NORMALIZED_KEY_MATCH = 12;

/**
 * True when `text` carries one of the keys, also reformatted (case and
 * separators changed, as the plan formatter does):
 * - the key's tokens appear as whole consecutive tokens of the text
 *   (`sk-A1b` in `Sk A1b · 7d`), so a short key never matches inside a word
 *   (`wee` in `weekly`);
 * - the whole text equals the key after normalizing;
 * - a key of 12+ normalized characters also matches inside joined text.
 */
export function textContainsKey(
  text: string,
  keys: readonly string[],
): boolean {
  const textTokens = keyTokens(text);
  const normalizedText = textTokens.join("");
  return keys.some((key) => {
    const tokens = keyTokens(key);
    if (tokens.length === 0) {
      return key.length > 0 && text.includes(key);
    }
    const normalizedKey = tokens.join("");
    if (normalizedText === normalizedKey) {
      return true;
    }
    if (
      normalizedKey.length >= MIN_NORMALIZED_KEY_MATCH &&
      normalizedText.includes(normalizedKey)
    ) {
      return true;
    }
    for (let start = 0; start + tokens.length <= textTokens.length; start += 1) {
      if (tokens.every((token, offset) => textTokens[start + offset] === token)) {
        return true;
      }
    }
    return false;
  });
}

/**
 * True when a gateway response carries one of the keys in any object key or
 * string value. Account plans are skipped: `formatPlanName` drops them on its
 * own and the reading falls back to the spend label.
 */
function gatewayDataContainsKey(
  value: unknown,
  keys: readonly string[],
  skipPlan = false,
): boolean {
  if (typeof value === "string") {
    return textContainsKey(value, keys);
  }
  if (Array.isArray(value)) {
    return value.some((item) => gatewayDataContainsKey(item, keys, skipPlan));
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value).some(
      ([name, item]) =>
        textContainsKey(name, keys) ||
        (!(skipPlan && name === "plan") &&
          gatewayDataContainsKey(item, keys, name === "accountQuotas" || skipPlan)),
    );
  }
  return false;
}

const PLAN_MAX_LENGTH = 40;
const PLAN_ALLOWED = /^[A-Za-z0-9 ._+-]+$/u;
const PLAN_MAX_TOKEN_LENGTH = 24;
const PLAN_MIXED_TOKEN_LENGTH = 12;
/** A run of this many normalized key characters inside a plan is a leak. */
const PLAN_KEY_FRAGMENT = 8;

function isTokenLike(plan: string): boolean {
  if (/^sk[-_.]/iu.test(plan)) {
    return true;
  }
  return plan.split(/[ ._+-]+/u).some(
    (token) =>
      token.length > PLAN_MAX_TOKEN_LENGTH ||
      (token.length >= PLAN_MIXED_TOKEN_LENGTH &&
        /[a-z]/iu.test(token) &&
        /\d/u.test(token)),
  );
}

function containsKeyFragment(plan: string, keys: readonly string[]): boolean {
  const normalizedPlan = normalizeForKeyMatch(plan);
  return keys.some((key) => {
    const normalizedKey = normalizeForKeyMatch(key);
    for (let i = 0; i + PLAN_KEY_FRAGMENT <= normalizedKey.length; i += 1) {
      if (normalizedPlan.includes(normalizedKey.slice(i, i + PLAN_KEY_FRAGMENT))) {
        return true;
      }
    }
    return false;
  });
}

/**
 * True when a gateway-provided plan value is safe to show: short, plain
 * characters, not token-like (`sk-…`, long or long mixed letter/digit
 * fragments), and carrying no key or 8+ character run of one. Both the raw
 * value and the name left after removing known prefixes are checked.
 */
function isDisplayablePlan(
  raw: string,
  cleaned: string,
  keys: readonly string[],
): boolean {
  if (raw.length > PLAN_MAX_LENGTH || !PLAN_ALLOWED.test(raw)) {
    return false;
  }
  return [raw, cleaned].every(
    (value) =>
      !isTokenLike(value) &&
      !textContainsKey(value, keys) &&
      !containsKeyFragment(value, keys),
  );
}

/**
 * Format the gateway's plan value for the badge. Values that contain or look
 * like a key are dropped (`null`), so the label falls back to the spend only.
 */
export function formatPlanName(
  rawPlan: OmniRoutePlanValue | undefined,
  keys: readonly string[] = [],
): string | null {
  if (rawPlan === null || rawPlan === undefined || typeof rawPlan === "boolean") {
    return null;
  }
  if (typeof rawPlan === "number") {
    if (!Number.isFinite(rawPlan)) {
      return null;
    }
    const text = String(rawPlan);
    return isDisplayablePlan(text, text, keys) ? text : null;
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
  if (!isDisplayablePlan(trimmed, cleaned, keys)) {
    return null;
  }
  const parts = cleaned
    .split(/[_\-\s]+/u)
    .map((part) => titleCaseToken(part))
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return titleCaseToken(trimmed);
  }
  return parts.join(" ");
}

export interface WeeklySpend {
  usd: number;
  /** True when some requests had no known price, so `usd` is a lower bound. */
  incomplete: boolean;
}

function extractWeeklySpend(status: OmniRouteStatusResponse): WeeklySpend | null {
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
    return {
      usd: candidate,
      incomplete: (weekly.unpricedRequests ?? 0) > 0,
    };
  }
  return null;
}

/** Largest USD amount that still converts to a safe integer number of cents. */
const MAX_USD = Math.floor(Number.MAX_SAFE_INTEGER / 100);

/**
 * Format the 7-day spend in dollars. An incomplete spend is a lower bound, so
 * it is truncated to whole cents (`$1.236` -> `≥$1.23`). Truncation works on
 * the shortest decimal form of the number (the value the gateway sent), so
 * `0.29` stays `$0.29` and `1.229999995` becomes `$1.22`, without an epsilon.
 * Amounts outside the supported range are a broken reading.
 */
export function formatWeeklySpend(spend: WeeklySpend): string {
  if (!(spend.usd >= 0 && spend.usd <= MAX_USD)) {
    throw new InvalidReadingError("7-day spend is out of range");
  }
  if (!spend.incomplete) {
    return `$${spend.usd.toFixed(2)}`;
  }
  // Below one cent the decimal form may use exponent notation (`1e-7`).
  if (spend.usd < 0.01) {
    return "≥$0.00";
  }
  const [whole = "0", fraction = ""] = String(spend.usd).split(".");
  return `≥$${whole}.${fraction.padEnd(2, "0").slice(0, 2)}`;
}

/**
 * Combine the plan name with the 7-day spend. An incomplete spend (some
 * requests unpriced) is shown as a lower bound, e.g. `7d ≥$1.42`.
 */
export function formatPlanLabel(
  rawPlan: OmniRoutePlanValue | undefined,
  weeklySpend: WeeklySpend | null,
  keys: readonly string[] = [],
): string | null {
  const plan = formatPlanName(rawPlan, keys);
  const spend =
    weeklySpend !== null
      ? `7d ${formatWeeklySpend(weeklySpend)}`
      : null;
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
    return roundPercent(100 - entry.remainingPercentage);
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

/**
 * Compute the exact row label produced by BB 0.52.0's `normalizeUsageMeasurement`.
 * Non-`"custom"` windows ignore `window.label` and derive their rendered label
 * solely from `(kind, model)`, which BB's frontend then uses as the React key.
 */
export function computeBbNormalizedWindowLabel(window: UsageWindow): string {
  if (window.kind === "custom") {
    return window.label;
  }
  const base =
    window.kind === "five-hour"
      ? "Five-hour limit"
      : window.kind === "daily"
        ? "Daily limit"
        : "Weekly limit";
  if (window.model === null) {
    return base;
  }
  const trimmedModel = window.model.trim();
  if (trimmedModel.length === 0) {
    return base;
  }
  const capitalized =
    trimmedModel.charAt(0).toUpperCase() + trimmedModel.slice(1);
  if (window.kind === "weekly") {
    return `Weekly · ${capitalized}`;
  }
  return `${base} · ${capitalized}`;
}

function pickEarliestResetsAt(
  a: string | null,
  b: string | null,
): string | null {
  if (a === null) {
    return b;
  }
  if (b === null) {
    return a;
  }
  const msA = Date.parse(a);
  const msB = Date.parse(b);
  if (!Number.isFinite(msA)) {
    return b;
  }
  if (!Number.isFinite(msB)) {
    return a;
  }
  return msA <= msB ? a : b;
}

function coalesceCanonicalAccountWindows(
  windows: readonly UsageWindow[],
): UsageWindow[] {
  const result: UsageWindow[] = [];
  const indexByCanonicalKey = new Map<string, number>();

  for (const window of windows) {
    if (window.kind === "custom") {
      result.push(window);
      continue;
    }
    const key = windowDedupKey(window);
    const existingIndex = indexByCanonicalKey.get(key);
    if (existingIndex === undefined) {
      indexByCanonicalKey.set(key, result.length);
      result.push(window);
    } else {
      const existing = result[existingIndex]!;
      result[existingIndex] = {
        ...existing,
        usedPercent: roundPercent(
          Math.max(existing.usedPercent, window.usedPercent),
        ),
        resetsAt: pickEarliestResetsAt(existing.resetsAt, window.resetsAt),
      };
    }
  }

  return result;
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

function getOwnQuotaEntry(
  quotas: Record<string, OmniRouteQuotaEntry>,
  key: string,
): OmniRouteQuotaEntry | undefined {
  return Object.hasOwn(quotas, key) ? quotas[key] : undefined;
}

function isReservedObjectKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function mapAntigravityQuotas(
  quotas: Record<string, OmniRouteQuotaEntry>,
  nowMs: number,
): UsageWindow[] {
  const windows: UsageWindow[] = [];

  const geminiSession = getOwnQuotaEntry(quotas, "gemini_session");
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

  const geminiWeekly = getOwnQuotaEntry(quotas, "gemini_weekly");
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

  const claudeGptSession = getOwnQuotaEntry(quotas, "claude_gpt_session");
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
      if (isReservedObjectKey(key)) {
        continue;
      }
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

  const claudeGptWeekly = getOwnQuotaEntry(quotas, "claude_gpt_weekly");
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

  const sessionKey = ["session (5h)", "session", "5h"].find((key) =>
    Object.hasOwn(quotas, key),
  );
  if (sessionKey) {
    const entry = getOwnQuotaEntry(quotas, sessionKey);
    handled.add(sessionKey);
    const used = entry ? resolveQuotaUsedPercent(entry) : null;
    if (entry && used !== null) {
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

  const weeklyKey = ["weekly (7d)", "weekly", "7d"].find((key) =>
    Object.hasOwn(quotas, key),
  );
  if (weeklyKey) {
    const entry = getOwnQuotaEntry(quotas, weeklyKey);
    handled.add(weeklyKey);
    const used = entry ? resolveQuotaUsedPercent(entry) : null;
    if (entry && used !== null) {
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
    if (handled.has(key) || isReservedObjectKey(key)) {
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

  const sessionKey = ["session", "session (5h)", "5h"].find((key) =>
    Object.hasOwn(quotas, key),
  );
  if (sessionKey) {
    const entry = getOwnQuotaEntry(quotas, sessionKey);
    handled.add(sessionKey);
    const used = entry ? resolveQuotaUsedPercent(entry) : null;
    if (entry && used !== null) {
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

  const weeklyKey = ["weekly", "weekly (7d)", "7d"].find((key) =>
    Object.hasOwn(quotas, key),
  );
  if (weeklyKey) {
    const entry = getOwnQuotaEntry(quotas, weeklyKey);
    handled.add(weeklyKey);
    const used = entry ? resolveQuotaUsedPercent(entry) : null;
    if (entry && used !== null) {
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
    (key) => !isReservedObjectKey(key) && key.trim().toLowerCase() === "code_review_weekly",
  );

  for (const [key, entry] of Object.entries(quotas)) {
    if (handled.has(key) || isReservedObjectKey(key)) {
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
  let rawWindows: UsageWindow[];
  if (provider === "agy") {
    rawWindows = mapAntigravityQuotas(quotas, nowMs);
  } else if (provider === "claude") {
    rawWindows = mapClaudeQuotas(quotas, nowMs);
  } else if (provider === "codex") {
    rawWindows = mapCodexQuotas(quotas, nowMs);
  } else {
    rawWindows = [];
    for (const [key, entry] of Object.entries(quotas)) {
      if (isReservedObjectKey(key)) {
        continue;
      }
      const used = resolveQuotaUsedPercent(entry);
      if (used === null) {
        continue;
      }
      const { kind, model } = parseModelWindowLabel(key);
      rawWindows.push(
        makeStandardWindow(
          `quota:${slugify(key)}`,
          kind,
          model,
          used,
          normalizeResetsAt(entry.resetAt, nowMs),
        ),
      );
    }
  }
  return coalesceCanonicalAccountWindows(rawWindows);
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

interface RawModelWindowCandidate {
  poolIndex: number;
  poolTag: string;
  accountSlot: string | number;
  connectionId: string | null;
  rawIdOrLabel: string;
  kind: UsageWindowKind;
  baseModel: string;
  normalizedModel: string;
  usedPercent: number;
  resetsAt: string | null;
}

function modelCandidateMatchesExisting(
  candidate: RawModelWindowCandidate,
  existing: UsageWindow,
): boolean {
  const existingModel = (existing.model ?? "").trim().toLowerCase();
  if (
    candidate.kind === existing.kind &&
    candidate.normalizedModel === existingModel
  ) {
    return true;
  }
  if (
    (candidate.normalizedModel === "code review" ||
      candidate.normalizedModel === "spark" ||
      candidate.normalizedModel === "reserve") &&
    candidate.kind === "custom" &&
    existingModel === candidate.normalizedModel
  ) {
    return true;
  }
  return false;
}

function extractQuotaEnrichmentWindows(
  quotaResponse: OmniRouteQuotaResponse,
  existingWindows: UsageWindow[],
  nowMs: number,
  matchingStatusAccountCount: number,
  primaryConnectionId: string | null,
): UsageWindow[] {
  const added: UsageWindow[] = [];
  const existingIds = new Set(existingWindows.map((window) => window.id));

  const modelCandidates: RawModelWindowCandidate[] = [];
  const shareCandidates: RawShareCandidate[] = [];
  let totalQuotaAccounts = 0;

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
    totalQuotaAccounts += accounts.length;
    for (let accountIndex = 0; accountIndex < accounts.length; accountIndex += 1) {
      const account = accounts[accountIndex]!;
      const accountSlot = account.slot ?? accountIndex + 1;
      const accountConnectionId = account.connectionId?.trim() || null;

      // Coalesce modelWindow aliases within the same (poolIndex, accountSlot).
      const perAccountModelMap = new Map<string, RawModelWindowCandidate>();
      for (const mw of account.modelWindows?.windows ?? []) {
        const parsed = parseModelWindowLabel(mw.label);
        let kind: UsageWindowKind =
          parsed.kind === "custom" && mw.kind
            ? parseModelWindowLabel(mw.kind).kind
            : parsed.kind;
        if (kind === "custom" && mw.window) {
          kind = parseModelWindowLabel(mw.window).kind;
        }
        const baseModel = parsed.model ?? mw.label.trim();
        const normalizedModel = baseModel.trim().toLowerCase();
        const resetsAt = normalizeResetsAt(mw.resetAt, nowMs);
        const usedPercent = roundPercent(mw.usedPercent);
        const rawIdOrLabel = mw.id ?? mw.label;

        const aliasKey = `${kind}:${normalizedModel}`;
        const prev = perAccountModelMap.get(aliasKey);
        if (!prev) {
          perAccountModelMap.set(aliasKey, {
            poolIndex,
            poolTag,
            accountSlot,
            connectionId: accountConnectionId,
            rawIdOrLabel,
            kind,
            baseModel,
            normalizedModel,
            usedPercent,
            resetsAt,
          });
        } else {
          prev.usedPercent = Math.max(prev.usedPercent, usedPercent);
          prev.resetsAt = pickEarliestResetsAt(prev.resetsAt, resetsAt);
        }
      }
      modelCandidates.push(...perAccountModelMap.values());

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

  // Only suppress a /v1/me/quota candidate as a duplicate of /v1/me/status's
  // primaryAccount window when account identity is proven:
  // 1. Both sides carry a non-empty connectionId and they are equal; OR
  // 2. Neither side contradicts identity (at least one connectionId is absent)
  //    AND there is at most one upstream account across both endpoints.
  // In all multi-account cases without matching connectionId, preserve both windows.
  const isSingleUpstreamAccount =
    matchingStatusAccountCount <= 1 && totalQuotaAccounts <= 1;
  const suppressedIndices = new Set<number>();
  for (const existing of existingWindows) {
    let bestIndex = -1;
    let bestScore = -1;
    for (let i = 0; i < modelCandidates.length; i += 1) {
      if (suppressedIndices.has(i)) {
        continue;
      }
      const candidate = modelCandidates[i]!;
      if (!modelCandidateMatchesExisting(candidate, existing)) {
        continue;
      }
      const bothHaveConnectionId =
        primaryConnectionId !== null && candidate.connectionId !== null;
      const sameConnectionId =
        bothHaveConnectionId && candidate.connectionId === primaryConnectionId;
      const identityProven =
        sameConnectionId || (!bothHaveConnectionId && isSingleUpstreamAccount);
      if (!identityProven) {
        continue;
      }
      const score = sameConnectionId ? 2 : 1;
      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }
    if (bestIndex !== -1) {
      suppressedIndices.add(bestIndex);
    }
  }

  const remainingModelCandidates = modelCandidates.filter(
    (_candidate, index) => !suppressedIndices.has(index),
  );

  // Track total occurrences across existingWindows + remainingModelCandidates per (kind, normalizedModel).
  const totalModelKeyCounts = new Map<string, number>();
  for (const existing of existingWindows) {
    const key = windowDedupKey(existing);
    totalModelKeyCounts.set(key, (totalModelKeyCounts.get(key) ?? 0) + 1);
  }
  const distinctModelPools = new Set<number>();
  const modelAccountsPerPool = new Map<number, Set<string | number>>();

  for (const item of remainingModelCandidates) {
    const key = `${item.kind}:${item.normalizedModel}`;
    totalModelKeyCounts.set(key, (totalModelKeyCounts.get(key) ?? 0) + 1);
    distinctModelPools.add(item.poolIndex);
    let slots = modelAccountsPerPool.get(item.poolIndex);
    if (!slots) {
      slots = new Set<string | number>();
      modelAccountsPerPool.set(item.poolIndex, slots);
    }
    slots.add(item.accountSlot);
  }

  const hasMultipleModelPools = distinctModelPools.size > 1;

  for (const item of remainingModelCandidates) {
    const key = `${item.kind}:${item.normalizedModel}`;
    const totalCount = totalModelKeyCounts.get(key) ?? 1;

    let id: string;
    let model: string;

    if (totalCount <= 1 && !hasMultipleModelPools) {
      id = `model:${slugify(item.rawIdOrLabel)}`;
      model = item.baseModel;
    } else if (!hasMultipleModelPools) {
      id = `model:${slugify(item.poolTag)}:s${item.accountSlot}:${slugify(item.rawIdOrLabel)}`;
      model = `${item.baseModel} #${item.accountSlot}`;
    } else {
      const poolHasMultipleAccounts =
        (modelAccountsPerPool.get(item.poolIndex)?.size ?? 1) > 1;
      id = `model:${slugify(item.poolTag)}:s${item.accountSlot}:${slugify(item.rawIdOrLabel)}`;
      model = poolHasMultipleAccounts
        ? `${item.baseModel} ${item.poolTag}#${item.accountSlot}`
        : `${item.baseModel} ${item.poolTag}`;
    }

    if (existingIds.has(id)) {
      id = `${id}:${slugify(item.poolTag)}:s${item.accountSlot}`;
    }
    existingIds.add(id);

    added.push(
      makeStandardWindow(
        id,
        item.kind,
        model,
        item.usedPercent,
        item.resetsAt,
      ),
    );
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

const LIMIT_WINDOW_LABELS: ReadonlyMap<string, string> = new Map<string, string>([
  ["daily", "Key 1d"],
  ["weekly", "Key 7d"],
  ["monthly", "Key 30d"],
]);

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
    // A zero limit with nothing used and no explicit `exceeded` has no defined
    // percentage: drop it before labels are derived from the visible windows.
    const undefinedReading =
      entry.limit <= 0 && !entry.exceeded && entry.used <= 0;
    return (
      windowKey !== "minute" &&
      LIMIT_WINDOW_LABELS.has(windowKey) &&
      !undefinedReading
    );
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
    const baseLabel = LIMIT_WINDOW_LABELS.get(windowKey)!;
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
      // Only reached when `exceeded` is set or something was used: a zero
      // limit is then fully consumed.
      usedPercent = 100;
    } else {
      usedPercent = roundPercent((entry.used / entry.limit) * 100);
      if (metricKey === "usd") {
        const limitUsdCents = toUsdCents(entry.limit);
        const usedUsdCents = toUsdCents(entry.used);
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
 * Enforce unique window `id` and post-BB-normalization `label` across a measurement.
 * BB 0.52.0 recomputes `label` from `(kind, model)` for non-"custom" windows and
 * uses the normalized `window.label` as the React row key in the Provider usage card,
 * so disambiguation for non-"custom" windows must adjust `model` (not only `label`).
 */
function ensureUniqueWindowIdsAndLabels(
  windows: readonly UsageWindow[],
): UsageWindow[] {
  const seenIds = new Set<string>();
  const seenNormalizedLabels = new Set<string>();

  return windows.map((window) => {
    let nextId = window.id;
    if (seenIds.has(nextId)) {
      let suffix = 2;
      while (seenIds.has(`${window.id}:${suffix}`)) {
        suffix += 1;
      }
      nextId = `${window.id}:${suffix}`;
    }
    seenIds.add(nextId);

    let candidate: UsageWindow =
      nextId === window.id ? window : { ...window, id: nextId };

    let normalizedLabel = computeBbNormalizedWindowLabel(candidate);
    if (seenNormalizedLabels.has(normalizedLabel)) {
      let suffix = 2;
      while (true) {
        if (candidate.kind === "custom") {
          const nextLabel = `${window.label} #${suffix}`;
          const trial: UsageWindow = { ...candidate, label: nextLabel };
          const trialNorm = computeBbNormalizedWindowLabel(trial);
          if (!seenNormalizedLabels.has(trialNorm)) {
            candidate = trial;
            normalizedLabel = trialNorm;
            break;
          }
        } else {
          const nextModel =
            window.model !== null && window.model.trim().length > 0
              ? `${window.model.trim()} #${suffix}`
              : `#${suffix}`;
          const trial = makeStandardWindow(
            candidate.id,
            candidate.kind,
            nextModel,
            candidate.usedPercent,
            candidate.resetsAt,
          );
          const trialWithCost: UsageWindow =
            candidate.cost !== null ? { ...trial, cost: candidate.cost } : trial;
          const trialNorm = computeBbNormalizedWindowLabel(trialWithCost);
          if (!seenNormalizedLabels.has(trialNorm)) {
            candidate = trialWithCost;
            normalizedLabel = trialNorm;
            break;
          }
        }
        suffix += 1;
      }
    }

    seenNormalizedLabels.add(normalizedLabel);
    return candidate;
  });
}

class FetchTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = "FetchTimeoutError";
  }
}

class ResponseTooLargeError extends Error {
  readonly status: number;
  constructor(status: number, maxBytes: number) {
    super(`Response exceeded maximum allowed size of ${maxBytes} bytes`);
    this.name = "ResponseTooLargeError";
    this.status = status;
  }
}

type FetchJsonResult =
  | { kind: "ok"; status: number; json: unknown }
  | { kind: "http_error"; status: number }
  | { kind: "invalid_json"; status: number }
  | { kind: "too_large"; status: number };

async function readResponseTextWithAbort(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> {
  const abortError = () =>
    signal.reason instanceof Error
      ? signal.reason
      : new Error("Request aborted");

  if (signal.aborted) {
    void response.body?.cancel(signal.reason).catch(() => {});
    throw abortError();
  }

  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader.trim());
    if (
      Number.isInteger(declaredLength) &&
      declaredLength > maxBytes
    ) {
      void response.body?.cancel().catch(() => {});
      throw new ResponseTooLargeError(response.status, maxBytes);
    }
  }

  const body = response.body;
  if (!body) {
    let rejectPending: ((error: unknown) => void) | null = null;
    const onAbort = () => {
      rejectPending?.(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const text = await new Promise<string>((resolve, reject) => {
        rejectPending = reject;
        response.text().then(resolve, reject);
      });
      if (signal.aborted) {
        throw abortError();
      }
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new ResponseTooLargeError(response.status, maxBytes);
      }
      return text;
    } finally {
      rejectPending = null;
      signal.removeEventListener("abort", onAbort);
    }
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let result = "";
  let totalBytes = 0;

  let rejectActiveRead: ((error: unknown) => void) | null = null;
  const onAbort = () => {
    const err = abortError();
    const pendingReject = rejectActiveRead;
    rejectActiveRead = null;
    pendingReject?.(err);
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const readNextChunk = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (signal.aborted) {
      return Promise.reject(abortError());
    }
    return new Promise((resolve, reject) => {
      rejectActiveRead = reject;
      reader.read().then(
        (chunk) => {
          rejectActiveRead = null;
          resolve(chunk);
        },
        (error) => {
          rejectActiveRead = null;
          reject(error);
        },
      );
    });
  };

  try {
    while (true) {
      const chunk = await readNextChunk();
      if (signal.aborted) {
        throw abortError();
      }
      if (chunk.done) {
        break;
      }
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new ResponseTooLargeError(response.status, maxBytes);
      }
      result += decoder.decode(chunk.value, { stream: true });
    }
    if (signal.aborted) {
      throw abortError();
    }
    result += decoder.decode();
    return result;
  } finally {
    rejectActiveRead = null;
    signal.removeEventListener("abort", onAbort);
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
  maxResponseBytes: number,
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
      maxResponseBytes,
    );
    try {
      const json: unknown = JSON.parse(rawText);
      return { kind: "ok", status: response.status, json };
    } catch {
      return { kind: "invalid_json", status: response.status };
    }
  } catch (error) {
    if (error instanceof ResponseTooLargeError) {
      return { kind: "too_large", status: error.status };
    }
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

const KEY_ECHO_MESSAGE =
  "OmniRoute echoed a configured virtual key in its response; the reading is withheld.";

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
  private readonly maxResponseBytes: number;

  constructor(options: OmniRouteAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes =
      options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  async collect(
    target: GatewayKeyTarget,
    options: GatewayCollectOptions,
  ): Promise<GatewayUsageResult> {
    try {
      return await this.collectReading(target, options);
    } catch (error) {
      if (error instanceof InvalidReadingError) {
        return errorResult(
          "OmniRoute returned usage numbers that do not form a valid reading.",
        );
      }
      throw error;
    }
  }

  private async collectReading(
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
        this.maxResponseBytes,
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

    if (statusFetch.kind === "too_large") {
      return errorResult(
        "OmniRoute /v1/me/status response exceeded maximum allowed size.",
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
    // Every configured key, checked locally only: gateway-provided text that
    // carries one of them (even reformatted) is never shown or cached.
    const keys = [target.apiKey, ...(options.knownKeys ?? [])];
    if (gatewayDataContainsKey(status, keys, false)) {
      return errorResult(KEY_ECHO_MESSAGE);
    }
    const expectedProvider = canonicalizeProvider(
      target.gatewayProviderHint ?? target.providerId,
    );
    const primaryAccount = selectPrimaryAccount(status, expectedProvider);
    const matchingStatusAccountCount =
      expectedProvider === "other"
        ? (status.accountQuotas?.length ?? 0)
        : (status.accountQuotas?.filter(
            (account) => canonicalizeProvider(account.provider) === expectedProvider,
          ).length ?? 0);
    const weeklySpend = extractWeeklySpend(status);
    const planLabel = formatPlanLabel(primaryAccount?.plan, weeklySpend, keys);

    let quotaEnrichment: QuotaEnrichmentResult = { kind: "disabled" };
    if (expectedProvider === "claude" || expectedProvider === "codex") {
      quotaEnrichment = await this.fetchQuotaEnrichment(
        target,
        expectedProvider,
        options.signal,
      );
      if (
        quotaEnrichment.kind === "ok" &&
        gatewayDataContainsKey(quotaEnrichment.data, keys)
      ) {
        return errorResult(KEY_ECHO_MESSAGE, planLabel);
      }
    }

    // Use post-fetch timestamp so resetsAt values that elapsed during the HTTP
    // round-trip are normalized to null before being returned or cached.
    const completedNowMs = getNowMs();
    const accountWindows: UsageWindow[] = [];

    if (primaryAccount && primaryAccount.available !== false && primaryAccount.quotas) {
      const effectiveProvider =
        expectedProvider !== "other"
          ? expectedProvider
          : canonicalizeProvider(primaryAccount.provider);
      accountWindows.push(
        ...mapAccountQuotaWindows(
          effectiveProvider,
          primaryAccount.quotas,
          completedNowMs,
        ),
      );
    }

    const primaryAccountContributedWindows = accountWindows.length > 0;
    const windows: UsageWindow[] = [...accountWindows];

    if (quotaEnrichment.kind === "ok") {
      const primaryConnectionId = primaryAccount?.connectionId?.trim() || null;
      windows.push(
        ...extractQuotaEnrichmentWindows(
          quotaEnrichment.data,
          windows,
          completedNowMs,
          matchingStatusAccountCount,
          primaryConnectionId,
        ),
      );
    }

    windows.push(...mapKeyLimits(status.limits, completedNowMs));

    const uniqueWindows = ensureUniqueWindowIdsAndLabels(windows);

    if (uniqueWindows.length === 0) {
      if (primaryAccount && primaryAccount.available === false) {
        const unavailableMessage = sanitizeUnavailableReason(
          primaryAccount.reason,
        );
        const combinedMessage =
          quotaEnrichment.kind === "error"
            ? `${unavailableMessage} (${quotaEnrichment.message})`
            : unavailableMessage;
        return errorResult(combinedMessage, planLabel);
      }
      if (quotaEnrichment.kind === "error") {
        return errorResult(quotaEnrichment.message, planLabel);
      }
      const spendNote =
        weeklySpend !== null
          ? ` Active 7d spend: ${formatWeeklySpend(weeklySpend)}.`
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
      observedAt: resolveObservedAt(
        primaryAccountContributedWindows ? primaryAccount : null,
        completedNowMs,
      ),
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
        this.maxResponseBytes,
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
      if (result.kind === "too_large") {
        return {
          kind: "error",
          message: `OmniRoute /v1/me/quota/${providerSlug} response exceeded maximum allowed size.`,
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
