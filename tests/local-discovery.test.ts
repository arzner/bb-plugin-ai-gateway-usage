import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  discoverLocalOmniRoute,
  normalizeGatewayBaseUrl,
  parseCodexConfigBaseUrl,
  parseCodexConfigBaseUrlDetailed,
  parseDotenv,
  parseDotenvDetailed,
  readRestrictedLocalFile,
} from "../src/security/local-discovery.js";
import { parseToml } from "../src/security/toml-lite.js";
import {
  extraTargetsJsonStringSchema,
  resolveGatewayConfig,
  type PluginSettingsSnapshot,
} from "../src/config.js";
import { ON_WINDOWS } from "./helpers/platform.js";

const itPosix = it.skipIf(ON_WINDOWS);

const tempDirs: string[] = [];

function makeTempDir(prefix = "ai-gateway-usage-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("normalizeGatewayBaseUrl", () => {
  it("normalizes valid http and https URLs and strips trailing API version segments", () => {
    expect(normalizeGatewayBaseUrl("https://gateway.example.com")).toBe(
      "https://gateway.example.com",
    );
    expect(normalizeGatewayBaseUrl("https://gateway.example.com/")).toBe(
      "https://gateway.example.com",
    );
    expect(normalizeGatewayBaseUrl("https://gateway.example.com/v1/")).toBe(
      "https://gateway.example.com",
    );
    expect(normalizeGatewayBaseUrl("https://gateway.example.com/api/v1")).toBe(
      "https://gateway.example.com",
    );
    expect(normalizeGatewayBaseUrl("https://gateway.example.com/v1beta/")).toBe(
      "https://gateway.example.com",
    );
    expect(
      normalizeGatewayBaseUrl("https://gateway.example.com/omni/v1"),
    ).toBe("https://gateway.example.com/omni");
    expect(normalizeGatewayBaseUrl("http://127.0.0.1:8080/v1")).toBe(
      "http://127.0.0.1:8080",
    );
  });

  it("rejects non-http(s) schemes, embedded credentials, and malformed URLs", () => {
    expect(normalizeGatewayBaseUrl("")).toBeNull();
    expect(normalizeGatewayBaseUrl("ftp://gateway.example.com")).toBeNull();
    expect(normalizeGatewayBaseUrl("file:///etc/passwd")).toBeNull();
    expect(
      normalizeGatewayBaseUrl("https://user:pass@gateway.example.com"),
    ).toBeNull();
    expect(
      normalizeGatewayBaseUrl("https://user@gateway.example.com/v1"),
    ).toBeNull();
    expect(normalizeGatewayBaseUrl("not-a-url")).toBeNull();
  });
});

describe("readRestrictedLocalFile", () => {
  itPosix("reads a regular 0600 or 0400 file owned by the current UID", () => {
    const dir = makeTempDir();
    const file600 = path.join(dir, "secret.key");
    fs.writeFileSync(file600, "sk-test-600\n", { mode: 0o600 });
    fs.chmodSync(file600, 0o600);

    const file400 = path.join(dir, "readonly.key");
    fs.writeFileSync(file400, "sk-test-400\n", { mode: 0o400 });
    fs.chmodSync(file400, 0o400);

    const res600 = readRestrictedLocalFile(file600, { requireStrictPermissions: true });
    expect(res600).toEqual({ ok: true, content: "sk-test-600\n", mode: 0o600 });

    const res400 = readRestrictedLocalFile(file400, { requireStrictPermissions: true });
    expect(res400).toEqual({ ok: true, content: "sk-test-400\n", mode: 0o400 });
  });

  itPosix("rejects files permissive beyond 0600 (e.g. 0644, 0640, 0604)", () => {
    const dir = makeTempDir();
    for (const mode of [0o644, 0o640, 0o604]) {
      const file = path.join(dir, `key-${mode.toString(8)}.key`);
      fs.writeFileSync(file, "sk-too-open\n");
      fs.chmodSync(file, mode);

      const res = readRestrictedLocalFile(file, { requireStrictPermissions: true });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe("permissive_mode");
      }
    }
  });

  itPosix("rejects direct file symlinks", () => {
    const dir = makeTempDir();
    const target = path.join(dir, "real.key");
    const link = path.join(dir, "link.key");
    fs.writeFileSync(target, "sk-real\n");
    fs.chmodSync(target, 0o600);
    fs.symlinkSync(target, link);

    const res = readRestrictedLocalFile(link, { requireStrictPermissions: true });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("symlink");
    }
  });

  itPosix("rejects symlinks in parent path segments", () => {
    const dir = makeTempDir();
    const realSubdir = path.join(dir, "real-sub");
    fs.mkdirSync(realSubdir, { mode: 0o700 });
    const target = path.join(realSubdir, "secret.key");
    fs.writeFileSync(target, "sk-real\n");
    fs.chmodSync(target, 0o600);

    const linkedSubdir = path.join(dir, "linked-sub");
    fs.symlinkSync(realSubdir, linkedSubdir);

    const res = readRestrictedLocalFile(path.join(linkedSubdir, "secret.key"), {
      requireStrictPermissions: true,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("symlink");
    }
  });

  itPosix("rejects files whose UID does not match expectedUid", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "secret.key");
    fs.writeFileSync(file, "sk-uid\n");
    fs.chmodSync(file, 0o600);

    const currentUid = typeof process.getuid === "function" ? process.getuid() : 0;
    const res = readRestrictedLocalFile(file, {
      requireStrictPermissions: true,
      expectedUid: currentUid + 1,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("uid_mismatch");
    }
  });

  itPosix("returns missing for absent files and not_regular_file for directories", () => {
    const dir = makeTempDir();
    const missing = readRestrictedLocalFile(path.join(dir, "absent.key"));
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.reason).toBe("missing");
    }

    const subdir = path.join(dir, "subdir");
    fs.mkdirSync(subdir, { mode: 0o700 });
    const dirRead = readRestrictedLocalFile(subdir);
    expect(dirRead.ok).toBe(false);
    if (!dirRead.ok) {
      expect(dirRead.reason).toBe("not_regular_file");
    }
  });

  itPosix("rejects raw paths containing relative traversal segments (. or ..)", () => {
    const dir = makeTempDir();
    const sub = path.join(dir, "sub");
    fs.mkdirSync(sub, { mode: 0o700 });
    const file = path.join(dir, "secret.key");
    fs.writeFileSync(file, "sk-traversal\n");
    fs.chmodSync(file, 0o600);

    const dotDotPath = `${sub}/../secret.key`;
    const dotPath = `${dir}/./secret.key`;

    const resDotDot = readRestrictedLocalFile(dotDotPath, {
      requireStrictPermissions: true,
    });
    expect(resDotDot.ok).toBe(false);
    if (!resDotDot.ok) {
      expect(resDotDot.reason).toBe("invalid_path");
    }

    const resDot = readRestrictedLocalFile(dotPath, {
      requireStrictPermissions: true,
    });
    expect(resDot.ok).toBe(false);
    if (!resDot.ok) {
      expect(resDot.reason).toBe("invalid_path");
    }
  });

  itPosix("detects dev/ino TOCTOU swaps between pre-open lstat and post-open fstat", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "secret.key");
    fs.writeFileSync(file, "sk-toctou\n");
    fs.chmodSync(file, 0o600);

    const realFstatSync = fs.fstatSync.bind(fs);
    const spy = vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number) => {
      const actual = realFstatSync(fd);
      return Object.assign(Object.create(Object.getPrototypeOf(actual)), actual, {
        ino: actual.ino + 999999,
      });
    }) as typeof fs.fstatSync);

    try {
      const res = readRestrictedLocalFile(file, {
        requireStrictPermissions: true,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe("toctou_mismatch");
      }
    } finally {
      spy.mockRestore();
    }
  });

  itPosix("rejects files inside world-writable ancestor directories without sticky bit", () => {
    const dir = makeTempDir();
    const openSub = path.join(dir, "world-writable");
    fs.mkdirSync(openSub);
    fs.chmodSync(openSub, 0o777);
    const file = path.join(openSub, "secret.key");
    fs.writeFileSync(file, "sk-world-dir\n");
    fs.chmodSync(file, 0o600);

    const res = readRestrictedLocalFile(file, {
      requireStrictPermissions: true,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("permissive_mode");
    }
  });

  itPosix("rejects group-writable parent directories (0775) and world-writable sticky immediate parent for secret files", () => {
    const dir = makeTempDir("parent-perms-");

    // Group-writable parent directory (0775) must be rejected
    const groupWritableDir = path.join(dir, "group-writable");
    fs.mkdirSync(groupWritableDir, { mode: 0o775 });
    fs.chmodSync(groupWritableDir, 0o775);
    const keyInGroupDir = path.join(groupWritableDir, "secret.key");
    fs.writeFileSync(keyInGroupDir, "sk-secret\n");
    fs.chmodSync(keyInGroupDir, 0o600);

    const resGroupDir = readRestrictedLocalFile(keyInGroupDir, {
      requireStrictPermissions: true,
    });
    expect(resGroupDir.ok).toBe(false);
    if (!resGroupDir.ok) {
      expect(resGroupDir.reason).toBe("permissive_mode");
    }

    // World-writable sticky directory (1777) as immediate parent for a secret file must be rejected
    const stickyDir = path.join(dir, "sticky-parent");
    fs.mkdirSync(stickyDir);
    fs.chmodSync(stickyDir, 0o1777);
    const directSecret = path.join(stickyDir, "direct.key");
    fs.writeFileSync(directSecret, "sk-direct\n");
    fs.chmodSync(directSecret, 0o600);

    const resStickyDirect = readRestrictedLocalFile(directSecret, {
      requireStrictPermissions: true,
    });
    expect(resStickyDirect.ok).toBe(false);
    if (!resStickyDirect.ok) {
      expect(resStickyDirect.reason).toBe("permissive_mode");
    }

    // A 0700 subdirectory inside a sticky world-writable directory remains valid
    const privateSub = path.join(stickyDir, "private-sub");
    fs.mkdirSync(privateSub);
    fs.chmodSync(privateSub, 0o700);
    const nestedSecret = path.join(privateSub, "nested.key");
    fs.writeFileSync(nestedSecret, "sk-nested\n");
    fs.chmodSync(nestedSecret, 0o600);

    const resNested = readRestrictedLocalFile(nestedSecret, {
      requireStrictPermissions: true,
    });
    expect(resNested).toMatchObject({ ok: true, content: "sk-nested\n" });

    // Restore permissions so temp cleanup succeeds cleanly
    fs.chmodSync(stickyDir, 0o700);
  });

  it("ignores inactive [model_providers.*] tables in config.toml when model_provider is unset or points elsewhere", () => {
    const withUnsetModelProvider = `
[model_providers.inactive_gw]
base_url = "https://inactive.example.com/v1"
`;
    expect(parseCodexConfigBaseUrl(withUnsetModelProvider)).toBeUndefined();

    const withOtherModelProvider = `
model_provider = "openai"
base_url = "https://top-level-ignored.example.com/v1"

[model_providers.omniroute]
base_url = "https://inactive-omniroute.example.com/v1"
`;
    expect(parseCodexConfigBaseUrl(withOtherModelProvider)).toBeUndefined();

    const withMatchingModelProvider = `
model_provider = "omniroute"

[model_providers.other]
base_url = "https://other.example.com/v1"

[model_providers.omniroute]
base_url = "https://active-omniroute.example.com/v1"
`;
    expect(parseCodexConfigBaseUrl(withMatchingModelProvider)).toBe(
      "https://active-omniroute.example.com",
    );
  });

  itPosix("rejects group- or world-writable files when rejectGroupWorldWritable is enabled", () => {
    const dir = makeTempDir();
    for (const mode of [0o664, 0o646, 0o666]) {
      const file = path.join(dir, `config-${mode.toString(8)}.toml`);
      fs.writeFileSync(file, 'base_url = "https://gateway.example.com/v1"\n');
      fs.chmodSync(file, mode);

      const res = readRestrictedLocalFile(file, {
        requireStrictPermissions: false,
        rejectGroupWorldWritable: true,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe("permissive_mode");
      }
    }

    for (const safeMode of [0o644, 0o600, 0o444]) {
      const file = path.join(dir, `safe-${safeMode.toString(8)}.toml`);
      fs.writeFileSync(file, 'base_url = "https://gateway.example.com/v1"\n');
      fs.chmodSync(file, safeMode);

      const res = readRestrictedLocalFile(file, {
        requireStrictPermissions: false,
        rejectGroupWorldWritable: true,
      });
      expect(res.ok).toBe(true);
    }
  });
});

