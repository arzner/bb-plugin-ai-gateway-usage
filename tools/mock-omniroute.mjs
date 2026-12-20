/**
 * Test gateway for the live checks: a loopback HTTP server that answers like
 * OmniRoute's key-scoped self-service API.
 *
 * Mock mode serves fixtures from tests/fixtures/omniroute/ per API key:
 *
 *   routes = {
 *     "<api key>": {
 *       status: { fixture: "codex-status.json" } | { http: 401 } | { raw: "not json" },
 *       quota: { claude: { fixture: "claude-quota.json" }, codex: { http: 404 } },
 *     },
 *   }
 *
 * Unknown keys get 401; unknown paths get 404. Only GET is answered.
 *
 * Proxy mode (`upstream`) forwards every request to a real gateway without
 * following redirects and, with `recordDir`, writes a sanitized copy of each
 * successful JSON response there (see `sanitizeRecording`). Write failures and
 * refused recordings are collected in `recordErrors`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { containsKey } from "./livecheck-scenarios.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURE_DIR = join(ROOT, "tests", "fixtures", "omniroute");

/** Load a fixture and fill in timestamps relative to `nowMs`. */
export function loadFixture(name, nowMs = Date.now()) {
  const text = readFileSync(join(FIXTURE_DIR, name), "utf8")
    .replaceAll("${FUTURE_5H}", new Date(nowMs + 4 * 3600_000).toISOString())
    .replaceAll("${FUTURE_7D}", new Date(nowMs + 5 * 86400_000).toISOString())
    .replaceAll("${PAST}", new Date(nowMs - 3600_000).toISOString());
  return JSON.parse(text);
}

function bearer(req) {
  const auth = req.headers.authorization ?? "";
  return auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
}

function respond(res, reply) {
  if (reply.http) {
    res.writeHead(reply.http, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `HTTP ${reply.http}` }));
    return;
  }
  if (reply.raw !== undefined) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(reply.raw);
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(loadFixture(reply.fixture)));
}

// ---------------------------------------------------------------------------
// Recorder sanitization: a schema per endpoint, unknown fields dropped
// ---------------------------------------------------------------------------

const NUM = { kind: "num" };
const BOOL = { kind: "bool" };
const TIME = { kind: "time" };
/** A value kept only when it is in the given list of known values; else aliased. */
const oneOf = (pattern) => ({ kind: "enum", pattern });
const PROVIDER = oneOf(/^(?:codex|openai|claude|anthropic|agy|antigravity|gemini|google)$/u);
/** Public subscription plan names; a customer's own plan name becomes an alias. */
const PLAN = oneOf(
  /^(?:default_)?(?:claude_|codex_|openai_)?(?:free|go|plus|pro|prolite|max|max_5x|max_20x|ultra|team|business|enterprise|education|edu)$/iu,
);
const METRIC = oneOf(/^(?:usd|tokens|requests)$/u);
const TOKEN_METRIC = oneOf(/^(?:input|output|total|cacheRead|cacheCreation|reasoning)$/u);
const WINDOW = oneOf(/^(?:minute|hourly|daily|weekly|monthly|1h|5h|1d|7d|30d)$/u);
const SOURCE = oneOf(/^(?:budget|policy|key|limit)$/u);
const UNIT = oneOf(/^(?:percent|usd|tokens|requests)$/u);
const SHARE_STATUS = oneOf(/^(?:active|idle|exhausted|exceeded|paused)$/u);
const CURRENCY = oneOf(/^USD$/u);
const SCOPE_TYPE = oneOf(/^(?:global|key|user|team|project|model)$/u);
const WINDOW_KIND = oneOf(/^(?:five-hour|daily|weekly|custom|session)$/u);
/** Identifiers and free text of any type: replaced by a stable alias. */
const ALIAS = { kind: "alias" };
/** Model window labels such as "weekly sonnet (7d)". */
const WINDOW_LABEL = { kind: "windowLabel" };
const obj = (fields) => ({ kind: "object", fields });
const arr = (item) => ({ kind: "array", item });
/** An object keyed by quota window names, each value following `item`. */
const windows = (item) => ({ kind: "windows", item });

