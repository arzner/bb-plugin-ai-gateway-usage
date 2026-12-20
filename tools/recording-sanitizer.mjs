/**
 * Sanitizer for recordings of real OmniRoute responses (`npm run livecheck:bb
 * -- --gateway … --keys-file … --record <dir>`), the starting point for new
 * fixtures in tests/fixtures/omniroute/.
 *
 * Each endpoint has a schema that mirrors src/adapters/omniroute-schemas.ts
 * (tests/recording-sanitizer.test.ts keeps them in step). Fields the schema
 * does not list are dropped. Per field:
 *
 * - numbers, booleans, and ISO timestamps are kept where the schema expects
 *   them, and dropped when they have another type;
 * - enum fields keep only explicitly listed public values; anything else
 *   becomes an alias;
 * - identifiers and free text of any type (including numbers) become aliases;
 * - quota window names and model window labels keep only the public names the
 *   adapter maps; anything else becomes an alias.
 *
 * One alias table per run: a value seen in /v1/me/status and in
 * /v1/me/quota/<provider> gets the same alias in both, so they replay the same
 * way. Aliases are short words with a number (`pool-1`), chosen so that they
 * never contain a word the adapter reads meaning from (`session`, `5h`, `week`,
 * `day`, `spark`, `reserve`, …).
 */
import { containsKey } from "./livecheck-scenarios.mjs";

const NUM = { kind: "num" };
const BOOL = { kind: "bool" };
const TIME = { kind: "time" };
/** A value kept only when it matches; anything else becomes `<prefix>-N`. */
const oneOf = (pattern, prefix = "value") => ({ kind: "enum", pattern, prefix });
/** Identifiers and free text of any type: replaced by `<prefix>-N` (a number stays a number). */
const alias = (prefix) => ({ kind: "alias", prefix });
const obj = (fields) => ({ kind: "object", fields });
const arr = (item) => ({ kind: "array", item });
/** An object keyed by quota window names, each value following `item`. */
const windowMap = (item) => ({ kind: "windows", item });

/** Public model families with a single-digit version; no free numeric suffix. */
const MODEL =
  "(?:claude-)?(?:opus|sonnet|haiku)(?:-\\d(?:[.-]\\d)?)?(?:-thinking)?" +
  "|gemini-\\d(?:\\.\\d)?-(?:pro|flash)(?:-(?:high|low|image|lite))?" +
  "|gpt-\\d(?:\\.\\d)?(?:-codex)?(?:-(?:mini|max|spark))?" +
  "|spark|reserve|code review|gemini|claude/gpt";
const PERIOD = "(?:session|weekly)";
const SPAN = "(?:5h|7d)";

/** Exactly the quota window names the adapter maps; anything else becomes `window-N`. */
export const KNOWN_WINDOW = new RegExp(
  "^(?:" +
    [
      `${PERIOD}|${SPAN}|${PERIOD} \\(${SPAN}\\)`,
      `${PERIOD} (?:${MODEL})(?: \\(${SPAN}\\))?`,
      "gemini_session|gemini_weekly|claude_gpt_session|claude_gpt_weekly",
      "code_review|code_review_weekly|code_review_session|code_review_5h",
      "(?:spark|reserve)_(?:session|weekly|5h|7d)",
      "claude-(?:opus|sonnet|haiku)(?:-\\d(?:[.-]\\d)?)?(?:-thinking)?",
      `${MODEL}`,
    ].join("|") +
    ")$",
  "u",
);

/** Model window labels and ids such as "weekly sonnet (7d)". */
export const KNOWN_WINDOW_LABEL = new RegExp(
  `^(?:${PERIOD}|${SPAN}|${PERIOD} \\(${SPAN}\\)|${PERIOD} (?:${MODEL})(?: \\(${SPAN}\\))?|(?:${MODEL}))$`,
  "u",
);

