import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  discoverLocalOmniRoute,
  parseClaudeSettings,
} from "../src/security/local-discovery.js";
import {
  resolveGatewayConfig,
  type PluginSettingsSnapshot,
} from "../src/config.js";
import { ON_WINDOWS } from "./helpers/platform.js";

const itPosix = it.skipIf(ON_WINDOWS);

const GW = "https://gateway.example.com";
const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

interface HostOptions {
  runtimeEnv?: string[];
  claudeKey?: string;
  claudeSettings?: unknown;
  helperScript?: string;
  settingsMode?: number;
}

/** A fake home with the given bb and Claude Code files. */
function makeHost(options: HostOptions, prefix = "fake-home-claude-"): string {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
  itPosix("uses env.ANTHROPIC_BASE_URL when apiKeyHelper runs a script that reads the key file", () => {
    const homeDir = makeHost({
      claudeKey: "sk-claude",
      helperScript: HELPER_READING_KEY_FILE,
      claudeSettings: {
        apiKeyHelper: "~/.local/libexec/claude-key",
        env: { ANTHROPIC_BASE_URL: `${GW}/v1` },
      },
    });
    const discovered = discoverLocalOmniRoute({ homeDir });
    expect(discovered.claudeKeyUrl).toEqual({ baseUrl: GW, tainted: false });
    // Bound to the discovered key only, not to the provider.
    expect(discovered.providerUrls.claude).toEqual({ baseUrl: undefined, tainted: false });
    expect(discovered.warnings).toEqual([]);

    const resolved = resolveGatewayConfig(settings(), { homeDir });
    expect(resolved.targets.map((t) => [t.id, t.baseUrl])).toEqual([
      ["omniroute:claude-code", GW],
    ]);
  });

  itPosix("uses the URL when apiKeyHelper names the key file or an inline key equals it", () => {
    const viaCommand = makeHost({
      claudeKey: "sk-claude",
      claudeSettings: {
        apiKeyHelper: "cat ~/.config/bb/omniroute-claude.key",
        env: { ANTHROPIC_BASE_URL: GW },
      },
    });
    expect(discoverLocalOmniRoute({ homeDir: viaCommand }).claudeKeyUrl.baseUrl).toBe(GW);

    const inline = makeHost({
      claudeKey: "sk-claude",
      claudeSettings: { env: { ANTHROPIC_BASE_URL: GW, ANTHROPIC_AUTH_TOKEN: "sk-claude" } },
    });
    expect(discoverLocalOmniRoute({ homeDir: inline }).claudeKeyUrl.baseUrl).toBe(GW);
  });

  itPosix("does not use the URL when Claude Code's key source cannot be verified", () => {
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
      expect(discovered.claudeKeyUrl).toEqual({ baseUrl: undefined, tainted: false });
      expect(discovered.warnings.some((w) => w.includes("Did not use ANTHROPIC_BASE_URL"))).toBe(
        true,
      );
    }
  });

  itPosix("keeps the runtime env URL when it matches an unverified settings URL", () => {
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

  itPosix("taints the Claude URL when settings.json and the runtime env disagree", () => {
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

  itPosix("keeps the discovered key off every URL when Claude Code sends another inline key", () => {
    const homeDir = makeHost({
      runtimeEnv: [`ANTHROPIC_BASE_URL=${GW}`],
      claudeKey: "sk-claude",
      claudeSettings: { env: { ANTHROPIC_BASE_URL: GW, ANTHROPIC_API_KEY: "sk-other" } },
    });
    const discovered = discoverLocalOmniRoute({ homeDir });
    expect(discovered.claudeKeyUrl.tainted).toBe(true);
    expect(discovered.claudeKeyUrl.baseUrl).toBeUndefined();
    expect(discovered.warnings.some((w) => w.includes("sends a different key"))).toBe(true);
    expect(JSON.stringify(discovered.warnings)).not.toContain("sk-");
    expect(resolveGatewayConfig(settings(), { homeDir }).targets).toEqual([]);
  });

  itPosix("fails closed on invalid or unsafe settings.json", () => {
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

  itPosix("reads settings.json from claudeConfigDir and rejects a relative one", () => {
    const homeDir = makeHost({ claudeKey: "sk-claude" });
    const configDir = path.join(homeDir, "claude-config");
    fs.mkdirSync(configDir, { mode: 0o700 });
    fs.writeFileSync(
      path.join(configDir, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: GW, ANTHROPIC_AUTH_TOKEN: "sk-claude" } }),
      { mode: 0o600 },
    );
    expect(discoverLocalOmniRoute({ homeDir, claudeConfigDir: configDir }).claudeKeyUrl.baseUrl).toBe(
      GW,
    );
    expect(discoverLocalOmniRoute({ homeDir }).claudeKeyUrl.baseUrl).toBeUndefined();

    const relative = discoverLocalOmniRoute({ homeDir, claudeConfigDir: "claude-config" });
    expect(relative.providerUrls.claude.tainted).toBe(true);
    expect(relative.warnings.some((w) => w.includes("CLAUDE_CONFIG_DIR"))).toBe(true);
  });

  itPosix("recognizes only exact readers of the key file in apiKeyHelper", () => {
    const bound = (claudeSettings: unknown, helperScript?: string) =>
      discoverLocalOmniRoute({
        homeDir: makeHost({ claudeKey: "sk-claude", claudeSettings, helperScript }),
      }).claudeKeyUrl.baseUrl === GW;
    const env = { ANTHROPIC_BASE_URL: GW };
    for (const command of [
      "cat ~/.config/bb/omniroute-claude.key",
      'cat "$HOME/.config/bb/omniroute-claude.key"',
      'exec /usr/bin/tr -d "\\r\\n" < "$HOME/.config/bb/omniroute-claude.key"',
    ]) {
      expect(bound({ apiKeyHelper: command, env }), command).toBe(true);
    }
    for (const command of [
      "cat ~/.config/bb/omniroute-claude.key.old",
      "cat ~/.config/bb/omniroute-claude.key; echo sk-other",
      "~/bin/omniroute-claude.key-helper",
      "cat ~/other/.config/bb/omniroute-claude.key",
    ]) {
      expect(bound({ apiKeyHelper: command, env }), command).toBe(false);
    }
    const helper = { apiKeyHelper: "~/.local/libexec/claude-key", env };
    expect(bound(helper, HELPER_READING_KEY_FILE)).toBe(true);
    expect(
      bound(helper, "#!/bin/sh\n# reads ~/.config/bb/omniroute-claude.key\necho sk-other\n"),
    ).toBe(false);
    expect(bound(helper, `${HELPER_READING_KEY_FILE}echo sk-other\n`)).toBe(false);
    expect(bound(helper, "#!/usr/bin/python3\nprint(open('.config/bb/omniroute-claude.key').read())\n")).toBe(
      false,
    );
    expect(bound({ apiKeyHelper: "~/.local/../.local/libexec/claude-key", env }, HELPER_READING_KEY_FILE)).toBe(
      false,
    );
  });

  itPosix("does not trust a helper whose environment, output, or mode differs", () => {
    const env = { ANTHROPIC_BASE_URL: GW };
    const bound = (host: HostOptions) =>
      discoverLocalOmniRoute({ homeDir: makeHost({ claudeKey: "sk-claude", ...host }) }).claudeKeyUrl
        .baseUrl === GW;
    const command = 'cat "$HOME/.config/bb/omniroute-claude.key"';
    expect(bound({ claudeSettings: { apiKeyHelper: command, env } })).toBe(true);
    for (const name of ["HOME", "PATH", "BASH_ENV", "ENV"]) {
      expect(
        bound({ claudeSettings: { apiKeyHelper: command, env: { ...env, [name]: "/elsewhere" } } }),
        name,
      ).toBe(false);
    }
    expect(bound({ claudeSettings: { apiKeyHelper: "cat\n~/.config/bb/omniroute-claude.key", env } })).toBe(
      false,
    );
    const helper = { apiKeyHelper: "~/.local/libexec/claude-key", env };
    expect(
      bound({ claudeSettings: helper, helperScript: "#!/bin/sh\nset -o\ncat ~/.config/bb/omniroute-claude.key\n" }),
    ).toBe(false);
    expect(
      bound({ claudeSettings: helper, helperScript: "#!/bin/sh\ncat ~/.config/bb/omniroute-claude.key\r\necho x\n" }),
    ).toBe(false);
    // Not executable: Claude Code could not run it.
    const homeDir = makeHost({ claudeKey: "sk-claude", claudeSettings: helper, helperScript: HELPER_READING_KEY_FILE });
    fs.chmodSync(path.join(homeDir, ".local", "libexec", "claude-key"), 0o600);
    expect(discoverLocalOmniRoute({ homeDir }).claudeKeyUrl.baseUrl).toBeUndefined();
    // The helper prints the whole file; a comment line would change the key.
    const commented = makeHost({ claudeKey: "sk-claude", claudeSettings: { apiKeyHelper: command, env } });
    fs.writeFileSync(path.join(commented, ".config", "bb", "omniroute-claude.key"), "sk-claude\n#old\n");
    expect(discoverLocalOmniRoute({ homeDir: commented }).claudeKeyUrl.baseUrl).toBeUndefined();
  });

  itPosix("does not trust paths or scripts the shell would read differently", () => {
    const env = { ANTHROPIC_BASE_URL: GW };
    const bound = (host: HostOptions, prefix?: string) =>
      discoverLocalOmniRoute({ homeDir: makeHost({ claudeKey: "sk-claude", ...host }, prefix) })
        .claudeKeyUrl.baseUrl === GW;
    // A glob in the helper path, with a file of that literal name next to the
    // one the glob would match.
    const globHome = makeHost({
      claudeKey: "sk-claude",
      claudeSettings: { apiKeyHelper: "~/.local/libexec/claude-ke[y]", env },
      helperScript: HELPER_READING_KEY_FILE,
    });
    fs.writeFileSync(path.join(globHome, ".local", "libexec", "claude-ke[y]"), HELPER_READING_KEY_FILE, {
      mode: 0o700,
    });
    expect(discoverLocalOmniRoute({ homeDir: globHome }).claudeKeyUrl.baseUrl).toBeUndefined();
    // A trailing slash: the shell would not run the script.
    expect(
      bound({
        claudeSettings: { apiKeyHelper: "~/.local/libexec/claude-key/", env },
        helperScript: HELPER_READING_KEY_FILE,
      }),
    ).toBe(false);
    const slashHome = makeHost({ claudeKey: "sk-claude", helperScript: HELPER_READING_KEY_FILE });
    fs.writeFileSync(
      path.join(slashHome, ".claude", "settings.json"),
      JSON.stringify({ apiKeyHelper: `${path.join(slashHome, ".local", "libexec", "claude-key")}/`, env }),
      { mode: 0o600 },
    );
    expect(discoverLocalOmniRoute({ homeDir: slashHome }).claudeKeyUrl.baseUrl).toBeUndefined();
    // A home directory with glob characters.
    expect(
      bound({ claudeSettings: { apiKeyHelper: "cat $HOME/.config/bb/omniroute-claude.key", env } }, "account[1]-"),
    ).toBe(false);
    const helper = { apiKeyHelper: "~/.local/libexec/claude-key", env };
    // A carriage return would become part of the file name.
    expect(
      bound({ claudeSettings: helper, helperScript: '#!/bin/sh\ncat "$HOME/.config/bb/omniroute-claude.key"\r\n' }),
    ).toBe(false);
    // A non-breaking space is not a shell blank.
    expect(
      bound({ claudeSettings: helper, helperScript: "#!/bin/sh\ncat ~/.config/bb/omniroute-claude.key\u00A0\n" }),
    ).toBe(false);
    expect(
      bound({ claudeSettings: { apiKeyHelper: "\u00A0cat ~/.config/bb/omniroute-claude.key", env } }),
    ).toBe(false);
  });

  itPosix("never gives the settings.json URL to another Claude key", () => {
    const homeDir = makeHost({
      claudeKey: "sk-claude",
      claudeSettings: { env: { ANTHROPIC_BASE_URL: GW, ANTHROPIC_AUTH_TOKEN: "sk-claude" } },
    });
    // An explicit key replaces the discovered one: it gets no URL from settings.json.
    const explicit = resolveGatewayConfig(settings({ omnirouteClaudeKey: "sk-explicit" }), { homeDir });
    expect(explicit.targets).toEqual([]);
    // An extra target with another key file gets none either.
    const keyFile = path.join(homeDir, ".config", "bb", "other.key");
    fs.writeFileSync(keyFile, "sk-other\n", { mode: 0o600 });
    const extra = resolveGatewayConfig(
      settings({
        extraTargetsJson: JSON.stringify([
          {
            id: "claude-2",
            adapter: "omniroute",
            label: "Claude 2",
            providerId: "claude-code",
            gatewayProviderHint: "claude",
            keyFile,
          },
        ]),
      }),
      { homeDir },
    );
    expect(extra.targets.map((t) => [t.id, t.apiKey === "sk-claude"])).toEqual([
      ["omniroute:claude-code", true],
    ]);
    expect(extra.warnings.some((w) => w.includes('"claude-2"') && w.includes("no baseUrl"))).toBe(true);
  });

  itPosix("keeps a runtime env URL for an explicit key when no key file exists", () => {
    const homeDir = makeHost({
      runtimeEnv: [`ANTHROPIC_BASE_URL=${GW}`],
      claudeSettings: { env: { ANTHROPIC_API_KEY: "sk-explicit" } },
    });
    const resolved = resolveGatewayConfig(settings({ omnirouteClaudeKey: "sk-explicit" }), { homeDir });
    expect(resolved.targets.map((t) => [t.id, t.baseUrl])).toEqual([["omniroute:claude-code", GW]]);
  });

  itPosix("keeps the runtime env URL for other keys when Claude Code sends another inline key", () => {
    const homeDir = makeHost({
      runtimeEnv: [`ANTHROPIC_BASE_URL=${GW}`],
      claudeKey: "sk-claude",
      claudeSettings: { env: { ANTHROPIC_API_KEY: "sk-explicit" } },
    });
    const discovered = discoverLocalOmniRoute({ homeDir });
    expect(discovered.providerUrls.claude).toEqual({ baseUrl: GW, tainted: false });
    expect(discovered.claudeKeyUrl.tainted).toBe(true);
    const resolved = resolveGatewayConfig(settings({ omnirouteClaudeKey: "sk-explicit" }), { homeDir });
    expect(resolved.targets.map((t) => [t.id, t.apiKey])).toEqual([["omniroute:claude-code", "sk-explicit"]]);
  });

  itPosix("takes CLAUDE_CONFIG_DIR as is, never normalized", () => {
    const homeDir = makeHost({ claudeKey: "sk-claude" });
    const real = path.join(homeDir, "custom");
    fs.mkdirSync(real, { mode: 0o700 });
    fs.writeFileSync(
      path.join(real, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: GW, ANTHROPIC_AUTH_TOKEN: "sk-claude" } }),
      { mode: 0o600 },
    );
    fs.symlinkSync(path.join(homeDir, ".claude"), path.join(homeDir, "link"));
    for (const dir of [`${homeDir}/link/../custom`, `${homeDir}/./custom`, `${real} `]) {
      const discovered = discoverLocalOmniRoute({ homeDir, claudeConfigDir: dir });
      expect(discovered.claudeKeyUrl.baseUrl, dir).toBeUndefined();
    }
    expect(discoverLocalOmniRoute({ homeDir, claudeConfigDir: `${real}/` }).claudeKeyUrl.baseUrl).toBe(GW);
  });

  itPosix("reads CLAUDE_CONFIG_DIR from the environment only for the real home", () => {
    const homeDir = makeHost({ claudeKey: "sk-claude" });
    const dir = path.join(homeDir, "env-config");
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: GW, ANTHROPIC_AUTH_TOKEN: "sk-claude" } }),
      { mode: 0o600 },
    );
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    // An explicit homeDir ignores the environment.
    expect(discoverLocalOmniRoute({ homeDir }).claudeKeyUrl.baseUrl).toBeUndefined();
    vi.stubEnv("HOME", homeDir);
    const fromEnv = discoverLocalOmniRoute({});
    expect(fromEnv.claudeKeyUrl.baseUrl).toBe(GW);
    vi.stubEnv("CLAUDE_CONFIG_DIR", "relative/dir");
    expect(discoverLocalOmniRoute({}).warnings.some((w) => w.includes("CLAUDE_CONFIG_DIR"))).toBe(true);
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
    ).toEqual({
      baseUrl: GW,
      inlineKeys: [],
      apiKeyHelper: "/opt/key",
      envNames: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "OTHER"],
      invalid: false,
    });
    expect(parseClaudeSettings("[]").invalid).toBe(true);
    expect(parseClaudeSettings("null").invalid).toBe(true);
  });
});
