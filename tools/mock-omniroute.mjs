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
 * Proxy mode (`upstream`) forwards OmniRoute's self-service paths to a real
 * gateway origin without following redirects, and only with keys from
 * `secrets`; requests with any other key are refused and listed in `rejected`.
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
  const body = JSON.stringify(loadFixture(reply.fixture));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(body);
}

/** OmniRoute's key-scoped self-service paths, the only ones the proxy forwards. */
export function isSelfServicePath(path) {
  return path === "/v1/me/status" || /^\/v1\/me\/quota\/[a-z]+$/u.test(path);
}

/** Largest upstream body the proxy reads, the same limit as the adapter's. */
export const MAX_PROXY_BODY_BYTES = 1024 * 1024;

/** Read a response body, cancelling the stream once it exceeds `limit` bytes. */
async function readLimited(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new Error("upstream response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// ---------------------------------------------------------------------------

/**
 * Start the test gateway on 127.0.0.1 (ephemeral port unless `port` is set).
 * Every fixture named in `routes` is loaded up front, so a missing or broken
 * fixture fails before anything else starts. Returns { baseUrl, requests,
 * rejected, served, errors, close }: `served` holds the keys whose
 * /v1/me/status succeeded upstream (proxy mode), `errors` any handler failure.
 */
export function startMockOmniRoute({ routes = {}, upstream, secrets = [], port = 0 } = {}) {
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

  const handle = async (req, res) => {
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
      let body;
      try {
        upstreamRes = await fetch(`${upstreamOrigin}${url}`, {
          headers: { authorization: `Bearer ${key}`, accept: "application/json" },
          // Never follow a redirect with the key: report it to the plugin as is.
          redirect: "manual",
          signal: AbortSignal.timeout(20_000),
        });
        body = await readLimited(upstreamRes, MAX_PROXY_BODY_BYTES);
      } catch {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "upstream unavailable" }));
        return;
      }
      res.writeHead(upstreamRes.status, {
        "content-type": upstreamRes.headers.get("content-type") ?? "application/json",
      });
      res.end(body);
      if (url === "/v1/me/status" && upstreamRes.status === 200) served.add(key);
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
    handle(req, res).catch((error) => {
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
