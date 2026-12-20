import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverLocalOmniRoute,
  parseClaudeSettings,
} from "../src/security/local-discovery.js";
import {
  resolveGatewayConfig,
  type PluginSettingsSnapshot,
} from "../src/config.js";

const GW = "https://gateway.example.com";
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function settings(): PluginSettingsSnapshot {
  return {
    sourceLabel: "AI Gateway",
    autoDiscoverLocalOmniRoute: true,
    omnirouteBaseUrl: "",
    omnirouteCodexKey: undefined,
    omnirouteClaudeKey: undefined,
    omnirouteAntigravityKey: undefined,
    extraTargetsJson: "[]",
  };
}

interface HostOptions {
  runtimeEnv?: string[];
  claudeKey?: string;
  claudeSettings?: unknown;
  helperScript?: string;
  settingsMode?: number;
}

/** A fake home with the given bb and Claude Code files. */
function makeHost(options: HostOptions): string {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-home-claude-"));
  tempDirs.push(homeDir);
  const bbDir = path.join(homeDir, ".config", "bb");
  fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
  if (options.runtimeEnv) {
    fs.writeFileSync(
      path.join(bbDir, "omniroute-runtime.env"),
      options.runtimeEnv.join("\n"),
      { mode: 0o600 },
    );
  }
  if (options.claudeKey !== undefined) {
    fs.writeFileSync(path.join(bbDir, "omniroute-claude.key"), `${options.claudeKey}\n`, {
      mode: 0o600,
    });
  }
  const claudeDir = path.join(homeDir, ".claude");
  fs.mkdirSync(claudeDir, { mode: 0o700 });
  if (options.helperScript !== undefined) {
    const libexec = path.join(homeDir, ".local", "libexec");
    fs.mkdirSync(libexec, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(libexec, "claude-key"), options.helperScript, {
      mode: 0o700,
    });
  }
  if (options.claudeSettings !== undefined) {
    const file = path.join(claudeDir, "settings.json");
    fs.writeFileSync(
      file,
      typeof options.claudeSettings === "string"
        ? options.claudeSettings
        : JSON.stringify(options.claudeSettings),
      { mode: options.settingsMode ?? 0o600 },
    );
    fs.chmodSync(file, options.settingsMode ?? 0o600);
  }
  return homeDir;
}

const HELPER_READING_KEY_FILE =
  '#!/bin/sh\nset -eu\nexec /usr/bin/tr -d "\\r\\n" < "$HOME/.config/bb/omniroute-claude.key"\n';

