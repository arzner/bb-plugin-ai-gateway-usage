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
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(loadFixture(reply.fixture)));
}

/** OmniRoute's key-scoped self-service paths, the only ones the proxy forwards. */
export function isSelfServicePath(path) {
  return path === "/v1/me/status" || /^\/v1\/me\/quota\/[a-z]+$/u.test(path);
}

// ---------------------------------------------------------------------------

/**
 * Start the test gateway on 127.0.0.1 (ephemeral port unless `port` is set).
 * Returns { baseUrl, requests, rejected, close }.
 */
export function startMockOmniRoute({ routes = {}, upstream, secrets = [], port = 0 } = {}) {
  const requests = [];
  const rejected = [];
  const allowedKeys = new Set(secrets);
  const upstreamOrigin = upstream ? new URL(upstream).origin : undefined;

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
        rejected,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}
