/**
 * Test gateway for the live checks: a loopback HTTP server that answers like
 * OmniRoute's key-scoped self-service API.
 *
 * Mock mode serves fixtures from tests/fixtures/omniroute/ per API key:
 *
 *   routes = {
 *     "<api key>": {
 *       status: { fixture: "codex-status.json" } | { body: {...} | () => {...} } | { http: 401 } | { raw: "not json" },
 *       quota: { claude: { fixture: "claude-quota.json" }, codex: { http: 404 } },
 *     },
 *   }
 *
 * Unknown keys get 401; unknown paths get 404. Only GET is answered.
 *
 * Proxy mode (`upstream`) forwards OmniRoute's self-service paths to a real
 * gateway origin without following redirects, and only with keys from
 * `secrets`; requests with any other key are refused and listed in `rejected`.
 * With `recordNames` (a Map from key to name), each successful self-service
 * response is also kept in memory, sanitized (tools/recording-sanitizer.mjs),
 * as `recordings` (file name -> { key, url, content }): `<name>-status.json`
 * or `<name>-<provider>-quota.json`; a repeated response must be identical.
 * Nothing is written to disk here. Refused recordings are listed in
 * `recordErrors` (messages name field paths, never values). `settled()`
 * waits for every request in progress; after `stopRecording()` any further
 * recording is an error.
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertPublishable,
  createAliasTable,
  recordingSchema,
  RecordingRefused,
  sanitizeRecording,
} from "./recording-sanitizer.mjs";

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
  // Load before writing the status, so a broken fixture can still answer 500.
  const value =
    typeof reply.body === "function" ? reply.body() : reply.body !== undefined ? reply.body : loadFixture(reply.fixture);
  const body = JSON.stringify(value);
  res.writeHead(reply.code ?? 200, { "content-type": "application/json" });
  res.end(body);
}

/** OmniRoute's key-scoped self-service paths, the only ones the proxy forwards. */
export function isSelfServicePath(path) {
  return path === "/v1/me/status" || /^\/v1\/me\/quota\/[a-z]+$/u.test(path);
}

/** Largest upstream body the proxy reads, the same limit as the adapter's. */
export const MAX_PROXY_BODY_BYTES = 1024 * 1024;

/**
 * `GET <origin><path>` on a direct connection of its own (an explicit
 * http(s).Agent, never global fetch(), which Node routes through HTTP_PROXY
 * with NODE_USE_ENV_PROXY or --use-env-proxy). Never follows a redirect.
 * Resolves to { status, contentType, body }, the body cut off (rejected) past
 * `limit` bytes.
 */
