// Native Windows: file permissions there are ACLs that Node does not report,
// so the plugin reads no local file, says so once, and works from settings.
// The platform is injected, so these tests run the same on every system.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGatewayUsagePlugin } from "../server.js";
import { resolveGatewayConfig, type PluginSettingsSnapshot } from "../src/config.js";
import {
  discoverLocalOmniRoute,
  readRestrictedLocalFile,
} from "../src/security/local-discovery.js";

const GW = "https://gateway.example.com";
const WINDOWS = { platform: "win32" } as const;
const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function settings(overrides: Partial<PluginSettingsSnapshot> = {}): PluginSettingsSnapshot {
  return {
    sourceLabel: "AI Gateway",
    autoDiscoverLocalOmniRoute: true,
    omnirouteBaseUrl: "",
    omnirouteCodexKey: undefined,
    omnirouteClaudeKey: undefined,
    omnirouteAntigravityKey: undefined,
    extraTargetsJson: "[]",
    ...overrides,
  };
}

/** A home directory whose discovery files are all valid on Linux and macOS. */
function makeHome(): string {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-home-windows-"));
  tempDirs.push(homeDir);
  const bbDir = path.join(homeDir, ".config", "bb");
  fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(bbDir, "omniroute-runtime.env"),
    `OMNIROUTE_API_KEY=sk-local-codex\nGEMINI_API_KEY=sk-local-agy\nOMNIROUTE_BASE_URL=${GW}\n`,
    { mode: 0o600 },
  );
  fs.writeFileSync(path.join(bbDir, "omniroute-claude.key"), "sk-local-claude\n", { mode: 0o600 });
  return homeDir;
}

/** Spies on every fs call the reader uses. */
function watchFs() {
  const spies = [
    vi.spyOn(fs, "lstatSync"),
    vi.spyOn(fs, "openSync"),
    vi.spyOn(fs, "readSync"),
    vi.spyOn(fs, "readFileSync"),
  ];
  return () => spies.reduce((calls, spy) => calls + spy.mock.calls.length, 0);
}

function keyFileTarget(keyFile: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify([
    { id: "extra", adapter: "omniroute", providerId: "codex", label: "Extra", keyFile, ...extra },
  ]);
}

describe("readRestrictedLocalFile on Windows", () => {
  it("refuses every path with its own reason, without touching the file system", () => {
    const file = path.join(makeHome(), ".config", "bb", "omniroute-claude.key");
    const fsCalls = watchFs();
    for (const options of [
      WINDOWS,
      { ...WINDOWS, requireStrictPermissions: false, rejectGroupWorldWritable: true },
      { ...WINDOWS, requireStrictPermissions: false },
    ]) {
      const read = readRestrictedLocalFile(file, options);
      expect(read).toMatchObject({ ok: false, reason: "unsupported_platform" });
      if (!read.ok) {
        expect(read.message).toContain("cannot be verified on Windows");
        expect(read.message).not.toContain("chmod");
      }
    }
    expect(fsCalls()).toBe(0);
  });

  it("takes the platform of the running process by default", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(readRestrictedLocalFile(path.join(os.tmpdir(), "absent.key"))).toMatchObject({
      ok: false,
      reason: "unsupported_platform",
    });
    expect(discoverLocalOmniRoute({ homeDir: os.tmpdir() }).warnings).toHaveLength(1);
  });
});

