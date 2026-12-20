import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";

import {
  assertNoKeys,
  KEYS,
  ROUTES,
  verifyAntigravity,
  verifyClaude,
  verifyCodex,
} from "./livecheck-scenarios.mjs";
import { startMockOmniRoute } from "./mock-omniroute.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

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

  const mock = await startMockOmniRoute({ routes: ROUTES });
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

      const get = (resource) =>
        harness.behavior.callRpc("provider-usage.v1.getResource", {
          resourceId: resource.id,
          refresh: false,
        });
      const codexRes = await get(codexResource);
      verifyCodex(codexRes);
      const claudeRes = await get(claudeResource);
      verifyClaude(claudeRes);
      const agyRes = await get(agyResource);
      verifyAntigravity(agyRes);

      // Confirm no secrets leaked in logs or serialized outputs
      assertNoKeys(
        JSON.stringify({ listed, codexRes, claudeRes, agyRes, logs: harness.logEntries }),
      );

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
