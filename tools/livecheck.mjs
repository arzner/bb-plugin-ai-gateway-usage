import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const FUTURE_5H = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
const FUTURE_7D = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
const PAST_ISO = new Date(Date.now() - 60 * 60 * 1000).toISOString();

const KEYS = {
  codex: "sk-livecheck-codex-0001",
  claude: "sk-livecheck-claude-0002",
  antigravity: "sk-livecheck-agy-0003",
};

function startMockOmniRouteServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? "";
    const url = req.url ?? "/";
    requests.push({ method: req.method, url, auth });

    const sendJson = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method !== "GET") {
      sendJson(405, { error: "Method not allowed" });
      return;
    }

    if (url === "/v1/me/status") {
      if (auth === `Bearer ${KEYS.codex}`) {
        sendJson(200, {
          apiKey: { id: "key-codex", name: "codex-livecheck" },
          usage: {
            weekly: { listPriceUsd: 0.26, costUsd: 0.26 },
          },
          limits: [
            {
              source: "budget",
              metric: "usd",
              window: "daily",
              limit: 10,
              used: 0.26,
              utilization: 0.026,
              exceeded: false,
              resetAt: FUTURE_5H,
            },
          ],
          accountQuotas: [
            {
              provider: "codex",
              connectionId: "conn-codex-1",
              label: "codex***@example.com",
              plan: "prolite",
              quotas: {
                weekly: {
                  usedPercentage: 32,
                  remainingPercentage: 68,
                  resetAt: FUTURE_7D,
                },
                code_review: {
                  usedPercentage: 10,
                  remainingPercentage: 90,
                  resetAt: PAST_ISO,
                },
              },
            },
          ],
        });
        return;
      }

      if (auth === `Bearer ${KEYS.claude}`) {
        sendJson(200, {
          apiKey: { id: "key-claude", name: "claude-livecheck" },
          usage: {
            weekly: { listPriceUsd: 1.42, costUsd: 1.42 },
          },
          limits: [],
          accountQuotas: [
            {
              provider: "claude",
              connectionId: "conn-claude-1",
              label: "claude***@example.com",
              plan: "default_claude_max_5x",
              quotas: {
                "session (5h)": {
                  usedPercentage: 24,
                  remainingPercentage: 76,
                  resetAt: FUTURE_5H,
                },
                "weekly (7d)": {
                  usedPercentage: 41,
                  remainingPercentage: 59,
                  resetAt: FUTURE_7D,
                },
              },
            },
          ],
        });
        return;
      }

      if (auth === `Bearer ${KEYS.antigravity}`) {
        sendJson(200, {
          apiKey: { id: "key-agy", name: "agy-livecheck" },
          usage: {
            weekly: { listPriceUsd: 0.75, costUsd: 0.75 },
          },
          limits: [],
          accountQuotas: [
            {
              provider: "agy",
              connectionId: "conn-agy-1",
              label: "agy***@example.com",
              plan: "Ultra",
              quotas: {
                gemini_session: {
                  usedPercentage: 15,
                  remainingPercentage: 85,
                  resetAt: FUTURE_5H,
                },
                gemini_weekly: {
                  usedPercentage: 28,
                  remainingPercentage: 72,
                  resetAt: FUTURE_7D,
                },
                claude_gpt_session: {
                  usedPercentage: 52,
                  remainingPercentage: 48,
                  resetAt: FUTURE_5H,
                },
                claude_gpt_weekly: {
                  usedPercentage: 61,
                  remainingPercentage: 39,
                  resetAt: FUTURE_7D,
                },
              },
            },
          ],
        });
        return;
      }

      sendJson(401, { error: "Invalid key" });
      return;
    }

    if (url === "/v1/me/quota/claude" && auth === `Bearer ${KEYS.claude}`) {
      sendJson(200, {
        provider: "claude",
        pools: [
          {
            id: "pool-claude-shared",
            weight: 50,
            cap: { unit: "percent", value: 40 },
            accounts: [
              {
                connectionId: "conn-claude-1",
                modelWindows: {
                  windows: [
                    {
                      label: "weekly sonnet (7d)",
                      usedPercent: 18,
                      resetAt: FUTURE_7D,
                    },
                  ],
                },
                dimensions: [
                  {
                    window: "7d",
                    unit: "percent",
                    account: { resetAt: FUTURE_7D },
                    yourShare: {
                      status: "active",
                      fairShare: 50,
                      consumed: 20,
                      remaining: 20,
                    },
                  },
                ],
              },
            ],
          },
        ],
      });
      return;
    }

    if (url === "/v1/me/quota/codex" && auth === `Bearer ${KEYS.codex}`) {
      sendJson(404, { error: "QUOTA_SELF_PANEL disabled" });
      return;
    }

    sendJson(404, { error: "Not found" });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Unexpected server address"));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        close: () =>
          new Promise((resClose, rejClose) =>
            server.close((err) => (err ? rejClose(err) : resClose())),
          ),
      });
    });
  });
}