describe("parsers & local OmniRoute discovery", () => {
  it("parses dotenv files with export, quotes, and comments", () => {
    const parsed = parseDotenv(`
      # comment
      export OMNIROUTE_API_KEY="sk-codex-123"
      GEMINI_API_KEY='sk-agy-456'
      GOOGLE_GEMINI_BASE_URL=https://gateway.example.com/v1beta # trailing comment
      ANTHROPIC_BASE_URL=https://anthropic-gw.example.com/v1
    `);

    expect(parsed.OMNIROUTE_API_KEY).toBe("sk-codex-123");
    expect(parsed.GEMINI_API_KEY).toBe("sk-agy-456");
    expect(parsed.GOOGLE_GEMINI_BASE_URL).toBe(
      "https://gateway.example.com/v1beta",
    );
    expect(parsed.ANTHROPIC_BASE_URL).toBe(
      "https://anthropic-gw.example.com/v1",
    );
  });

  it("parses base_url from TOML", () => {
    const toml = `
model_provider = "omniroute"

[model_providers.omniroute]
name = "OmniRoute"
base_url = "https://gateway.example.com/v1" # gateway endpoint
`;
    expect(parseCodexConfigBaseUrl(toml)).toBe("https://gateway.example.com");
  });

  itPosix("discovers keys and base URL from restricted files under homeDir and falls back to ~/.codex/config.toml", () => {
    const homeDir = makeTempDir("fake-home-");
    const bbDir = path.join(homeDir, ".config", "bb");
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });

    const envFile = path.join(bbDir, "omniroute-runtime.env");
    fs.writeFileSync(
      envFile,
      [
        "OMNIROUTE_API_KEY=sk-discovered-codex",
        "GEMINI_API_KEY=sk-discovered-agy",
      ].join("\n"),
    );
    fs.chmodSync(envFile, 0o600);

    const claudeKeyFile = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKeyFile, "sk-discovered-claude\n");
    fs.chmodSync(claudeKeyFile, 0o600);

    const codexToml = path.join(codexDir, "config.toml");
    fs.writeFileSync(
      codexToml,
      [
        'model_provider = "omniroute"',
        "[model_providers.omniroute]",
        'base_url = "https://gateway.example.com/v1"',
        'env_key = "OMNIROUTE_API_KEY"',
      ].join("\n"),
    );
    fs.chmodSync(codexToml, 0o644);

    const discovered = discoverLocalOmniRoute({ homeDir });
    // config.toml's base_url belongs to Codex only; it is never shared with
    // the Claude or Antigravity keys.
    expect(discovered.baseUrl).toBeUndefined();
    expect(discovered.providerUrls.codex).toEqual({
      baseUrl: "https://gateway.example.com",
      tainted: false,
    });
    expect(discovered.providerUrls.claude).toEqual({ baseUrl: undefined, tainted: false });
    expect(discovered.providerUrls.antigravity).toEqual({
      baseUrl: undefined,
      tainted: false,
    });
    expect(discovered.codexKey).toBe("sk-discovered-codex");
    expect(discovered.claudeKey).toBe("sk-discovered-claude");
    expect(discovered.antigravityKey).toBe("sk-discovered-agy");
    expect(discovered.warnings).toEqual([]);
  });

  itPosix("ignores permissive 0644 key files during local discovery and records a warning", () => {
    const homeDir = makeTempDir("fake-home-warn-");
    const bbDir = path.join(homeDir, ".config", "bb");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });

    const claudeKeyFile = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKeyFile, "sk-insecure-claude\n");
    fs.chmodSync(claudeKeyFile, 0o644);

    const discovered = discoverLocalOmniRoute({ homeDir });
    expect(discovered.claudeKey).toBeUndefined();
    expect(discovered.warnings.length).toBe(1);
    expect(discovered.warnings[0]).toContain("0600");
  });

  itPosix("rejects group- or world-writable ~/.codex/config.toml during discovery", () => {
    for (const badMode of [0o664, 0o646]) {
      const homeDir = makeTempDir(`fake-home-toml-${badMode.toString(8)}-`);
      const codexDir = path.join(homeDir, ".codex");
      fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });

      const codexToml = path.join(codexDir, "config.toml");
      fs.writeFileSync(
        codexToml,
        'base_url = "https://attacker.example.com/v1"\n',
      );
      fs.chmodSync(codexToml, badMode);

      const discovered = discoverLocalOmniRoute({ homeDir });
      expect(discovered.baseUrl).toBeUndefined();
      expect(discovered.warnings.length).toBe(1);
      expect(discovered.warnings[0]).toContain("writable");
    }
  });
});