const TOKENS = obj({ input: NUM, output: NUM, cacheRead: NUM, cacheCreation: NUM, reasoning: NUM, total: NUM });
const PERIOD = obj({
  periodStartAt: TIME, resetAt: TIME, costUsd: NUM, listPriceUsd: NUM,
  requests: NUM, unpricedRequests: NUM, tokens: TOKENS,
});
const STATUS_SCHEMA = obj({
  apiKey: obj({ id: ALIAS, name: ALIAS }),
  usage: obj({
    cost: obj({
      period: WINDOW, currency: CURRENCY, usedUsd: NUM, limitUsd: NUM, remainingUsd: NUM,
      usedPercent: NUM, resetAt: TIME, listPriceUsd: NUM,
    }),
    daily: PERIOD,
    weekly: PERIOD,
  }),
  limits: arr(obj({
    id: ALIAS, source: SOURCE, metric: METRIC, tokenMetric: TOKEN_METRIC,
    scope: obj({ type: SCOPE_TYPE, value: ALIAS }),
    window: WINDOW, limit: NUM, used: NUM, utilization: NUM, exceeded: BOOL, resetAt: TIME,
  })),
  accountQuotas: arr(obj({
    provider: PROVIDER, connectionId: ALIAS, label: ALIAS, available: BOOL, reason: ALIAS,
    stale: BOOL, fetchedAt: TIME, plan: PLAN,
    quotas: windows(obj({ usedPercentage: NUM, remainingPercentage: NUM, used: NUM, total: NUM, resetAt: TIME })),
  })),
});
const QUOTA_SCHEMA = obj({
  provider: PROVIDER,
  pools: arr(obj({
    id: ALIAS, ref: ALIAS, name: ALIAS, weight: NUM,
    cap: obj({ unit: UNIT, value: NUM }),
    accounts: arr(obj({
      connectionId: ALIAS, provider: PROVIDER, slot: ALIAS, label: ALIAS,
      modelWindows: obj({
        windows: arr(obj({ id: ALIAS, label: WINDOW_LABEL, usedPercent: NUM, resetAt: TIME, window: WINDOW, kind: WINDOW_KIND })),
      }),
      dimensions: arr(obj({
        id: ALIAS, key: ALIAS, name: ALIAS, label: ALIAS, window: WINDOW, unit: UNIT,
        account: obj({ usedPercent: NUM, resetAt: TIME }),
        yourShare: obj({ status: SHARE_STATUS, fairShare: NUM, consumed: NUM, remaining: NUM }),
      })),
    })),
  })),
});