export function directUpstreamGet(origin, path, headers, { limit = MAX_PROXY_BODY_BYTES, timeoutMs = 20_000 } = {}) {
  const url = new URL(path, origin);
  const transport = url.protocol === "https:" ? https : http;
  const agent = new transport.Agent({ keepAlive: false });
  return new Promise((resolve, reject) => {
    // An overall deadline (signal) as well as the socket-inactivity timeout:
    // an upstream that trickles bytes must not hold the request open.
    const signal = AbortSignal.timeout(timeoutMs);
    const req = transport.request(url, { method: "GET", headers, agent, timeout: timeoutMs, signal }, (res) => {
      const chunks = [];
      let total = 0;
      res.on("data", (chunk) => {
        total += chunk.length;
        if (total > limit) {
          req.destroy(new Error("upstream response too large"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 502,
          contentType: res.headers["content-type"] ?? null,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("upstream timed out")));
    req.on("error", reject);
    req.end();
  }).finally(() => agent.destroy());
}

// ---------------------------------------------------------------------------

/**
 * Start the test gateway on 127.0.0.1 (ephemeral port unless `port` is set).
 * Every fixture named in `routes` is loaded up front, so a missing or broken
 * fixture fails before anything else starts. Returns { baseUrl, requests,
 * rejected, served, recordings, recordErrors, recordingAliases, settled,
 * stopRecording, errors, close }: `served` holds the keys whose /v1/me/status
 * succeeded upstream (proxy mode), `errors` any handler failure.
 */
export function startMockOmniRoute({
  routes = {},
  upstream,
  secrets = [],
  port = 0,
  recordNames,
} = {}) {
  for (const route of Object.values(routes)) {
    for (const reply of [route.status, ...Object.values(route.quota ?? {})]) {
      if (reply?.fixture) loadFixture(reply.fixture);
    }
  }
  const requests = [];
  const rejected = [];
  const errors = [];
  const served = new Set();
  const allowedKeys = new Set(secrets);
  const upstreamOrigin = upstream ? new URL(upstream).origin : undefined;
  const recordings = new Map();
  const recordErrors = [];
  // One alias table per run, so a value seen in /status and /quota keeps one alias.
  const recordingAliases = createAliasTable();
  if (recordNames && !upstream) throw new Error("recording needs upstream");
  const forbidden = upstream ? [new URL(upstream).hostname] : [];
  let recording = Boolean(recordNames);
  const pending = new Set();

  const record = (key, url, body) => {
    if (!recording) {
      recordErrors.push(`${url}: a response arrived after the recordings were checked`);
      return;
    }
    try {
      const name = recordNames.get(key);
      if (!name) throw new RecordingRefused("no recording name for this key");
      const quota = /^\/v1\/me\/quota\/([a-z]+)$/u.exec(url);
      const file = quota ? `${name}-${quota[1]}-quota.json` : `${name}-status.json`;
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        // Never the parser's message: it quotes part of the response.
        throw new RecordingRefused("the response is not valid JSON");
      }
      const sanitized = sanitizeRecording(parsed, {
        secrets,
        schema: recordingSchema(url),
        aliases: recordingAliases,
        forbidden,
      });
      const content = JSON.stringify(sanitized, null, 2) + "\n";
      // The exact bytes that will be written, checked once more.
      assertPublishable(content, secrets, forbidden);
      const earlier = recordings.get(file);
      if (earlier) {
        // A key shared by two providers is read twice: both readings must
        // come from the same response, or the replay could not match both.
        if (earlier.content !== content) {
          throw new RecordingRefused("two responses for one key differ; run again");
        }
        return;
      }
      recordings.set(file, { key, url, content });
    } catch (error) {
      // Only the sanitizer's own messages (field paths, never values).
      const message = error instanceof RecordingRefused ? error.message : "the recording failed";
      recordErrors.push(`${url}: ${message}`);
    }
  };

  const handle = async (req, res) => {
    const url = req.url ?? "/";
    const key = bearer(req);
    requests.push({ method: req.method, url });

    if (recordNames && !recording) {
      // The recordings are being checked: nothing more reaches the gateway,
      // and the run fails.
      recordErrors.push(`${url}: a request arrived after the recordings were checked`);
      respond(res, { http: 503 });
      return;
    }

    if (req.method !== "GET") {
      respond(res, { http: 405 });
      return;
    }

    if (upstream) {
      // Forward only OmniRoute's self-service paths, built on the configured
      // origin (never resolved from the request), and only with known keys.
      if (!isSelfServicePath(url)) {
        respond(res, { http: 404 });
        return;
      }
      if (!key || !allowedKeys.has(key)) {
        rejected.push(`${url}: request carried a key that is not in the keys file`);
        respond(res, { http: 401 });
        return;
      }
      let upstreamRes;
      try {
        // Direct, and never following a redirect with the key: a redirect is
        // reported to the plugin as is.
        upstreamRes = await directUpstreamGet(upstreamOrigin, url, {
          authorization: `Bearer ${key}`,
          accept: "application/json",
        });
      } catch {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "upstream unavailable" }));
        return;
      }
      res.writeHead(upstreamRes.status, { "content-type": upstreamRes.contentType ?? "application/json" });
      res.end(upstreamRes.body);
      // Any 2xx counts as success, as in the adapter.
      const ok = upstreamRes.status >= 200 && upstreamRes.status < 300;
      if (url === "/v1/me/status" && ok) served.add(key);
      if (recordNames && ok && recordingSchema(url)) record(key, url, upstreamRes.body);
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
  };

  const server = http.createServer((req, res) => {
    const done = handle(req, res);
    pending.add(done);
    done.finally(() => pending.delete(done)).catch(() => {});
    done.catch((error) => {
      // Surface the failure to the run instead of escaping the handler.
      errors.push(error instanceof Error ? error.message : String(error));
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "test gateway failure" }));
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        rejected,
        served,
        recordings,
        recordErrors,
        recordingAliases,
        settled: async () => {
          while (pending.size > 0) await Promise.allSettled([...pending]);
        },
        stopRecording: () => {
          recording = false;
        },
        errors,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}