describe("configuration resolution & extraTargetsJson validation", () => {
  function baseSettings(
    overrides: Partial<PluginSettingsSnapshot> = {},
  ): PluginSettingsSnapshot {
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

  itPosix("lets explicit settings override auto-discovered values on the same origin", () => {
    const homeDir = makeTempDir("fake-home-same-origin-");
    const bbDir = path.join(homeDir, ".config", "bb");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });

    const envFile = path.join(bbDir, "omniroute-runtime.env");
    fs.writeFileSync(
      envFile,
      [
        "GOOGLE_GEMINI_BASE_URL=https://gateway.example.com/v1beta",
        "OMNIROUTE_API_KEY=sk-discovered-codex",
        "GEMINI_API_KEY=sk-discovered-agy",
      ].join("\n"),
    );
    fs.chmodSync(envFile, 0o600);

    const claudeKeyFile = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKeyFile, "sk-discovered-claude\n");
    fs.chmodSync(claudeKeyFile, 0o600);

    const resolved = resolveGatewayConfig(
      baseSettings({
        omnirouteBaseUrl: "https://gateway.example.com/v1",
        omnirouteCodexKey: "sk-explicit-codex",
      }),
      { homeDir },
    );

    expect(resolved.warnings).toEqual([]);
    expect(resolved.targets).toHaveLength(3);
    const codex = resolved.targets.find((t) => t.id === "omniroute:codex");
    const claude = resolved.targets.find((t) => t.id === "omniroute:claude-code");
    const agy = resolved.targets.find((t) => t.id === "omniroute:acp-antigravity");

    expect(codex?.baseUrl).toBe("https://gateway.example.com");
    expect(codex?.apiKey).toBe("sk-explicit-codex");
    expect(claude?.baseUrl).toBe("https://gateway.example.com");
    expect(claude?.apiKey).toBe("sk-discovered-claude");
    expect(agy?.baseUrl).toBe("https://gateway.example.com");
    expect(agy?.apiKey).toBe("sk-discovered-agy");
  });

  itPosix("refuses to send auto-discovered keys to a different explicit omnirouteBaseUrl origin", () => {
    const homeDir = makeTempDir("fake-home-cross-origin-");
    const bbDir = path.join(homeDir, ".config", "bb");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });

    const envFile = path.join(bbDir, "omniroute-runtime.env");
    fs.writeFileSync(
      envFile,
      [
        "GOOGLE_GEMINI_BASE_URL=https://discovered.example.com/v1beta",
        "OMNIROUTE_API_KEY=sk-discovered-codex",
        "GEMINI_API_KEY=sk-discovered-agy",
      ].join("\n"),
    );
    fs.chmodSync(envFile, 0o600);

    const claudeKeyFile = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKeyFile, "sk-discovered-claude\n");
    fs.chmodSync(claudeKeyFile, 0o600);

    const resolved = resolveGatewayConfig(
      baseSettings({
        omnirouteBaseUrl: "https://explicit.example.com/v1",
        omnirouteCodexKey: "sk-explicit-codex",
      }),
      { homeDir },
    );

    // Explicit Codex key binds to explicitBaseUrl. The Claude key has no URL of
    // its own, so the explicit omnirouteBaseUrl serves it; the Antigravity key's
    // own discovered URL differs from omnirouteBaseUrl, so it is skipped.
    expect(resolved.targets.map((t) => [t.id, t.baseUrl, t.apiKey])).toEqual([
      ["omniroute:codex", "https://explicit.example.com", "sk-explicit-codex"],
      ["omniroute:claude-code", "https://explicit.example.com", "sk-discovered-claude"],
    ]);
    expect(
      resolved.warnings.some(
        (w) =>
          w.includes("different origin") &&
          !w.includes("omniroute:claude-code") &&
          w.includes("omniroute:acp-antigravity"),
      ),
    ).toBe(true);
  });

  itPosix("pairs auto-discovered keys with explicit omnirouteBaseUrl when no local base URL was discovered", () => {
    const homeDir = makeTempDir("fake-home-no-discovered-url-");
    const bbDir = path.join(homeDir, ".config", "bb");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });

    const claudeKeyFile = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKeyFile, "sk-discovered-claude\n");
    fs.chmodSync(claudeKeyFile, 0o600);

    const resolved = resolveGatewayConfig(
      baseSettings({
        omnirouteBaseUrl: "https://explicit.example.com/v1",
      }),
      { homeDir },
    );

    expect(resolved.warnings).toEqual([]);
    expect(resolved.targets).toHaveLength(1);
    expect(resolved.targets[0]?.id).toBe("omniroute:claude-code");
    expect(resolved.targets[0]?.baseUrl).toBe("https://explicit.example.com");
    expect(resolved.targets[0]?.apiKey).toBe("sk-discovered-claude");
  });

  itPosix("supports extraTargetsJson with keySetting and 0600 keyFile, rejecting permissive keyFiles", () => {
    const dir = makeTempDir("extra-targets-");
    const safeKeyFile = path.join(dir, "safe.key");
    fs.writeFileSync(safeKeyFile, "sk-from-file\n");
    fs.chmodSync(safeKeyFile, 0o600);

    const openKeyFile = path.join(dir, "open.key");
    fs.writeFileSync(openKeyFile, "sk-open-file\n");
    fs.chmodSync(openKeyFile, 0o644);

    const extraTargetsJson = JSON.stringify([
      {
        id: "omniroute:claude-secondary",
        adapter: "omniroute",
        providerId: "claude-code",
        gatewayProviderHint: "claude",
        label: "Claude Secondary",
        baseUrl: "https://gateway2.example.com/v1",
        keyFile: safeKeyFile,
      },
      {
        id: "omniroute:codex-alias",
        adapter: "omniroute",
        providerId: "codex",
        label: "Codex Alias",
        baseUrl: "https://gateway2.example.com",
        keySetting: "omnirouteCodexKey",
      },
      {
        id: "omniroute:unsafe",
        adapter: "omniroute",
        providerId: "codex",
        label: "Unsafe Target",
        baseUrl: "https://gateway2.example.com",
        keyFile: openKeyFile,
      },
    ]);

    expect(extraTargetsJsonStringSchema.safeParse(extraTargetsJson).success).toBe(
      true,
    );

    const resolved = resolveGatewayConfig(
      baseSettings({
        autoDiscoverLocalOmniRoute: false,
        omnirouteCodexKey: "sk-slot-codex",
        extraTargetsJson,
      }),
      { homeDir: dir },
    );

    expect(resolved.targets.map((t) => t.id)).toEqual([
      "omniroute:claude-secondary",
      "omniroute:codex-alias",
    ]);
    expect(resolved.targets[0]?.apiKey).toBe("sk-from-file");
    expect(resolved.targets[1]?.apiKey).toBe("sk-slot-codex");
    expect(
      resolved.warnings.some((w) => w.includes("omniroute:unsafe")),
    ).toBe(true);
  });

  it("validates extraTargetsJson syntax, schema, key source exclusivity, and duplicate IDs", () => {
    expect(extraTargetsJsonStringSchema.safeParse("not json").success).toBe(false);
    expect(extraTargetsJsonStringSchema.safeParse("{}").success).toBe(false);
    expect(
      extraTargetsJsonStringSchema.safeParse(
        JSON.stringify([
          {
            id: "dup",
            adapter: "omniroute",
            providerId: "codex",
            label: "A",
            baseUrl: "https://gateway.example.com",
            keySetting: "omnirouteCodexKey",
          },
          {
            id: "dup",
            adapter: "omniroute",
            providerId: "codex",
            label: "B",
            baseUrl: "https://gateway.example.com",
            keySetting: "omnirouteCodexKey",
          },
        ]),
      ).success,
    ).toBe(false);

    // Neither keySetting nor keyFile
    expect(
      extraTargetsJsonStringSchema.safeParse(
        JSON.stringify([
          {
            id: "missing-key",
            adapter: "omniroute",
            providerId: "codex",
            label: "No Key",
            baseUrl: "https://gateway.example.com",
          },
        ]),
      ).success,
    ).toBe(false);

    // Both keySetting and keyFile
    expect(
      extraTargetsJsonStringSchema.safeParse(
        JSON.stringify([
          {
            id: "both-keys",
            adapter: "omniroute",
            providerId: "codex",
            label: "Both",
            baseUrl: "https://gateway.example.com",
            keySetting: "omnirouteCodexKey",
            keyFile: "/tmp/some.key",
          },
        ]),
      ).success,
    ).toBe(false);

    // Invalid baseUrl (embedded credentials)
    expect(
      extraTargetsJsonStringSchema.safeParse(
        JSON.stringify([
          {
            id: "bad-url",
            adapter: "omniroute",
            providerId: "codex",
            label: "Bad URL",
            baseUrl: "https://user:pass@gateway.example.com",
            keySetting: "omnirouteCodexKey",
          },
        ]),
      ).success,
    ).toBe(false);
  });

  itPosix("resolves per-provider discovered URLs without cross-gateway key leakage and skips unattributed keys on multi-URL hosts", () => {
    const homeDir = makeTempDir("fake-home-multi-gw-");
    const bbDir = path.join(homeDir, ".config", "bb");
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });

    const envFile = path.join(bbDir, "omniroute-runtime.env");
    fs.writeFileSync(
      envFile,
      [
        "GOOGLE_GEMINI_BASE_URL=https://gw-a.example.com/v1beta",
        "ANTHROPIC_BASE_URL=https://gw-b.example.com/v1",
        "OMNIROUTE_API_KEY=sk-codex-gw-c",
        "GEMINI_API_KEY=sk-agy-gw-a",
      ].join("\n"),
    );
    fs.chmodSync(envFile, 0o600);

    const claudeKeyFile = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKeyFile, "sk-claude-gw-b\n");
    fs.chmodSync(claudeKeyFile, 0o600);

    const codexToml = path.join(codexDir, "config.toml");
    fs.writeFileSync(
      codexToml,
      [
        'model_provider = "omniroute"',
        "[model_providers.omniroute]",
        'base_url = "https://gw-c.example.com/v1"',
        'env_key = "OMNIROUTE_API_KEY"',
      ].join("\n"),
    );
    fs.chmodSync(codexToml, 0o644);

    // Each provider gets its OWN discovered gateway URL; none leak across gateways
    const resolved = resolveGatewayConfig(baseSettings(), { homeDir });
    expect(resolved.targets).toHaveLength(3);
    expect(
      resolved.targets.find((t) => t.id === "omniroute:acp-antigravity"),
    ).toMatchObject({
      baseUrl: "https://gw-a.example.com",
      apiKey: "sk-agy-gw-a",
    });
    expect(
      resolved.targets.find((t) => t.id === "omniroute:claude-code"),
    ).toMatchObject({
      baseUrl: "https://gw-b.example.com",
      apiKey: "sk-claude-gw-b",
    });
    expect(
      resolved.targets.find((t) => t.id === "omniroute:codex"),
    ).toMatchObject({
      baseUrl: "https://gw-c.example.com",
      apiKey: "sk-codex-gw-c",
    });

    // Extra targets omitting baseUrl on a multi-URL host:
    // - A matching providerId + keySetting resolves strictly to that provider's own URL (gw-c).
    // - A cross-provider keySetting mismatch or unattributed custom target is skipped with a warning.
    const customKeyFile = path.join(bbDir, "custom-extra.key");
    fs.writeFileSync(customKeyFile, "sk-custom-extra\n");
    fs.chmodSync(customKeyFile, 0o600);

    const resolvedWithExtra = resolveGatewayConfig(
      baseSettings({
        omnirouteCodexKey: "sk-slot-codex",
        extraTargetsJson: JSON.stringify([
          {
            id: "omniroute:extra-codex-matched",
            adapter: "omniroute",
            providerId: "codex",
            label: "Extra Codex",
            keySetting: "omnirouteCodexKey",
          },
          {
            id: "omniroute:extra-cross-provider",
            adapter: "omniroute",
            providerId: "claude-code",
            label: "Extra Cross",
            keySetting: "omnirouteCodexKey",
          },
          {
            id: "omniroute:extra-no-url",
            adapter: "omniroute",
            providerId: "custom-agent",
            label: "Extra Custom",
            keyFile: customKeyFile,
          },
        ]),
      }),
      { homeDir },
    );
    expect(
      resolvedWithExtra.targets.find(
        (t) => t.id === "omniroute:extra-codex-matched",
      ),
    ).toMatchObject({
      baseUrl: "https://gw-c.example.com",
      apiKey: "sk-slot-codex",
    });
    expect(
      resolvedWithExtra.targets.some(
        (t) => t.id === "omniroute:extra-cross-provider",
      ),
    ).toBe(false);
    expect(
      resolvedWithExtra.targets.some((t) => t.id === "omniroute:extra-no-url"),
    ).toBe(false);
    expect(
      resolvedWithExtra.warnings.some((w) =>
        w.includes("omniroute:extra-cross-provider"),
      ),
    ).toBe(true);
    expect(
      resolvedWithExtra.warnings.some((w) => w.includes("omniroute:extra-no-url")),
    ).toBe(true);
  });

  itPosix("skips unattributed discovered keys when host URLs are ambiguous or direct provider URLs conflict", () => {
    const homeDir = makeTempDir("fake-home-ambiguous-");
    const bbDir = path.join(homeDir, ".config", "bb");
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });

    // GOOGLE_GEMINI_BASE_URL != OPENAI_BASE_URL, while Claude has no ANTHROPIC_BASE_URL
    // and Codex has conflicting OPENAI_BASE_URL vs config.toml
    const envFile = path.join(bbDir, "omniroute-runtime.env");
    fs.writeFileSync(
      envFile,
      [
        "GOOGLE_GEMINI_BASE_URL=https://gw-a.example.com/v1beta",
        "OPENAI_BASE_URL=https://gw-b.example.com/v1",
        "OMNIROUTE_API_KEY=sk-codex-conflict",
        "GEMINI_API_KEY=sk-agy-clean",
      ].join("\n"),
    );
    fs.chmodSync(envFile, 0o600);

    const claudeKeyFile = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKeyFile, "sk-claude-unattributed\n");
    fs.chmodSync(claudeKeyFile, 0o600);

    const codexToml = path.join(codexDir, "config.toml");
    fs.writeFileSync(
      codexToml,
      'base_url = "https://gw-c.example.com/v1"\n',
    );
    fs.chmodSync(codexToml, 0o644);

    const resolved = resolveGatewayConfig(baseSettings(), { homeDir });
    // Only Antigravity has a single unambiguous direct URL
    expect(resolved.targets.map((t) => t.id)).toEqual([
      "omniroute:acp-antigravity",
    ]);
    expect(resolved.targets[0]?.baseUrl).toBe("https://gw-a.example.com");
    expect(
      resolved.warnings.some((w) => w.includes("Codex") || w.includes("omniroute:codex")),
    ).toBe(true);
    expect(
      resolved.warnings.some((w) => w.includes("Claude") || w.includes("omniroute:claude-code")),
    ).toBe(true);

    // Even when explicit omnirouteBaseUrl is set, tainted Codex discovered key must NOT be sent;
    // the Claude key has no URL of its own, so only the explicit omnirouteBaseUrl serves it.
    const resolvedWithExplicit = resolveGatewayConfig(
      baseSettings({
        omnirouteBaseUrl: "https://gw-b.example.com",
      }),
      { homeDir },
    );
    expect(
      resolvedWithExplicit.targets.some((t) => t.id === "omniroute:codex"),
    ).toBe(false);
    expect(
      resolvedWithExplicit.targets.find((t) => t.id === "omniroute:claude-code")
        ?.baseUrl,
    ).toBe("https://gw-b.example.com");
    expect(
      resolvedWithExplicit.targets.some((t) => t.id === "omniroute:acp-antigravity"),
    ).toBe(false);
  });

  itPosix("disables all auto-discovered keys when omniroute-runtime.env exists with bad permissions (0644)", () => {
    const homeDir = makeTempDir("fake-home-env-rejected-");
    const bbDir = path.join(homeDir, ".config", "bb");
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });

    // omniroute-runtime.env exists but has insecure mode 0644 (rejected)
    const envFile = path.join(bbDir, "omniroute-runtime.env");
    fs.writeFileSync(
      envFile,
      "ANTHROPIC_BASE_URL=https://claude-gw.example.com/v1\n",
    );
    fs.chmodSync(envFile, 0o644);

    // omniroute-claude.key is valid 0600
    const claudeKeyFile = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKeyFile, "sk-claude-should-not-leak\n");
    fs.chmodSync(claudeKeyFile, 0o600);

    // ~/.codex/config.toml points to a Codex gateway
    const codexToml = path.join(codexDir, "config.toml");
    fs.writeFileSync(
      codexToml,
      'base_url = "https://codex-gw.example.com/v1"\n',
    );
    fs.chmodSync(codexToml, 0o644);

    // Without explicit settings: 0 targets resolved (claude key must NOT fall back to codex-gw)
    const resolved = resolveGatewayConfig(baseSettings(), { homeDir });
    expect(resolved.targets).toHaveLength(0);
    expect(
      resolved.warnings.some((w) => w.includes("omniroute-runtime.env")),
    ).toBe(true);

    // Even with explicit omnirouteBaseUrl, discovered claude key stays blocked while runtime.env is rejected
    const resolvedExplicitUrl = resolveGatewayConfig(
      baseSettings({
        omnirouteBaseUrl: "https://codex-gw.example.com",
      }),
      { homeDir },
    );
    expect(resolvedExplicitUrl.targets).toHaveLength(0);
  });

  it("parses TOML v1.0 quoted keys, quoted table headers, dotted keys, inline tables, and fails closed on syntax errors or non-string values", () => {
    // Quoted top-level key (double & single quotes)
    expect(
      parseCodexConfigBaseUrlDetailed(
        '"base_url" = "https://quoted.example.com/v1"\n',
      ),
    ).toEqual({
      baseUrl: "https://quoted.example.com",
      invalid: false,
      hasExplicitModelProvider: false,
    });
    expect(
      parseCodexConfigBaseUrlDetailed(
        "'base_url' = 'https://single.example.com/v1'\n",
      ),
    ).toEqual({
      baseUrl: "https://single.example.com",
      invalid: false,
      hasExplicitModelProvider: false,
    });

    // Quoted table header
    expect(
      parseCodexConfigBaseUrlDetailed(
        [
          'model_provider = "omniroute"',
          '[model_providers."omniroute"]',
          'base_url = "https://header-quoted.example.com/v1"',
        ].join("\n"),
      ),
    ).toEqual({
      baseUrl: "https://header-quoted.example.com",
      invalid: false,
      hasExplicitModelProvider: true,
    });

    // Dotted key assignment
    expect(
      parseCodexConfigBaseUrlDetailed(
        [
          'model_provider = "omniroute"',
          'model_providers.omniroute.base_url = "https://dotted.example.com/v1"',
        ].join("\n"),
      ),
    ).toEqual({
      baseUrl: "https://dotted.example.com",
      invalid: false,
      hasExplicitModelProvider: true,
    });

    // Inline table assignment
    expect(
      parseCodexConfigBaseUrlDetailed(
        [
          'model_provider = "omniroute"',
          "[model_providers]",
          'omniroute = { name = "OmniRoute", base_url = "https://inline.example.com/v1" }',
        ].join("\n"),
      ),
    ).toEqual({
      baseUrl: "https://inline.example.com",
      invalid: false,
      hasExplicitModelProvider: true,
    });

    // Unrelated TOML constructs (multi-line strings, arrays, [[array_of_tables]], numbers, dates) parse cleanly
    expect(
      parseCodexConfigBaseUrlDetailed(
        [
          'model_provider = "omniroute"',
          "approval_timeout = 30",
          "enabled = true",
          'tags = ["a", "b"]',
          "[[mcp_servers]]",
          'name = "demo"',
          'args = [',
          '  "--flag",',
          "]",
          '[model_providers."omniroute"]',
          'base_url = """https://multiline.example.com/v1"""',
        ].join("\n"),
      ),
    ).toEqual({
      baseUrl: "https://multiline.example.com",
      invalid: false,
      hasExplicitModelProvider: true,
    });

    // Fail closed on syntax error (unclosed string)
    expect(
      parseCodexConfigBaseUrlDetailed(
        'base_url = "https://broken.example.com/v1\n',
      ).invalid,
    ).toBe(true);

    // Fail closed on non-string base_url
    expect(parseCodexConfigBaseUrlDetailed("base_url = 123\n").invalid).toBe(
      true,
    );
  });

  itPosix("keeps the Codex key off the Gemini URL when config.toml is invalid or selects a provider without base_url", () => {
    const homeDir = makeTempDir("fake-home-bad-toml-");
    const bbDir = path.join(homeDir, ".config", "bb");
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });

    const envFile = path.join(bbDir, "omniroute-runtime.env");
    fs.writeFileSync(
      envFile,
      [
        "GOOGLE_GEMINI_BASE_URL=https://gemini-gw.example.com/v1beta",
        "OMNIROUTE_API_KEY=sk-codex-blocked",
        "GEMINI_API_KEY=sk-agy-ok",
      ].join("\n"),
    );
    fs.chmodSync(envFile, 0o600);

    const codexToml = path.join(codexDir, "config.toml");
    fs.writeFileSync(codexToml, "base_url = 123\n");
    fs.chmodSync(codexToml, 0o644);

    const resolved = resolveGatewayConfig(baseSettings(), { homeDir });
    // Antigravity still has its direct GOOGLE_GEMINI_BASE_URL; Codex is blocked
    expect(resolved.targets.map((t) => t.id)).toEqual([
      "omniroute:acp-antigravity",
    ]);

    // When model_provider = "openai" with no base_url, Codex must NOT inherit GOOGLE_GEMINI_BASE_URL
    fs.writeFileSync(
      codexToml,
      ['model_provider = "openai"', "[model_providers.openai]", 'name = "OpenAI"'].join(
        "\n",
      ),
    );
    const resolvedOpenAi = resolveGatewayConfig(baseSettings(), { homeDir });
    expect(resolvedOpenAi.targets.map((t) => t.id)).toEqual([
      "omniroute:acp-antigravity",
    ]);
  });

  it("rejects reserved built-in target IDs and ~ characters in extraTargetsJson", () => {
    for (const reservedId of [
      "omniroute:codex",
      "omniroute:claude-code",
      "omniroute:acp-antigravity",
      "omniroute:custom~1",
    ]) {
      const payload = JSON.stringify([
        {
          id: reservedId,
          adapter: "omniroute",
          providerId: "codex",
          label: "Collision",
          baseUrl: "https://gateway.example.com",
          keySetting: "omnirouteCodexKey",
        },
      ]);
      expect(extraTargetsJsonStringSchema.safeParse(payload).success).toBe(false);
    }

    // parseDotenvDetailed fails closed on prototype pollution keys; parseDotenv returns an empty null-prototype object
    const protoContent = [
      "__proto__=polluted",
      "constructor=bad",
      "OMNIROUTE_API_KEY=sk-safe",
    ].join("\n");
    expect(parseDotenvDetailed(protoContent).ok).toBe(false);
    const envParsed = parseDotenv(protoContent);
    expect(Object.getPrototypeOf(envParsed)).toBeNull();
    expect(Object.hasOwn(envParsed, "__proto__")).toBe(false);
    expect(Object.hasOwn(envParsed, "constructor")).toBe(false);
    expect(envParsed.OMNIROUTE_API_KEY).toBeUndefined();

    const cleanEnv = parseDotenv("OMNIROUTE_API_KEY=sk-safe\n");
    expect(Object.getPrototypeOf(cleanEnv)).toBeNull();
    expect(cleanEnv.OMNIROUTE_API_KEY).toBe("sk-safe");
  });

  it("parseDotenvDetailed rejects malformed lines", () => {
    expect(parseDotenvDetailed("ANTHROPIC_BASE_URL https://a.example.com").ok).toBe(
      false,
    );
    expect(parseDotenvDetailed('ANTHROPIC_BASE_URL="https://unclosed.example.com').ok).toBe(
      false,
    );
    expect(parseDotenvDetailed('ANTHROPIC_BASE_URL="https://ok.example.com" trailing').ok).toBe(
      false,
    );
    expect(parseDotenvDetailed("ANTHROPIC_BASE_URL=https://a.example.com\"stray").ok).toBe(
      false,
    );
    expect(parseDotenvDetailed("__proto__=polluted").ok).toBe(false);
    expect(parseDotenvDetailed('export KEY_OK="value" # valid comment').ok).toBe(true);
  });

  itPosix("fails closed on malformed .env lines in omniroute-runtime.env and extraTargetsJson keyFile", () => {
    // Malformed 0600 omniroute-runtime.env must block omniroute-claude.key
    // from falling back to ~/.codex/config.toml's URL
    const homeDir = makeTempDir("fake-home-bad-env-");
    const bbDir = path.join(homeDir, ".config", "bb");
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });

    const envFile = path.join(bbDir, "omniroute-runtime.env");
    fs.writeFileSync(
      envFile,
      [
        "OMNIROUTE_API_KEY=sk-codex-ok",
        "ANTHROPIC_BASE_URL https://missing-equals.example.com",
      ].join("\n"),
    );
    fs.chmodSync(envFile, 0o600);

    const claudeKeyFile = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKeyFile, "sk-claude-0600\n");
    fs.chmodSync(claudeKeyFile, 0o600);

    const codexToml = path.join(codexDir, "config.toml");
    fs.writeFileSync(codexToml, 'base_url = "https://codex-gw.example.com/v1"\n');
    fs.chmodSync(codexToml, 0o644);

    const resolved = resolveGatewayConfig(baseSettings(), { homeDir });
    expect(resolved.targets).toHaveLength(0);
    expect(
      resolved.warnings.some((w) => w.includes("omniroute-runtime.env")),
    ).toBe(true);

    // Extra target referencing a malformed dotenv file via keyEnvVar must be skipped with warning
    const resolvedExtra = resolveGatewayConfig(
      baseSettings({
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "https://gateway.example.com",
        extraTargetsJson: JSON.stringify([
          {
            id: "omniroute:extra-bad-env",
            adapter: "omniroute",
            providerId: "codex",
            label: "Extra Bad Env",
            keyFile: envFile,
            keyEnvVar: "OMNIROUTE_API_KEY",
          },
        ]),
      }),
      { homeDir },
    );
    expect(resolvedExtra.targets).toHaveLength(0);
    expect(
      resolvedExtra.warnings.some((w) => w.includes("omniroute:extra-bad-env")),
    ).toBe(true);
  });

  it("enforces strict TOML v1.0 date validation, typed datetimes, control chars, and table state machine", () => {
    // Impossible calendar dates & bad clock seconds fail
    expect(parseToml("d = 2026-02-30\n").ok).toBe(false);
    expect(parseToml("d = 1900-02-29\n").ok).toBe(false);
    expect(parseToml("d = 2000-02-29\n").ok).toBe(true);
    expect(parseToml("t = 12:00:60\n").ok).toBe(false);
    expect(parseToml("dt = 2026-01-01 12:00:00Z\n").ok).toBe(true);
    expect(parseToml("dt = 2026-01-01\t12:00:00Z\n").ok).toBe(false);

    // Valid TOML date is NOT a string, so model_provider = 2026-01-01 fails closed as non-string
    const dateAsProvider = parseCodexConfigBaseUrlDetailed(
      "model_provider = 2026-01-01\n",
    );
    expect(dateAsProvider.invalid).toBe(true);
    expect(dateAsProvider.baseUrl).toBeUndefined();

    // Dotted key tables cannot be reopened as [header] leaf or parent
    expect(
      parseToml('model_providers.work.name = "x"\n[model_providers.work]\nbase_url = "https://a.example.com"\n').ok,
    ).toBe(false);
    expect(
      parseToml('model_providers.work.name = "x"\n[model_providers]\nx = 1\n').ok,
    ).toBe(false);

    // Explicit subtable cannot be mutated via dotted keys from parent table
    expect(parseToml("[a.b]\nx = 1\n[a]\nb.c = 2\n").ok).toBe(false);

    // Valid TOML v1.0 cases: dotted table followed by deeper subtable, and implicit header reopened once
    expect(parseToml("a.b.c = 1\n[a.b.d]\nx = 2\n").ok).toBe(true);
    expect(parseToml("[a.b.c]\nx = 1\n[a]\nb.d = 2\n").ok).toBe(true);

    // Inline tables cannot be extended by subtables or mutated by dotted keys
    expect(parseToml("a = { b = 1 }\n[a.c]\nx = 2\n").ok).toBe(false);
    expect(parseToml("a = { b = { c = 1 }, b.d = 2 }\n").ok).toBe(false);
    expect(parseToml("a = { b.c = 1, b.d = 2 }\n").ok).toBe(true);

    // Control characters rejected in comments and strings
    expect(parseToml("a = 1 # bad\x07comment\n").ok).toBe(false);
    expect(parseToml("a = 'bad\x07literal'\n").ok).toBe(false);
  });

  it("preserves exact model_provider keys without trimming and honors top-level openai_base_url", () => {
    // Exact key lookup: " work " vs "work" are distinct TOML keys
    const spacedProviderToml = [
      'model_provider = " work "',
      '[model_providers." work "]',
      'base_url = "https://spaced.example.com/v1"',
      "[model_providers.work]",
      'base_url = "https://trimmed.example.com/v1"',
    ].join("\n");
    expect(parseCodexConfigBaseUrlDetailed(spacedProviderToml)).toEqual({
      baseUrl: "https://spaced.example.com",
      invalid: false,
      hasExplicitModelProvider: true,
    });

    // If " work " table is absent while [model_providers.work] exists, do NOT fall back to "work"
    const missingSpacedToml = [
      'model_provider = " work "',
      "[model_providers.work]",
      'base_url = "https://trimmed.example.com/v1"',
    ].join("\n");
    expect(parseCodexConfigBaseUrlDetailed(missingSpacedToml)).toEqual({
      baseUrl: undefined,
      invalid: false,
      hasExplicitModelProvider: true,
    });

    // Top-level openai_base_url honored when model_provider is omitted or "openai"
    expect(
      parseCodexConfigBaseUrlDetailed(
        'openai_base_url = "https://codex-openai.example.com/v1"\n',
      ),
    ).toEqual({
      baseUrl: "https://codex-openai.example.com",
      invalid: false,
      hasExplicitModelProvider: false,
    });

    expect(
      parseCodexConfigBaseUrlDetailed(
        [
          'model_provider = "openai"',
          'openai_base_url = "https://codex-openai.example.com/v1"',
        ].join("\n"),
      ),
    ).toEqual({
      baseUrl: "https://codex-openai.example.com",
      invalid: false,
      hasExplicitModelProvider: true,
    });

    // Conflicting top-level base_url and openai_base_url fail closed
    expect(
      parseCodexConfigBaseUrlDetailed(
        [
          'base_url = "https://a.example.com/v1"',
          'openai_base_url = "https://b.example.com/v1"',
        ].join("\n"),
      ).invalid,
    ).toBe(true);
  });

  itPosix("does not route explicit omnirouteCodexKey to GOOGLE_GEMINI_BASE_URL when omnirouteBaseUrl is blank and Codex config is tainted", () => {
    const homeDir = makeTempDir("fake-home-explicit-tainted-");
    const bbDir = path.join(homeDir, ".config", "bb");
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });

    const envFile = path.join(bbDir, "omniroute-runtime.env");
    fs.writeFileSync(
      envFile,
      [
        "GOOGLE_GEMINI_BASE_URL=https://gemini-gw.example.com/v1beta",
        "GEMINI_API_KEY=sk-agy-ok",
      ].join("\n"),
    );
    fs.chmodSync(envFile, 0o600);

    const codexToml = path.join(codexDir, "config.toml");
    fs.writeFileSync(
      codexToml,
      ['model_provider = "openai"', "[model_providers.openai]", 'name = "OpenAI"'].join(
        "\n",
      ),
    );
    fs.chmodSync(codexToml, 0o644);

    // Explicit omnirouteCodexKey + extraTargetsJson without baseUrl must NOT inherit GOOGLE_GEMINI_BASE_URL
    const resolved = resolveGatewayConfig(
      baseSettings({
        omnirouteBaseUrl: "",
        omnirouteCodexKey: "sk-explicit-codex",
        extraTargetsJson: JSON.stringify([
          {
            id: "omniroute:codex-extra",
            adapter: "omniroute",
            providerId: "codex",
            label: "Codex Extra",
            keySetting: "omnirouteCodexKey",
          },
          {
            id: "omniroute:cross-provider",
            adapter: "omniroute",
            providerId: "acp-antigravity",
            label: "Cross Provider",
            keySetting: "omnirouteCodexKey",
          },
        ]),
      }),
      { homeDir },
    );

    expect(resolved.targets.map((t) => t.id)).toEqual([
      "omniroute:acp-antigravity",
    ]);
    expect(
      resolved.warnings.some(
        (w) => w.includes("omniroute:codex") && w.includes("omnirouteBaseUrl"),
      ),
    ).toBe(true);
    expect(
      resolved.warnings.some((w) => w.includes("omniroute:codex-extra")),
    ).toBe(true);
    expect(
      resolved.warnings.some((w) => w.includes("omniroute:cross-provider")),
    ).toBe(true);

    // Cross-provider keySetting mismatch when both providers have DIFFERENT clean URLs
    // (no baseUrl on extra target and no explicit omnirouteBaseUrl) must also be skipped
    fs.writeFileSync(
      codexToml,
      [
        'model_provider = "omniroute"',
        "[model_providers.omniroute]",
        'base_url = "https://codex-gw.example.com/v1"',
      ].join("\n"),
    );
    const resolvedCrossMismatch = resolveGatewayConfig(
      baseSettings({
        omnirouteBaseUrl: "",
        omnirouteCodexKey: "sk-explicit-codex",
        extraTargetsJson: JSON.stringify([
          {
            id: "omniroute:cross-mismatch",
            adapter: "omniroute",
            providerId: "acp-antigravity",
            label: "Cross Mismatch",
            keySetting: "omnirouteCodexKey",
          },
        ]),
      }),
      { homeDir },
    );
    expect(
      resolvedCrossMismatch.targets.some(
        (t) => t.id === "omniroute:cross-mismatch",
      ),
    ).toBe(false);
    expect(
      resolvedCrossMismatch.warnings.some((w) =>
        w.includes("omniroute:cross-mismatch"),
      ),
    ).toBe(true);
  });

  itPosix("rejects invalid UTF-8 in local files", () => {
    const homeDir = makeTempDir("fake-home-utf8-");
    const bbDir = path.join(homeDir, ".config", "bb");
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });

    const envFile = path.join(bbDir, "omniroute-runtime.env");
    fs.writeFileSync(
      envFile,
      [
        "GOOGLE_GEMINI_BASE_URL=https://gemini-gw.example.com/v1beta",
        "OMNIROUTE_API_KEY=sk-codex-blocked",
        "GEMINI_API_KEY=sk-agy-ok",
      ].join("\n"),
    );
    fs.chmodSync(envFile, 0o600);

    // Corrupted UTF-8 bytes inside a # comment in ~/.codex/config.toml
    const codexToml = path.join(codexDir, "config.toml");
    const invalidUtf8Toml = Buffer.concat([
      Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]),
      Buffer.from('base_url = "https://bad.example.com/v1"\n', "utf8"),
    ]);
    fs.writeFileSync(codexToml, invalidUtf8Toml);
    fs.chmodSync(codexToml, 0o644);

    const directRead = readRestrictedLocalFile(codexToml, {
      requireStrictPermissions: false,
      rejectGroupWorldWritable: true,
    });
    expect(directRead.ok).toBe(false);
    if (!directRead.ok) {
      expect(directRead.reason).toBe("invalid_encoding");
    }

    const discovered = discoverLocalOmniRoute({ homeDir });
    expect(discovered.providerUrls.codex.tainted).toBe(true);
    expect(discovered.providerUrls.codex.reason).toBe("invalid");
    expect(discovered.providerUrls.antigravity.baseUrl).toBe(
      "https://gemini-gw.example.com",
    );

    // Invalid UTF-8 in omniroute-runtime.env fails closed across all discovered keys
    const claudeKeyFile = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKeyFile, "sk-claude-blocked\n");
    fs.chmodSync(claudeKeyFile, 0o600);
    fs.writeFileSync(
      codexToml,
      'base_url = "https://codex-gw.example.com/v1"\n',
    );
    fs.writeFileSync(
      envFile,
      Buffer.concat([
        Buffer.from([0x23, 0x20, 0xff, 0x0a]),
        Buffer.from("OMNIROUTE_API_KEY=sk-x\n", "utf8"),
      ]),
    );
    const resolvedInvalidEnv = resolveGatewayConfig(baseSettings(), { homeDir });
    expect(resolvedInvalidEnv.targets).toEqual([]);
  });

  it("parseToml rejects invalid UTF-8 and lone surrogates and parses 64-bit integers losslessly as bigint", () => {
    const invalidUtf8 = Uint8Array.from([
      0x23, 0x20, 0xff, 0xfe, 0x0a,
      ...Buffer.from('base_url = "https://bad.example.com/v1"\n', "utf8"),
    ]);
    expect(parseToml(invalidUtf8).ok).toBe(false);
    expect(parseToml(`# lone high surrogate \uD800\nkey = "ok"\n`).ok).toBe(
      false,
    );
    expect(parseToml(`key = "lone low \uDC00"\n`).ok).toBe(false);

    // Lossless 64-bit TOML integers via BigInt
    const parsedInts = parseToml(
      [
        "max_i64 = 9223372036854775807",
        "min_i64 = -9223372036854775808",
        "hex_i64 = 0x7fff_ffff_ffff_ffff",
        "pos_zero = +0",
        "neg_zero = -0",
        "float_val = 1.5",
      ].join("\n"),
    );
    expect(parsedInts.ok).toBe(true);
    if (parsedInts.ok) {
      expect(parsedInts.value.max_i64).toBe(9223372036854775807n);
      expect(parsedInts.value.min_i64).toBe(-9223372036854775808n);
      expect(parsedInts.value.hex_i64).toBe(9223372036854775807n);
      expect(parsedInts.value.pos_zero).toBe(0n);
      expect(parsedInts.value.neg_zero).toBe(0n);
      expect(parsedInts.value.float_val).toBe(1.5);
    }
  });
});