describe("Claude Code gateway URL from settings.json", () => {
  it("uses env.ANTHROPIC_BASE_URL when apiKeyHelper runs a script that reads the key file", () => {
    const homeDir = makeHost({
      claudeKey: "sk-claude",
      helperScript: HELPER_READING_KEY_FILE,
      claudeSettings: {
        apiKeyHelper: "~/.local/libexec/claude-key",
        env: { ANTHROPIC_BASE_URL: `${GW}/v1` },
      },
    });
    const discovered = discoverLocalOmniRoute({ homeDir });
    expect(discovered.providerUrls.claude).toEqual({ baseUrl: GW, tainted: false });
    expect(discovered.warnings).toEqual([]);

    const resolved = resolveGatewayConfig(settings(), { homeDir });
    expect(resolved.targets.map((t) => [t.id, t.baseUrl])).toEqual([
      ["omniroute:claude-code", GW],
    ]);
  });

  it("uses the URL when apiKeyHelper names the key file or an inline key equals it", () => {
    const viaCommand = makeHost({
      claudeKey: "sk-claude",
      claudeSettings: {
        apiKeyHelper: "cat ~/.config/bb/omniroute-claude.key",
        env: { ANTHROPIC_BASE_URL: GW },
      },
    });
    expect(discoverLocalOmniRoute({ homeDir: viaCommand }).providerUrls.claude.baseUrl).toBe(GW);

    const inline = makeHost({
      claudeKey: "sk-claude",
      claudeSettings: { env: { ANTHROPIC_BASE_URL: GW, ANTHROPIC_AUTH_TOKEN: "sk-claude" } },
    });
    expect(discoverLocalOmniRoute({ homeDir: inline }).providerUrls.claude.baseUrl).toBe(GW);
  });

  it("does not use the URL when Claude Code's key source cannot be verified", () => {
    for (const claudeSettings of [
      { env: { ANTHROPIC_BASE_URL: GW } },
      { apiKeyHelper: "~/.local/libexec/claude-key", env: { ANTHROPIC_BASE_URL: GW } },
      { apiKeyHelper: "~/.local/libexec/claude-key --flag", env: { ANTHROPIC_BASE_URL: GW } },
    ]) {
      const homeDir = makeHost({
        claudeKey: "sk-claude",
        helperScript: "#!/bin/sh\necho sk-other\n",
        claudeSettings,
      });
      const discovered = discoverLocalOmniRoute({ homeDir });
      expect(discovered.providerUrls.claude).toEqual({ baseUrl: undefined, tainted: false });
      expect(discovered.warnings.some((w) => w.includes("Did not use ANTHROPIC_BASE_URL"))).toBe(
        true,
      );
    }
  });

  it("keeps the runtime env URL when it matches an unverified settings URL", () => {
    const homeDir = makeHost({
      runtimeEnv: [`ANTHROPIC_BASE_URL=${GW}`],
      claudeKey: "sk-claude",
      claudeSettings: { env: { ANTHROPIC_BASE_URL: `${GW}/v1/` } },
    });
    expect(discoverLocalOmniRoute({ homeDir }).providerUrls.claude).toEqual({
      baseUrl: GW,
      tainted: false,
    });
  });

  it("taints the Claude URL when settings.json and the runtime env disagree", () => {
    const homeDir = makeHost({
      runtimeEnv: ["ANTHROPIC_BASE_URL=https://other.example.com"],
      claudeKey: "sk-claude",
      claudeSettings: {
        apiKeyHelper: "cat ~/.config/bb/omniroute-claude.key",
        env: { ANTHROPIC_BASE_URL: GW },
      },
    });
    const discovered = discoverLocalOmniRoute({ homeDir });
    expect(discovered.providerUrls.claude).toEqual({
      baseUrl: undefined,
      tainted: true,
      reason: "conflict",
    });
    expect(resolveGatewayConfig(settings(), { homeDir }).targets).toEqual([]);
  });

  it("keeps the discovered key off every URL when Claude Code sends another inline key", () => {
    const homeDir = makeHost({
      runtimeEnv: [`ANTHROPIC_BASE_URL=${GW}`],
      claudeKey: "sk-claude",
      claudeSettings: { env: { ANTHROPIC_BASE_URL: GW, ANTHROPIC_API_KEY: "sk-other" } },
    });
    const discovered = discoverLocalOmniRoute({ homeDir });
    expect(discovered.providerUrls.claude.tainted).toBe(true);
    expect(discovered.providerUrls.claude.baseUrl).toBeUndefined();
    expect(discovered.warnings.some((w) => w.includes("sends a different key"))).toBe(true);
    expect(JSON.stringify(discovered.warnings)).not.toContain("sk-");
    expect(resolveGatewayConfig(settings(), { homeDir }).targets).toEqual([]);
  });

  it("fails closed on invalid or unsafe settings.json", () => {
    for (const host of [
      { claudeSettings: "{ not json" },
      { claudeSettings: { env: { ANTHROPIC_BASE_URL: 42 } } },
      { claudeSettings: { env: ["ANTHROPIC_BASE_URL"] } },
      { claudeSettings: { apiKeyHelper: ["cat"] } },
      { claudeSettings: { env: { ANTHROPIC_BASE_URL: GW } }, settingsMode: 0o664 },
    ]) {
      const homeDir = makeHost({
        runtimeEnv: [`ANTHROPIC_BASE_URL=${GW}`],
        claudeKey: "sk-claude",
        ...host,
      });
      const discovered = discoverLocalOmniRoute({ homeDir });
      expect(discovered.providerUrls.claude).toMatchObject({
        baseUrl: undefined,
        tainted: true,
      });
      expect(discovered.hostUrlsAmbiguous).toBe(true);
    }
  });

  it("reads settings.json from claudeConfigDir and rejects a relative one", () => {
    const homeDir = makeHost({ claudeKey: "sk-claude" });
    const configDir = path.join(homeDir, "claude-config");
    fs.mkdirSync(configDir, { mode: 0o700 });
    fs.writeFileSync(
      path.join(configDir, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: GW, ANTHROPIC_AUTH_TOKEN: "sk-claude" } }),
      { mode: 0o600 },
    );
    expect(
      discoverLocalOmniRoute({ homeDir, claudeConfigDir: configDir }).providerUrls.claude.baseUrl,
    ).toBe(GW);
    expect(discoverLocalOmniRoute({ homeDir }).providerUrls.claude.baseUrl).toBeUndefined();

    const relative = discoverLocalOmniRoute({ homeDir, claudeConfigDir: "claude-config" });
    expect(relative.providerUrls.claude.tainted).toBe(true);
    expect(relative.warnings.some((w) => w.includes("CLAUDE_CONFIG_DIR"))).toBe(true);
  });

  it("parses only the fields that matter, with a BOM and unknown fields", () => {
    expect(
      parseClaudeSettings(
        `\uFEFF${JSON.stringify({
          model: "opus",
          permissions: { allow: [] },
          apiKeyHelper: "/opt/key",
          env: { ANTHROPIC_BASE_URL: GW, ANTHROPIC_AUTH_TOKEN: " ", OTHER: 1 },
        })}`,
      ),
    ).toEqual({ baseUrl: GW, inlineKeys: [], apiKeyHelper: "/opt/key", invalid: false });
    expect(parseClaudeSettings("[]").invalid).toBe(true);
    expect(parseClaudeSettings("null").invalid).toBe(true);
  });
});