function verifyBuildArtifacts() {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
  );
  const serverJsPath = path.join(ROOT, "dist", "server.js");
  const serverMetaPath = path.join(ROOT, "dist", "server.meta.json");

  assert.ok(
    fs.existsSync(serverJsPath),
    "dist/server.js is missing — run `bb plugin build` first.",
  );
  assert.ok(
    fs.existsSync(serverMetaPath),
    "dist/server.meta.json is missing — run `bb plugin build` first.",
  );

  const meta = JSON.parse(fs.readFileSync(serverMetaPath, "utf8"));
  assert.equal(meta.pluginId, "ai-gateway-usage");
  assert.equal(meta.pluginVersion, pkg.version);
  assert.equal(typeof meta.sdkMajor, "number");
  assert.equal(typeof meta.sdkVersion, "string");

  return { serverJsPath, meta };
}

async function main() {
  const { serverJsPath, meta } = verifyBuildArtifacts();
  console.log(
    `[livecheck] Verified dist artifacts: pluginId=${meta.pluginId}, version=${meta.pluginVersion}, sdk=${meta.sdkVersion}`,
  );

  const mock = await startMockOmniRouteServer();
  try {
    const builtModule = await import("../dist/server.js");
    assert.equal(typeof builtModule.default, "function");

    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: {
        sourceLabel: "AI Gateway",
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: `${mock.baseUrl}/v1`,
        omnirouteCodexKey: KEYS.codex,
        omnirouteClaudeKey: KEYS.claude,
        omnirouteAntigravityKey: KEYS.antigravity,
        extraTargetsJson: "[]",
      },
    });

    try {
      await builtModule.default(bb);

      assert.equal(harness.needsConfigurationMessages.length, 0);

      // listResources must perform zero network calls
      const listed = await harness.behavior.callRpc(
        "provider-usage.v1.listResources",
        {},
      );
      assert.equal(mock.requests.length, 0, "listResources must make zero HTTP calls");
      assert.equal(listed.label, "AI Gateway");
      assert.equal(listed.resources.length, 3);
      assert.deepEqual(
        listed.resources.map((r) => r.providerId),
        ["codex", "claude-code", "acp-antigravity"],
      );
      for (const resource of listed.resources) {
        assert.deepEqual(resource.scope, { kind: "shared" });
        assert.equal(resource.accountKey, null);
      }

      const codexResource = listed.resources.find((r) => r.providerId === "codex");
      const claudeResource = listed.resources.find((r) => r.providerId === "claude-code");
      const agyResource = listed.resources.find((r) => r.providerId === "acp-antigravity");
      assert.ok(codexResource && codexResource.id.startsWith("omniroute:codex~"));
      assert.ok(claudeResource && claudeResource.id.startsWith("omniroute:claude-code~"));
      assert.ok(agyResource && agyResource.id.startsWith("omniroute:acp-antigravity~"));

      // Codex
      const codexRes = await harness.behavior.callRpc(
        "provider-usage.v1.getResource",
        { resourceId: codexResource.id, refresh: false },
      );
      assert.equal(codexRes.usage.status, "ok");
      assert.equal(codexRes.usage.plan, null);
      assert.equal(codexRes.usage.accountEmail, null);
      assert.equal(codexRes.usage.planLabel, "Prolite · 7d $0.26");
      const codexWeekly = codexRes.usage.windows.find((w) => w.kind === "weekly" && w.model === null);
      assert.ok(codexWeekly);
      assert.equal(codexWeekly.usedPercent, 32);
      const codexReview = codexRes.usage.windows.find((w) => w.model === "Code Review");
      assert.ok(codexReview);
      assert.equal(codexReview.resetsAt, null, "past resetsAt must be normalized to null");
      const codexBudget = codexRes.usage.windows.find((w) => w.cost !== null);
      assert.ok(codexBudget);
      assert.deepEqual(codexBudget.cost, { usedUsdCents: 26, limitUsdCents: 1000 });

      // Claude Code (with quota share + modelWindows)
      const claudeRes = await harness.behavior.callRpc(
        "provider-usage.v1.getResource",
        { resourceId: claudeResource.id, refresh: false },
      );
      assert.equal(claudeRes.usage.status, "ok");
      assert.equal(claudeRes.usage.planLabel, "Max 5x · 7d $1.42");
      const claudeShare = claudeRes.usage.windows.find((w) => w.label === "Share 7d");
      assert.ok(claudeShare);
      assert.equal(claudeShare.usedPercent, 50);
      const claudeSonnet = claudeRes.usage.windows.find((w) => w.model === "Sonnet");
      assert.ok(claudeSonnet);
      assert.equal(claudeSonnet.usedPercent, 18);

      // Antigravity
      const agyRes = await harness.behavior.callRpc(
        "provider-usage.v1.getResource",
        { resourceId: agyResource.id, refresh: false },
      );
      assert.equal(agyRes.usage.status, "ok");
      assert.equal(agyRes.usage.planLabel, "Ultra · 7d $0.75");
      assert.equal(agyRes.usage.windows.length, 4);

      // Confirm no secrets leaked in logs or serialized outputs
      const serialized = JSON.stringify({
        listed,
        codexRes,
        claudeRes,
        agyRes,
        logs: harness.logEntries,
      });
      for (const secret of Object.values(KEYS)) {
        assert.ok(!serialized.includes(secret), "Secret key leaked in output or logs!");
      }

      console.log(
        `[livecheck] OK: verified all 3 providers (${mock.requests.length} mock gateway HTTP requests, zero secret leaks).`,
      );
    } finally {
      await harness.lifecycle.dispose();
    }
  } finally {
    await mock.close();
  }
}

main().catch((err) => {
  console.error("[livecheck] FAILED:", err);
  process.exit(1);
});