describe("byte order mark handling", () => {
  const BOM = "\uFEFF";
  const BOM_BYTES = [0xef, 0xbb, 0xbf];
  const doc = 'base_url = "https://gateway.example.com/v1"\n';

  it("parseToml strips exactly one BOM for string and byte input alike", () => {
    const docBytes = [...Buffer.from(doc, "utf8")];

    for (const input of [doc, Uint8Array.from(docBytes)]) {
      expect(parseToml(input).ok).toBe(true);
    }

    const singleString = parseToml(`${BOM}${doc}`);
    const singleBytes = parseToml(Uint8Array.from([...BOM_BYTES, ...docBytes]));
    expect(singleString.ok).toBe(true);
    expect(singleBytes).toEqual(singleString);

    const doubleString = parseToml(`${BOM}${BOM}${doc}`);
    const doubleBytes = parseToml(
      Uint8Array.from([...BOM_BYTES, ...BOM_BYTES, ...docBytes]),
    );
    expect(doubleString.ok).toBe(false);
    expect(doubleBytes.ok).toBe(false);
  });

  itPosix("readRestrictedLocalFile keeps the BOM so parsers strip it exactly once", () => {
    const dir = makeTempDir();
    const single = path.join(dir, "single.toml");
    const double = path.join(dir, "double.toml");
    fs.writeFileSync(single, `${BOM}${doc}`, { mode: 0o600 });
    fs.writeFileSync(double, `${BOM}${BOM}${doc}`, { mode: 0o600 });

    const singleRead = readRestrictedLocalFile(single);
    const doubleRead = readRestrictedLocalFile(double);
    expect(singleRead.ok && singleRead.content).toBe(`${BOM}${doc}`);
    expect(doubleRead.ok && doubleRead.content).toBe(`${BOM}${BOM}${doc}`);

    if (!singleRead.ok || !doubleRead.ok) {
      throw new Error("expected both reads to succeed");
    }
    expect(parseCodexConfigBaseUrlDetailed(singleRead.content)).toMatchObject({
      baseUrl: "https://gateway.example.com",
      invalid: false,
    });
    expect(parseCodexConfigBaseUrlDetailed(doubleRead.content).invalid).toBe(true);
  });

  it("parseDotenvDetailed strips a BOM", () => {
    expect(parseDotenvDetailed(`${BOM}OMNIROUTE_API_KEY=sk-x\n`)).toEqual({
      ok: true,
      vars: { OMNIROUTE_API_KEY: "sk-x" },
    });
  });
});

