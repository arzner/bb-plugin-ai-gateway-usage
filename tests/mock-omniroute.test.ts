import { createServer, type Server } from "node:http";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM tool module without type declarations
import { isSelfServicePath, loadFixture, startMockOmniRoute } from "../tools/mock-omniroute.mjs";
// @ts-expect-error -- plain ESM tool module without type declarations
import { containsKey, redactKeys } from "../tools/livecheck-scenarios.mjs";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe("test gateway fixtures", () => {
  it("fills fixture timestamps relative to now", () => {
    const now = Date.parse("2026-12-20T00:00:00.000Z");
    const fixture = loadFixture("codex-status.json", now);
    expect(Date.parse(fixture.accountQuotas[0].quotas.weekly.resetAt)).toBeGreaterThan(now);
    expect(JSON.stringify(fixture)).not.toContain("${");
  });
});

describe("real-gateway proxy", () => {
  it("forwards only self-service paths, only known keys, and never follows redirects", async () => {
    const seen: string[] = [];
    const upstream = createServer((req, res) => {
      seen.push(`${req.url} ${req.headers.authorization}`);
      if (req.url === "/v1/me/quota/codex") {
        res.writeHead(302, { location: "http://127.0.0.1:9/elsewhere" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const proxy = await startMockOmniRoute({ upstream: await listen(upstream), secrets: ["sk-known-key-0001"] });
    try {
      const get = (path: string, key: string) =>
        fetch(`${proxy.baseUrl}${path}`, { headers: { authorization: `Bearer ${key}` }, redirect: "manual" });

      expect((await get("/v1/me/status", "sk-known-key-0001")).status).toBe(200);
      expect((await get("/v1/me/quota/codex", "sk-known-key-0001")).status).toBe(302);
      expect((await get("/v1/admin/keys", "sk-known-key-0001")).status).toBe(404);
      expect((await get("/v1/me/status", "sk-other-key-0002")).status).toBe(401);

      expect(seen).toEqual([
        "/v1/me/status Bearer sk-known-key-0001",
        "/v1/me/quota/codex Bearer sk-known-key-0001",
      ]);
      expect(proxy.rejected).toHaveLength(1);
      expect(proxy.rejected[0]).not.toContain("sk-other");
    } finally {
      await proxy.close();
      await new Promise<void>((done) => upstream.close(() => done()));
    }
  });

  it("records which keys read /v1/me/status and caps the body size", async () => {
    const big = "x".repeat(1024 * 1024 + 10);
    const upstream = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(req.url === "/v1/me/quota/codex" ? big : "{}");
    });
    const proxy = await startMockOmniRoute({
      upstream: await listen(upstream),
      secrets: ["sk-key-a-00000001", "sk-key-b-00000002"],
    });
    try {
      const get = (path: string, key: string) =>
        fetch(`${proxy.baseUrl}${path}`, { headers: { authorization: `Bearer ${key}` } });
      await (await get("/v1/me/status", "sk-key-a-00000001")).text();
      await (await get("/v1/me/quota/codex", "sk-key-b-00000002")).text();
      expect([...proxy.served]).toEqual(["sk-key-a-00000001"]);
      expect((await get("/v1/me/quota/codex", "sk-key-a-00000001")).status).toBe(502);
    } finally {
      await proxy.close();
      await new Promise<void>((done) => upstream.close(() => done()));
    }
  });

  it("fails up front when a route names a missing fixture", () => {
    expect(() =>
      startMockOmniRoute({ routes: { "sk-x-00000001": { status: { fixture: "missing.json" } } } }),
    ).toThrow(/ENOENT/u);
  });

  it("recognizes exactly the self-service paths", () => {
    expect(isSelfServicePath("/v1/me/status")).toBe(true);
    expect(isSelfServicePath("/v1/me/quota/claude")).toBe(true);
    expect(isSelfServicePath("/v1/me/status?x=1")).toBe(false);
    expect(isSelfServicePath("//evil.example/v1/me/status")).toBe(false);
  });
});

describe("live check key detection", () => {
  it("finds keys the plugin reformatted and withholds such text", () => {
    const key = "sk-livecheck-codex-0001";
    expect(containsKey("plan: Sk Livecheck Codex 0001", [key])).toBe(true);
    expect(redactKeys(`token ${key}`, [key])).toBe("token <redacted key>");
    expect(redactKeys("Sk Livecheck Codex 0001", [key])).toMatch(/withheld/u);
    expect(containsKey("Codex (OmniRoute) 32%", [key])).toBe(false);
    expect(containsKey("ordinary text", ["----"])).toBe(false);
  });
});