const PROVIDER = oneOf(
  /^(?:codex|openai|openai-codex|claude|anthropic|claude-code|agy|antigravity|acp-antigravity|google-antigravity)$/u,
  "provider",
);
/** Public subscription plan names; a customer's own plan name becomes `plan-N`. */
const PLAN = oneOf(
  /^(?:default_)?(?:claude_|codex_|openai_|agy_)?(?:free|go|plus|pro|prolite|max|max_5x|max_20x|ultra|team|business|enterprise|education|edu)$/iu,
  "plan",
);
const METRIC = oneOf(/^(?:usd|tokens|requests)$/u, "metric");
const TOKEN_METRIC = oneOf(/^(?:input|output|total|cacheRead|cacheCreation|reasoning)$/u, "metric");
const LIMIT_WINDOW = oneOf(/^(?:minute|hourly|daily|weekly|monthly)$/u, "period");
const SOURCE = oneOf(/^(?:budget|key_quota|token_limit|usage_limit)$/u, "source");
const SCOPE_TYPE = oneOf(/^(?:global|key|model|provider|connection)$/u, "scope");
const COST_PERIOD = oneOf(/^(?:daily|weekly|monthly)$/u, "period");
const CURRENCY = oneOf(/^USD$/u, "currency");
const REASON = oneOf(
  /^(?:connection_lookup_failed|not_supported|fetch_failed|not_available|store_unavailable|percent_attribution_unavailable|window_not_reported)$/u,
  "reason",
);
const UNIT = oneOf(/^(?:percent|usd|tokens|requests)$/u, "unit");
const SHARE_STATUS = oneOf(/^(?:active|idle|exhausted|exceeded|paused|unavailable)$/u, "status");
const MODEL_WINDOW_SPAN = oneOf(/^(?:5h|7d|1d|session|weekly|daily)$/u, "span");
const MODEL_WINDOW_KIND = oneOf(/^(?:five-hour|daily|weekly|custom|session)$/u, "kind");
/** Pool dimension names the adapter reads the share period from. */
const DIMENSION = oneOf(
  /^(?:5h|7d|1d|session|weekly|daily|five-hour|five_hour|share_5h|share_7d|share_1d)$/u,
  "dim",
);
const WINDOW_LABEL = { kind: "windowLabel" };

const TOKENS = obj({ input: NUM, output: NUM, cacheRead: NUM, cacheCreation: NUM, reasoning: NUM, total: NUM });
const PERIOD_USAGE = obj({
  periodStartAt: TIME,
  resetAt: TIME,
  costUsd: NUM,
  listPriceUsd: NUM,
  requests: NUM,
  unpricedRequests: NUM,
  tokens: TOKENS,
});
const QUOTA_ENTRY = obj({ usedPercentage: NUM, remainingPercentage: NUM, used: NUM, total: NUM, resetAt: TIME });

export const STATUS_SCHEMA = obj({
  apiKey: obj({ id: alias("key"), name: alias("key") }),
  usage: obj({
    cost: obj({
      period: COST_PERIOD,
      currency: CURRENCY,
      usedUsd: NUM,
      limitUsd: NUM,
      remainingUsd: NUM,
      usedPercent: NUM,
      resetAt: TIME,
      listPriceUsd: NUM,
    }),
    daily: PERIOD_USAGE,
    weekly: PERIOD_USAGE,
  }),
  limits: arr(
    obj({
      id: alias("limit"),
      source: SOURCE,
      metric: METRIC,
      tokenMetric: TOKEN_METRIC,
      scope: obj({ type: SCOPE_TYPE, value: alias("scope") }),
      window: LIMIT_WINDOW,
      limit: NUM,
      used: NUM,
      utilization: NUM,
      exceeded: BOOL,
      resetAt: TIME,
    }),
  ),
  accountQuotas: arr(
    obj({
      provider: PROVIDER,
      connectionId: alias("conn"),
      label: alias("account"),
      available: BOOL,
      reason: REASON,
      stale: BOOL,
      fetchedAt: TIME,
      plan: PLAN,
      quotas: windowMap(QUOTA_ENTRY),
    }),
  ),
});

export const QUOTA_SCHEMA = obj({
  pools: arr(
    obj({
      id: alias("pool"),
      ref: alias("pool"),
      name: alias("pool"),
      weight: NUM,
      cap: obj({ unit: UNIT, value: NUM }),
      accounts: arr(
        obj({
          connectionId: alias("conn"),
          provider: PROVIDER,
          slot: alias("slot"),
          label: alias("account"),
          modelWindows: obj({
            windows: arr(
              obj({
                id: WINDOW_LABEL,
                label: WINDOW_LABEL,
                usedPercent: NUM,
                resetAt: TIME,
                window: MODEL_WINDOW_SPAN,
                kind: MODEL_WINDOW_KIND,
              }),
            ),
          }),
          dimensions: arr(
            obj({
              id: DIMENSION,
              key: DIMENSION,
              name: DIMENSION,
              label: DIMENSION,
              window: MODEL_WINDOW_SPAN,
              unit: UNIT,
              account: obj({ usedPercent: NUM, resetAt: TIME }),
              yourShare: obj({ status: SHARE_STATUS, fairShare: NUM, consumed: NUM, remaining: NUM }),
            }),
          ),
        }),
      ),
    }),
  ),
});