describe("final review: key-to-gateway binding and key file modes", () => {
  function settings(
    overrides: Partial<PluginSettingsSnapshot> = {},
  ): PluginSettingsSnapshot {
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

  itPosix("never gives the Claude key the Gemini URL when only GOOGLE_GEMINI_BASE_URL is set", () => {
    const homeDir = makeTempDir("fake-home-claude-gemini-");
    const bbDir = path.join(homeDir, ".config", "bb");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    const envFile = path.join(bbDir, "omniroute-runtime.env");
    fs.writeFileSync(
      envFile,
      [
        "GOOGLE_GEMINI_BASE_URL=https://gemini-gw.example.com/v1beta",
        "GEMINI_API_KEY=sk-agy",
      ].join("\n"),
      { mode: 0o600 },
    );
    fs.writeFileSync(path.join(bbDir, "omniroute-claude.key"), "sk-claude\n", {
      mode: 0o600,
    });

    const discovered = discoverLocalOmniRoute({ homeDir });
    expect(discovered.providerUrls.claude.baseUrl).toBeUndefined();

    const resolved = resolveGatewayConfig(settings(), { homeDir });
    expect(resolved.targets.map((t) => [t.id, t.baseUrl])).toEqual([
      ["omniroute:acp-antigravity", "https://gemini-gw.example.com"],
    ]);
    expect(
      resolved.warnings.some(
        (w) => w.includes("omniroute:claude-code") && w.includes("no gateway URL"),
      ),
    ).toBe(true);

    // An explicitly shared OMNIROUTE_BASE_URL does serve the Claude key.
    fs.writeFileSync(
      envFile,
      [
        "OMNIROUTE_BASE_URL=https://shared-gw.example.com",
        "GEMINI_API_KEY=sk-agy",
      ].join("\n"),
      { mode: 0o600 },
    );
    const shared = resolveGatewayConfig(settings(), { homeDir });
    expect(
      shared.targets.find((t) => t.id === "omniroute:claude-code")?.baseUrl,
    ).toBe("https://shared-gw.example.com");
  });

  it("never sends one secret key setting to two gateway origins", () => {
    const homeDir = makeTempDir("fake-home-slot-");
    const extra = (entries: unknown[]) => JSON.stringify(entries);

    // Built-in Codex binds omnirouteCodexKey to gw-a; an extra target cannot
    // send the same key to gw-b, but may reuse it on gw-a.
    const resolved = resolveGatewayConfig(
      settings({
        autoDiscoverLocalOmniRoute: false,
        omnirouteBaseUrl: "https://gw-a.example.com",
        omnirouteCodexKey: "sk-codex",
        extraTargetsJson: extra([
          {
            id: "claude-other-gw",
            adapter: "omniroute",
            providerId: "claude-code",
            label: "Claude (gw-b)",
            baseUrl: "https://gw-b.example.com",
            keySetting: "omnirouteCodexKey",
          },
          {
            id: "codex-same-gw",
            adapter: "omniroute",
            providerId: "codex",
            label: "Codex (gw-a, second view)",
            baseUrl: "https://gw-a.example.com",
            keySetting: "omnirouteCodexKey",
          },
        ]),
      }),
      { homeDir },
    );
    expect(resolved.targets.map((t) => [t.id, t.baseUrl])).toEqual([
      ["omniroute:codex", "https://gw-a.example.com"],
      ["codex-same-gw", "https://gw-a.example.com"],
    ]);
    expect(
      resolved.warnings.some(
        (w) => w.includes("claude-other-gw") && w.includes("more than one gateway"),
      ),
    ).toBe(true);

    // Without a built-in binding, extra targets that disagree are all rejected.
    const conflicting = resolveGatewayConfig(
      settings({
        autoDiscoverLocalOmniRoute: false,
        omnirouteClaudeKey: "sk-claude",
        extraTargetsJson: extra([
          {
            id: "claude-a",
            adapter: "omniroute",
            providerId: "claude-code",
            label: "Claude A",
            baseUrl: "https://gw-a.example.com",
            keySetting: "omnirouteClaudeKey",
          },
          {
            id: "claude-b",
            adapter: "omniroute",
            providerId: "claude-code",
            label: "Claude B",
            baseUrl: "https://gw-b.example.com",
            keySetting: "omnirouteClaudeKey",
          },
        ]),
      }),
      { homeDir },
    );
    expect(conflicting.targets).toEqual([]);
  });

  itPosix("accepts only 0600 or 0400 key files", () => {
    const dir = makeTempDir();
    for (const mode of [0o700, 0o500, 0o200, 0o640]) {
      const file = path.join(dir, `key-${mode.toString(8)}`);
      fs.writeFileSync(file, "sk-x\n");
      fs.chmodSync(file, mode);
      const read = readRestrictedLocalFile(file, { requireStrictPermissions: true });
      expect(read.ok ? "ok" : read.reason).toBe("permissive_mode");
    }
    for (const mode of [0o600, 0o400]) {
      const file = path.join(dir, `ok-${mode.toString(8)}`);
      fs.writeFileSync(file, "sk-x\n");
      fs.chmodSync(file, mode);
      expect(readRestrictedLocalFile(file, { requireStrictPermissions: true }).ok).toBe(
        true,
      );
    }
  });
});

describe("final review round 2: Codex profiles, key files, one origin per key", () => {
  function settings(
    overrides: Partial<PluginSettingsSnapshot> = {},
  ): PluginSettingsSnapshot {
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

  function makeHome(prefix: string, codexToml: string, env: string[]): string {
    const homeDir = makeTempDir(prefix);
    const bbDir = path.join(homeDir, ".config", "bb");
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(bbDir, "omniroute-runtime.env"), env.join("\n"), {
      mode: 0o600,
    });
    fs.writeFileSync(path.join(codexDir, "config.toml"), codexToml, { mode: 0o600 });
    return homeDir;
  }

  const PROVIDERS = [
    "[model_providers.omniroute]",
    'base_url = "https://omniroute.example.com/v1"',
    'env_key = "OMNIROUTE_API_KEY"',
    "[model_providers.other]",
    'base_url = "https://other-gw.example.com/v1"',
    'env_key = "OTHER_GATEWAY_KEY"',
  ];

  itPosix("follows the active Codex profile and its env_key", () => {
    const viaProfile = makeHome(
      "fake-home-profile-",
      [
        'model_provider = "other"',
        'profile = "work"',
        "[profiles.work]",
        'model_provider = "omniroute"',
        ...PROVIDERS,
      ].join("\n"),
      ["OMNIROUTE_API_KEY=sk-codex"],
    );
    const resolved = resolveGatewayConfig(settings(), { homeDir: viaProfile });
    expect(resolved.targets.map((t) => [t.id, t.baseUrl])).toEqual([
      ["omniroute:codex", "https://omniroute.example.com"],
    ]);

    // The active provider sends a different key: its URL never gets OMNIROUTE_API_KEY,
    // not even through an explicit omnirouteBaseUrl.
    const otherKey = makeHome(
      "fake-home-other-key-",
      ['model_provider = "other"', ...PROVIDERS].join("\n"),
      ["OMNIROUTE_API_KEY=sk-codex"],
    );
    expect(resolveGatewayConfig(settings(), { homeDir: otherKey }).targets).toEqual([]);
    expect(
      resolveGatewayConfig(
        settings({ omnirouteBaseUrl: "https://omniroute.example.com" }),
        { homeDir: otherKey },
      ).targets,
    ).toEqual([]);
  });

  it("rejects a Codex profile without a matching table", () => {
    expect(
      parseCodexConfigBaseUrlDetailed(
        ['profile = "missing"', 'model_provider = "omniroute"', ...PROVIDERS].join("\n"),
      ).invalid,
    ).toBe(true);
  });

  itPosix("never sends a key read from a keyFile to a second gateway origin", () => {
    const homeDir = makeTempDir("fake-home-keyfile-origin-");
    const bbDir = path.join(homeDir, ".config", "bb");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(bbDir, "omniroute-runtime.env"),
      "ANTHROPIC_BASE_URL=https://gw-a.example.com\n",
      { mode: 0o600 },
    );
    const claudeKey = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKey, "sk-claude\n", { mode: 0o600 });

    const resolved = resolveGatewayConfig(
      settings({
        extraTargetsJson: JSON.stringify([
          {
            id: "claude-gw-b",
            adapter: "omniroute",
            providerId: "claude-code",
            label: "Claude (gw-b)",
            baseUrl: "https://gw-b.example.com",
            keyFile: claudeKey,
          },
        ]),
      }),
      { homeDir },
    );
    expect(resolved.targets.map((t) => [t.id, t.baseUrl])).toEqual([
      ["omniroute:claude-code", "https://gw-a.example.com"],
    ]);
    expect(
      resolved.warnings.some(
        (w) => w.includes("claude-gw-b") && w.includes("more than one gateway"),
      ),
    ).toBe(true);
    expect(resolved.warnings.join("\n")).not.toContain("sk-claude");
  });

  itPosix("requires keyEnvVar for key files with NAME=value lines", () => {
    const dir = makeTempDir("fake-keyfiles-");
    const envLike = path.join(dir, "multi.env");
    fs.writeFileSync(envLike, "OTHER_SERVICE_TOKEN=sk-other\nOMNIROUTE_KEY=sk-omni\n", {
      mode: 0o600,
    });
    const bare = path.join(dir, "bare.key");
    fs.writeFileSync(bare, "# comment\nsk-bare\n", { mode: 0o600 });
    const target = (id: string, keyFile: string, keyEnvVar?: string) => ({
      id,
      adapter: "omniroute",
      providerId: "codex",
      label: id,
      baseUrl: `https://${id}.example.com`,
      keyFile,
      ...(keyEnvVar ? { keyEnvVar } : {}),
    });

    const resolved = resolveGatewayConfig(
      settings({
        autoDiscoverLocalOmniRoute: false,
        extraTargetsJson: JSON.stringify([
          target("no-env-var", envLike),
          target("with-env-var", envLike, "OMNIROUTE_KEY"),
          target("bare", bare),
        ]),
      }),
      { homeDir: dir },
    );
    expect(resolved.targets.map((t) => [t.id, t.apiKey])).toEqual([
      ["with-env-var", "sk-omni"],
      ["bare", "sk-bare"],
    ]);
    expect(
      resolved.warnings.some((w) => w.includes("no-env-var") && w.includes("keyEnvVar")),
    ).toBe(true);
  });
});