describe("local discovery on Windows", () => {
  it("reads no file, discovers nothing, taints nothing, and says so once", () => {
    const homeDir = makeHome();
    const fsCalls = watchFs();
    const discovered = discoverLocalOmniRoute({ ...WINDOWS, homeDir });
    expect(fsCalls()).toBe(0);
    expect(discovered.codexKey).toBeUndefined();
    expect(discovered.claudeKey).toBeUndefined();
    expect(discovered.antigravityKey).toBeUndefined();
    expect(discovered.baseUrl).toBeUndefined();
    expect(discovered.hostUrlsAmbiguous).toBe(false);
    for (const state of [...Object.values(discovered.providerUrls), discovered.claudeKeyUrl]) {
      expect(state).toEqual({ baseUrl: undefined, tainted: false });
    }
    expect(discovered.warnings).toHaveLength(1);
    expect(discovered.warnings[0]).toMatch(/not supported on Windows/u);
    expect(discovered.warnings[0]).toContain("omnirouteBaseUrl");
    expect(discovered.warnings[0]).not.toContain("chmod");
  });

  it("resolves like switched-off discovery plus that one message", () => {
    const homeDir = makeHome();
    const discovery = { ...WINDOWS, homeDir };
    const keys = { omnirouteCodexKey: "sk-codex", omnirouteClaudeKey: "sk-claude" };
    const viaSetting = JSON.stringify([
      { id: "extra", adapter: "omniroute", providerId: "claude-code", label: "Extra", keySetting: "omnirouteClaudeKey" },
    ]);
    for (const overrides of [
      {},
      keys,
      { ...keys, omnirouteBaseUrl: GW },
      { ...keys, extraTargetsJson: viaSetting },
      { ...keys, omnirouteBaseUrl: GW, extraTargetsJson: viaSetting },
      { omnirouteBaseUrl: GW, extraTargetsJson: keyFileTarget(path.join(homeDir, "extra.key")) },
    ]) {
      const on = resolveGatewayConfig(settings(overrides), discovery);
      const off = resolveGatewayConfig(
        settings({ ...overrides, autoDiscoverLocalOmniRoute: false }),
        discovery,
      );
      expect({ ...on, warnings: on.warnings.slice(1) }).toEqual(off);
      expect(on.warnings[0]).toMatch(/not supported on Windows/u);
    }
  });

  it("uses an explicit URL and keys, with no other warning", () => {
    const resolved = resolveGatewayConfig(
      settings({ omnirouteBaseUrl: GW, omnirouteCodexKey: "sk-codex", omnirouteClaudeKey: "sk-claude" }),
      WINDOWS,
    );
    expect(resolved.targets.map((target) => [target.id, target.baseUrl, target.apiKey])).toEqual([
      ["omniroute:codex", GW, "sk-codex"],
      ["omniroute:claude-code", GW, "sk-claude"],
    ]);
    expect(resolved.warnings).toHaveLength(1);
  });

  it("reports the missing omnirouteBaseUrl for keys without a URL, not an ambiguous discovery", () => {
    const resolved = resolveGatewayConfig(settings({ omnirouteCodexKey: "sk-codex" }), WINDOWS);
    expect(resolved.targets).toEqual([]);
    expect(resolved.missingBaseUrl).toBe(true);
    expect(resolved.warnings).toHaveLength(1);
    expect(resolved.warnings.join("\n")).not.toMatch(/ambiguous|conflicting|invalid/u);
  });
});

describe("extra targets with a keyFile on Windows", () => {
  it.each([
    ["omnirouteBaseUrl", { omnirouteBaseUrl: GW }, {}],
    ["a baseUrl of its own", {}, { baseUrl: GW }],
    ["no URL at all", {}, {}],
    ["a keyEnvVar", { omnirouteBaseUrl: GW }, { keyEnvVar: "GATEWAY_KEY" }],
  ])("are refused with the real reason, with %s", (_name, overrides, entry) => {
    const file = path.join(makeHome(), ".config", "bb", "omniroute-claude.key");
    const fsCalls = watchFs();
    const resolved = resolveGatewayConfig(
      settings({ autoDiscoverLocalOmniRoute: false, ...overrides, extraTargetsJson: keyFileTarget(file, entry) }),
      WINDOWS,
    );
    expect(fsCalls()).toBe(0);
    expect(resolved.targets).toEqual([]);
    // A URL would not help, so the missing one is not what is reported.
    expect(resolved.missingBaseUrl).toBe(false);
    expect(resolved.warnings).toHaveLength(1);
    expect(resolved.warnings[0]).toMatch(/^Skipped target "extra": .*cannot be verified on Windows/u);
    expect(resolved.warnings[0]).toContain("keySetting");
    expect(resolved.warnings[0]).not.toContain("chmod");
  });
});

describe("plugin status on Windows", () => {
  async function start(pluginSettings: Record<string, string>) {
    const { bb, harness } = createFakePluginHost({ pluginId: "ai-gateway-usage", settings: pluginSettings });
    const warn = vi.spyOn(bb.log, "warn");
    await createGatewayUsagePlugin({ discoveryOptions: WINDOWS, fetchImpl: vi.fn() })(bb);
    return { harness, warnings: () => warn.mock.calls.map(([message]) => String(message)) };
  }

  it("points to the settings, never to local files or chmod", async () => {
    const { harness, warnings } = await start({});
    const messages = harness.inspection.needsConfigurationMessages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Settings → Installed plugins → AI Gateway Usage");
    expect(messages[0]).not.toMatch(/0600|auto-discovery|chmod/u);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatch(/not supported on Windows/u);
    await harness.lifecycle.dispose();
  });

  it("asks for omnirouteBaseUrl when a key has no URL", async () => {
    const { harness, warnings } = await start({ omnirouteCodexKey: "sk-codex" });
    const messages = harness.inspection.needsConfigurationMessages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("omnirouteBaseUrl is not configured");
    expect(messages[0]).not.toMatch(/0600|discover|chmod/u);
    expect(warnings()).toHaveLength(1);
    await harness.lifecycle.dispose();
  });
});
