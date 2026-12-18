import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  discoverLocalOmniRoute,
  normalizeGatewayBaseUrl,
  parseCodexConfigBaseUrl,
  parseDotenv,
  readRestrictedLocalFile,
} from "../src/security/local-discovery.js";
import {
  extraTargetsJsonStringSchema,
  resolveGatewayConfig,
  type PluginSettingsSnapshot,
} from "../src/config.js";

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
  it("reads a regular 0600 or 0400 file owned by the current UID", () => {
    const dir = makeTempDir();
    const file600 = path.join(dir, "secret.key");
    fs.writeFileSync(file600, "sk-test-600\n", { mode: 0o600 });
    fs.chmodSync(file600, 0o600);

    const file400 = path.join(dir, "readonly.key");
    fs.writeFileSync(file400, "sk-test-400\n", { mode: 0o400 });
    fs.chmodSync(file400, 0o400);

    const res600 = readRestrictedLocalFile(file600, { requireStrictPermissions: true });
    expect(res600).toEqual({ ok: true, content: "sk-test-600\n" });

    const res400 = readRestrictedLocalFile(file400, { requireStrictPermissions: true });
    expect(res400).toEqual({ ok: true, content: "sk-test-400\n" });
  });

  it("rejects files permissive beyond 0600 (e.g. 0644, 0640, 0604)", () => {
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

  it("rejects direct file symlinks", () => {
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

  it("rejects symlinks in parent path segments", () => {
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

  it("rejects files whose UID does not match expectedUid", () => {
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

  it("returns missing for absent files and not_regular_file for directories", () => {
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

  it("rejects raw paths containing relative traversal segments (. or ..)", () => {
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

  it("detects dev/ino TOCTOU swaps between pre-open lstat and post-open fstat", () => {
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

  it("rejects files inside world-writable ancestor directories without sticky bit", () => {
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

  it("rejects group- or world-writable files when rejectGroupWorldWritable is enabled", () => {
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

  it("discovers keys and base URL from restricted files under homeDir and falls back to ~/.codex/config.toml", () => {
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
      `base_url = "https://gateway.example.com/v1"\n`,
    );
    fs.chmodSync(codexToml, 0o644);

    const discovered = discoverLocalOmniRoute({ homeDir });
    expect(discovered.baseUrl).toBe("https://gateway.example.com");
    expect(discovered.codexKey).toBe("sk-discovered-codex");
    expect(discovered.claudeKey).toBe("sk-discovered-claude");
    expect(discovered.antigravityKey).toBe("sk-discovered-agy");
    expect(discovered.warnings).toEqual([]);
  });

  it("ignores permissive 0644 key files during local discovery and records a warning", () => {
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

  it("rejects group- or world-writable ~/.codex/config.toml during discovery", () => {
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

  it("lets explicit settings override auto-discovered values on the same origin", () => {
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

  it("refuses to send auto-discovered keys to a different explicit omnirouteBaseUrl origin", () => {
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

    // Explicit Codex key binds to explicitBaseUrl; auto-discovered Claude/Antigravity keys are skipped
    expect(resolved.targets).toHaveLength(1);
    expect(resolved.targets[0]?.id).toBe("omniroute:codex");
    expect(resolved.targets[0]?.baseUrl).toBe("https://explicit.example.com");
    expect(resolved.targets[0]?.apiKey).toBe("sk-explicit-codex");
    expect(
      resolved.warnings.some(
        (w) =>
          w.includes("different origin") &&
          w.includes("omniroute:claude-code") &&
          w.includes("omniroute:acp-antigravity"),
      ),
    ).toBe(true);
  });

  it("pairs auto-discovered keys with explicit omnirouteBaseUrl when no local base URL was discovered", () => {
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

  it("supports extraTargetsJson with keySetting and 0600 keyFile, rejecting permissive keyFiles", () => {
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
});