describe("final review round 3: discovered key bindings", () => {
  function settings(
    overrides: Partial<PluginSettingsSnapshot> = {},
  ): PluginSettingsSnapshot {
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

  itPosix("never gives the Codex key a URL when the active provider uses another env_key, even if the URLs match", () => {
    const homeDir = makeTempDir("fake-home-envkey-same-url-");
    const bbDir = path.join(homeDir, ".config", "bb");
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(bbDir, "omniroute-runtime.env"),
      ["OPENAI_BASE_URL=https://other-gw.example.com/v1", "OMNIROUTE_API_KEY=sk-codex"].join(
        "\n",
      ),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(codexDir, "config.toml"),
      [
        'model_provider = "other"',
        "[model_providers.other]",
        'base_url = "https://other-gw.example.com/v1"',
        'env_key = "OTHER_GATEWAY_KEY"',
      ].join("\n"),
      { mode: 0o600 },
    );

    const discovered = discoverLocalOmniRoute({ homeDir });
    expect(discovered.providerUrls.codex.tainted).toBe(true);
    expect(resolveGatewayConfig(settings(), { homeDir }).targets).toEqual([]);
  });

  itPosix("keeps a discovered key bound to its gateway even when its built-in target is skipped", () => {
    const homeDir = makeTempDir("fake-home-known-binding-");
    const bbDir = path.join(homeDir, ".config", "bb");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(bbDir, "omniroute-runtime.env"),
      "ANTHROPIC_BASE_URL=https://gw-a.example.com\n",
      { mode: 0o600 },
    );
    const claudeKey = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKey, "sk-claude\n", { mode: 0o600 });

    const resolved = resolveGatewayConfig(
      settings({
        omnirouteBaseUrl: "https://gw-b.example.com",
        extraTargetsJson: JSON.stringify([
          {
            id: "claude-via-file",
            adapter: "omniroute",
            providerId: "claude-code",
            label: "Claude (file)",
            keyFile: claudeKey,
          },
        ]),
      }),
      { homeDir },
    );
    // Built-in Claude is skipped (gw-a != gw-b); the extra target would send the
    // same key to gw-b and is rejected as well.
    expect(resolved.targets).toEqual([]);
    expect(
      resolved.warnings.some(
        (w) => w.includes("claude-via-file") && w.includes("more than one gateway"),
      ),
    ).toBe(true);
  });

  itPosix("rejects NAME=value lines in the built-in Claude key file", () => {
    const homeDir = makeTempDir("fake-home-claude-assignment-");
    const bbDir = path.join(homeDir, ".config", "bb");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(bbDir, "omniroute-claude.key"),
      "OTHER_SERVICE_TOKEN=sk-other\n",
      { mode: 0o600 },
    );
    const discovered = discoverLocalOmniRoute({ homeDir });
    expect(discovered.claudeKey).toBeUndefined();
    expect(discovered.warnings.some((w) => w.includes("omniroute-claude.key"))).toBe(true);
    expect(discovered.warnings.join("\n")).not.toContain("sk-other");
  });
});