/** The recording schema for an OmniRoute path, or null when it is not recorded. */
export function recordingSchema(path) {
  if (path === "/v1/me/status") return STATUS_SCHEMA;
  if (/^\/v1\/me\/quota\/[a-z]+$/u.test(path)) return QUOTA_SCHEMA;
  return null;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const EMAIL = /[^\s"@]+@[^\s"@]+\.[^\s"@]+/u;
const TOKEN_LIKE = /\b(?:sk|pk|rk|key)[-_][A-Za-z0-9_-]{8,}/iu;

/**
 * A new alias table for one run. `alias(raw, prefix)` gives every distinct raw
 * value (by type and content) one alias: `<prefix>-N` for strings and other
 * types, the next free number for numbers.
 */
export function createAliasTable() {
  const table = new Map();
  let nextNumber = 1;
  const counters = new Map();
  return {
    alias(raw, prefix) {
      const id = `${typeof raw}:${JSON.stringify(raw)}`;
      if (!table.has(id)) {
        if (typeof raw === "number") {
          table.set(id, nextNumber++);
        } else {
          const n = (counters.get(prefix) ?? 0) + 1;
          counters.set(prefix, n);
          table.set(id, `${prefix}-${n}`);
        }
      }
      return table.get(id);
    },
    get size() {
      return table.size;
    },
  };
}

/**
 * Sanitize one gateway response for a recording, following `schema`.
 * Throws when the result still contains one of `secrets` (verbatim or
 * reformatted), one of `forbidden` (for example the gateway's host name), an
 * e-mail address, or a token-like string.
 */
export function sanitizeRecording(value, { secrets, schema = STATUS_SCHEMA, aliases = createAliasTable(), forbidden = [] }) {
  const DROP = Symbol("drop");
  const walk = (node, spec) => {
    if (node === null) return null;
    switch (spec.kind) {
      case "num":
        return typeof node === "number" && Number.isFinite(node) ? node : DROP;
      case "bool":
        return typeof node === "boolean" ? node : DROP;
      case "time":
        return typeof node === "string" && ISO_TIME.test(node) ? node : DROP;
      case "enum":
        return typeof node === "string" && spec.pattern.test(node) ? node : aliases.alias(node, spec.prefix);
      case "alias":
        return aliases.alias(node, spec.prefix);
      case "windowLabel":
        return typeof node === "string" && KNOWN_WINDOW_LABEL.test(node) ? node : aliases.alias(node, "window");
      case "array":
        return Array.isArray(node) ? node.map((item) => walk(item, spec.item)).filter((v) => v !== DROP) : DROP;
      case "object": {
        if (typeof node !== "object" || Array.isArray(node)) return DROP;
        const out = {};
        for (const [key, fieldSpec] of Object.entries(spec.fields)) {
          if (!Object.hasOwn(node, key)) continue;
          const v = walk(node[key], fieldSpec);
          if (v !== DROP) out[key] = v;
        }
        return out;
      }
      case "windows": {
        if (typeof node !== "object" || Array.isArray(node)) return DROP;
        const out = {};
        for (const [key, v] of Object.entries(node)) {
          const name = KNOWN_WINDOW.test(key) ? key : aliases.alias(key, "window");
          const walked = walk(v, spec.item);
          if (walked !== DROP) out[name] = walked;
        }
        return out;
      }
      default:
        return DROP;
    }
  };
  const result = walk(value, schema);
  const sanitized = result === DROP ? {} : result;
  assertPublishable(JSON.stringify(sanitized), secrets, forbidden);
  return sanitized;
}

/** Throws when `text` is not safe to publish as a fixture. */
export function assertPublishable(text, secrets, forbidden = []) {
  if (containsKey(text, secrets)) throw new Error("recording still contains a key");
  const lower = text.toLowerCase();
  if (forbidden.some((value) => value.length > 0 && lower.includes(value.toLowerCase()))) {
    throw new Error("recording still contains the gateway's host name");
  }
  if (EMAIL.test(text) || TOKEN_LIKE.test(text)) {
    throw new Error("recording still contains an e-mail address or a token-like string");
  }
}