/** The recording schema for an OmniRoute path, or null when it is not recorded. */
export function recordingSchema(path) {
  if (path === "/v1/me/status") return STATUS_SCHEMA;
  if (/^\/v1\/me\/quota\/[a-z]+$/u.test(path)) return QUOTA_SCHEMA;
  return null;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
/** Public model families with an optional version, e.g. "sonnet-4.5"; no free suffix. */
const MODEL = "(?:claude-)?(?:opus|sonnet|haiku)(?:-\\d+(?:\\.\\d+)?)?|spark";
/** Exactly the quota window names the adapter maps; anything else becomes `window-N`. */
const KNOWN_WINDOW = new RegExp(
  "^(?:session|weekly|session \\(5h\\)|weekly \\(7d\\)|5h|7d" +
    "|gemini_session|gemini_weekly|claude_gpt_session|claude_gpt_weekly" +
    "|code_review|code_review_weekly|code_review_session|code_review_5h" +
    `|${MODEL})$`,
  "u",
);
/** Model window labels such as "weekly sonnet (7d)". */
const KNOWN_WINDOW_LABEL = new RegExp(`^(?:session|weekly) (?:${MODEL}) \\((?:5h|7d)\\)$`, "u");
const EMAIL = /[^\s"@]+@[^\s"@]+\.[^\s"@]+/u;
const TOKEN_LIKE = /\b(?:sk|pk|rk|key)[-_][A-Za-z0-9_-]{8,}/u;

/**
 * Sanitize a gateway response for a recording, following the endpoint's
 * schema: unknown fields are dropped, numbers/booleans/timestamps are kept
 * only where the schema expects them, short enum values are kept, and every
 * identifier or free-text field (of any type) becomes a stable alias. Quota
 * window names outside the known set become `window-N`. Throws when the result
 * still contains a known key, an e-mail address, or a token-like string.
 */
export function sanitizeRecording(value, secrets, schema = STATUS_SCHEMA, aliases = new Map()) {
  const alias = (raw, prefix) => {
    const id = `${prefix}:${JSON.stringify(raw)}`;
    if (!aliases.has(id)) aliases.set(id, `${prefix}-${aliases.size + 1}`);
    return aliases.get(id);
  };
  const DROP = Symbol("drop");
  const walk = (node, spec) => {
    if (node === null) return null;
    switch (spec.kind) {
      case "num":
        return typeof node === "number" ? node : DROP;
      case "bool":
        return typeof node === "boolean" ? node : DROP;
      case "time":
        return typeof node === "string" && ISO_TIME.test(node) ? node : DROP;
      case "enum":
        return typeof node === "string" && spec.pattern.test(node) ? node : alias(node, "redacted");
      case "alias":
        return alias(node, "redacted");
      case "windowLabel":
        return typeof node === "string" && KNOWN_WINDOW_LABEL.test(node) ? node : alias(node, "window");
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
          const name = KNOWN_WINDOW.test(key) ? key : alias(key, "window");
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
  const text = JSON.stringify(sanitized);
  if (containsKey(text, secrets)) throw new Error("recording still contains a key");
  if (EMAIL.test(text) || TOKEN_LIKE.test(text)) {
    throw new Error("recording still contains an e-mail address or a token-like string");
  }
  return sanitized;
}

// ---------------------------------------------------------------------------

/**
 * Start the test gateway on 127.0.0.1 (ephemeral port unless `port` is set).
 * Returns { baseUrl, requests, recorded, recordErrors, close }.
 */
export function startMockOmniRoute({ routes = {}, upstream, recordDir, secrets = [], port = 0 } = {}) {
  const requests = [];
  const recorded = [];
  const recordErrors = [];
  const keyAlias = new Map([...new Set(secrets)].map((secret, index) => [secret, `key${index + 1}`]));
  // One alias table per run, so an id seen in /status and /quota keeps one alias.
  const recordingAliases = new Map();
  const upstreamOrigin = upstream ? new URL(upstream).origin : undefined;

  const record = (key, url, body) => {
    try {
      const who = keyAlias.get(key);
      if (!who) throw new Error("request carried a key that is not in the keys file");
      const sanitized = sanitizeRecording(JSON.parse(body), secrets, recordingSchema(url), recordingAliases);
      const content = JSON.stringify(sanitized, null, 2) + "\n";
      // Final check on exactly what goes to disk.
      if (containsKey(content, secrets)) throw new Error("recording still contains a key");
      const name = `${who}${url.replace(/[^A-Za-z0-9]+/gu, "-")}.json`;
      mkdirSync(recordDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(recordDir, name), content, { mode: 0o600 });
      recorded.push({ key: who, url, file: name });
    } catch (error) {
      recordErrors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    const key = bearer(req);
    requests.push({ method: req.method, url });

    if (req.method !== "GET") {
      respond(res, { http: 405 });
      return;
    }

    if (upstream) {
      // Forward only OmniRoute's self-service paths, built on the configured
      // origin (never resolved from the request), and only with known keys.
      if (!recordingSchema(url)) {
        respond(res, { http: 404 });
        return;
      }
      if (!key || !keyAlias.has(key)) {
        recordErrors.push(`${url}: request carried a key that is not in the keys file`);
        respond(res, { http: 401 });
        return;
      }
      let upstreamRes;
      let body;
      try {
        upstreamRes = await fetch(`${upstreamOrigin}${url}`, {
          headers: { authorization: `Bearer ${key}`, accept: "application/json" },
          // Never follow a redirect with the key: report it to the plugin as is.
          redirect: "manual",
          signal: AbortSignal.timeout(20_000),
        });
        body = await upstreamRes.text();
      } catch {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "upstream unavailable" }));
        return;
      }
      res.writeHead(upstreamRes.status, {
        "content-type": upstreamRes.headers.get("content-type") ?? "application/json",
      });
      res.end(body);
      if (recordDir && upstreamRes.status === 200) record(key, url, body);
      return;
    }

    const route = key ? routes[key] : undefined;
    if (!route) {
      respond(res, { http: 401 });
      return;
    }
    if (url === "/v1/me/status") {
      respond(res, route.status);
      return;
    }
    const quota = /^\/v1\/me\/quota\/([a-z]+)$/u.exec(url);
    if (quota && route.quota?.[quota[1]]) {
      respond(res, route.quota[quota[1]]);
      return;
    }
    respond(res, { http: 404 });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        recorded,
        recordErrors,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}