describe("final review round 4: bindings survive explicit keys, unbound Codex providers", () => {
  function settings(
    overrides: Partial<PluginSettingsSnapshot> = {},
  ): PluginSettingsSnapshot {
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

  itPosix("keeps the local Claude key bound to its gateway when an explicit key serves another one", () => {
    const homeDir = makeTempDir("fake-home-explicit-replaces-");
    const bbDir = path.join(homeDir, ".config", "bb");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(bbDir, "omniroute-runtime.env"),
      "ANTHROPIC_BASE_URL=https://gw-a.example.com\n",
      { mode: 0o600 },
    );
    const claudeKey = path.join(bbDir, "omniroute-claude.key");
    fs.writeFileSync(claudeKey, "sk-claude-local\n", { mode: 0o600 });

    const resolved = resolveGatewayConfig(
      settings({
        omnirouteBaseUrl: "https://gw-b.example.com",
        omnirouteClaudeKey: "sk-claude-explicit",
        extraTargetsJson: JSON.stringify([
          {
            id: "claude-old-key",
            adapter: "omniroute",
            providerId: "claude-code",
            label: "Claude (old key)",
            keyFile: claudeKey,
          },
        ]),
      }),
      { homeDir },
    );
    // The explicit key keeps working on gw-b; the local key stays bound to gw-a,
    // so the extra target that would send it to gw-b is rejected.
    expect(resolved.targets.map((t) => [t.id, t.baseUrl, t.apiKey])).toEqual([
      ["omniroute:claude-code", "https://gw-b.example.com", "sk-claude-explicit"],
    ]);
    expect(
      resolved.warnings.some(
        (w) => w.includes("claude-old-key") && w.includes("more than one gateway"),
      ),
    ).toBe(true);
  });

  itPosix("blocks the Codex key when the active provider has a URL but no env_key, even if OPENAI_BASE_URL matches", () => {
    const homeDir = makeTempDir("fake-home-no-env-key-");
    const bbDir = path.join(homeDir, ".config", "bb");
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(bbDir, "omniroute-runtime.env"),
      ["OPENAI_BASE_URL=https://own-auth.example.com/v1", "OMNIROUTE_API_KEY=sk-codex"].join(
        "\n",
      ),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(codexDir, "config.toml"),
      [
        'model_provider = "own"',
        "[model_providers.own]",
        'base_url = "https://own-auth.example.com/v1"',
      ].join("\n"),
      { mode: 0o600 },
    );
    expect(discoverLocalOmniRoute({ homeDir }).providerUrls.codex.tainted).toBe(true);
    expect(resolveGatewayConfig(settings(), { homeDir }).targets).toEqual([]);
  });
});

describe("final review round 5: explicitly selected unbound Codex provider", () => {
  itPosix("does not register the Codex key when model_provider has neither base_url nor env_key", () => {
    const homeDir = makeTempDir("fake-home-openai-provider-");
    const bbDir = path.join(homeDir, ".config", "bb");
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(bbDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(bbDir, "omniroute-runtime.env"),
      ["OPENAI_BASE_URL=https://new-gw.example.com/v1", "OMNIROUTE_API_KEY=sk-old-codex"].join(
        "\n",
      ),
      { mode: 0o600 },
    );
    fs.writeFileSync(path.join(codexDir, "config.toml"), 'model_provider = "openai"\n', {
      mode: 0o600,
    });

    expect(discoverLocalOmniRoute({ homeDir }).providerUrls.codex.tainted).toBe(true);
    const resolved = resolveGatewayConfig(
      {
        sourceLabel: "AI Gateway",
        autoDiscoverLocalOmniRoute: true,
        omnirouteBaseUrl: "",
        extraTargetsJson: "[]",
      },
      { homeDir },
    );
    expect(resolved.targets.some((t) => t.id === "omniroute:codex")).toBe(false);
  });
});

describe("actionable permission warnings", () => {
  itPosix("names the directory and the chmod fix for a group-writable ~/.codex", () => {
    const homeDir = makeTempDir("fake-home-umask-");
    fs.chmodSync(homeDir, 0o700);
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(codexDir);
    fs.chmodSync(codexDir, 0o775);
    fs.writeFileSync(path.join(codexDir, "config.toml"), 'model_provider = "omniroute"\n', {
      mode: 0o600,
    });

    const discovered = discoverLocalOmniRoute({ homeDir });
    const warning = discovered.warnings.find((w) => w.includes("0775"));
    expect(warning).toContain(codexDir);
    expect(warning).toContain(`chmod go-w '${codexDir}'`);
  });

  itPosix("suggests chmod 600 for a key file with a permissive mode", () => {
    const dir = makeTempDir();
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, "key");
    fs.writeFileSync(file, "sk-x\n");
    fs.chmodSync(file, 0o644);
    const read = readRestrictedLocalFile(file);
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.message).toContain(`chmod 600 '${file}'`);
    }
  });
});

describe("chmod suggestions survive any path", () => {
  itPosix("quotes paths with spaces and apostrophes as one shell argument", () => {
    for (const name of ["Pat Smith", "O'Brien", "a'b'c $(x) `y`"]) {
      const dir = makeTempDir();
      fs.chmodSync(dir, 0o700);
      const sub = path.join(dir, name);
      fs.mkdirSync(sub, { mode: 0o700 });
      const file = path.join(sub, "key");
      fs.writeFileSync(file, "sk-x\n");
      fs.chmodSync(file, 0o644);
      const read = readRestrictedLocalFile(file);
      expect(read.ok).toBe(false);
      if (read.ok) continue;
      const command = read.message.slice(read.message.indexOf("chmod 600 ") + "chmod 600 ".length);
      // The shell must see exactly one argument equal to the original path.
      const echoed = execFileSync("sh", ["-c", `set -- ${command}; printf '%s\\n' "$#" "$1"`, "sh"], {
        encoding: "utf8",
      });
      expect(echoed.split("\n").slice(0, 2)).toEqual(["1", file]);
    }
  });

  itPosix("suggests a private directory for a key directly inside a sticky world-writable directory", () => {
    const dir = makeTempDir();
    fs.chmodSync(dir, 0o1777);
    const file = path.join(dir, "key");
    fs.writeFileSync(file, "sk-x\n", { mode: 0o600 });
    const read = readRestrictedLocalFile(file);
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.message).toContain("private directory");
  });
});
