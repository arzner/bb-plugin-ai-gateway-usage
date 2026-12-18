import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_LOCAL_FILE_BYTES = 64 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

export interface ReadLocalFileOptions {
  /** Require `(mode & 0o077) === 0` (owner-only permissions such as `0600` or `0400`). Defaults to `true`. */
  requireStrictPermissions?: boolean;
  /** When `requireStrictPermissions` is `false`, reject group- or world-writable files (`(mode & 0o022) !== 0`). */
  rejectGroupWorldWritable?: boolean;
  /** Expected file owner UID. Defaults to `process.getuid()` on POSIX systems. */
  expectedUid?: number;
  /** Maximum readable file size in bytes. Defaults to 64 KiB. */
  maxBytes?: number;
}

export type LocalFileReadResult =
  | { ok: true; content: string }
  | {
      ok: false;
      reason:
        | "missing"
        | "not_absolute"
        | "invalid_path"
        | "symlink"
        | "not_regular_file"
        | "uid_mismatch"
        | "permissive_mode"
        | "toctou_mismatch"
        | "too_large"
        | "io_error";
      message: string;
    };

export interface DiscoveredOmniRouteConfig {
  baseUrl?: string;
  codexKey?: string;
  claudeKey?: string;
  antigravityKey?: string;
  warnings: string[];
}

export interface LocalDiscoveryOptions {
  homeDir?: string;
  expectedUid?: number;
}

/**
 * Normalize an AI gateway base URL:
 * - Only `http:` and `https:` schemes are permitted.
 * - Embedded credentials (`user:pass@`) are rejected.
 * - Query strings and URL fragments are rejected.
 * - Trailing slashes and a single trailing `/api/v1`, `/v1beta`, or `/v1` suffix are stripped.
 */
export function normalizeGatewayBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }

  if (parsed.search !== "" || parsed.hash !== "") {
    return null;
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  for (const suffix of ["/api/v1", "/v1beta", "/v1"]) {
    if (pathname.toLowerCase().endsWith(suffix)) {
      pathname = pathname.slice(0, -suffix.length).replace(/\/+$/, "");
      break;
    }
  }

  return `${parsed.origin}${pathname}`;
}

/**
 * Expand a leading `~` or `~/` to the given home directory.
 */
export function expandHomePath(filePath: string, homeDir: string = os.homedir()): string {
  const trimmed = filePath.trim();
  if (trimmed === "~") {
    return homeDir;
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function getEffectiveUid(override?: number): number | null {
  if (typeof override === "number") {
    return override;
  }
  if (typeof process.getuid === "function") {
    return process.getuid();
  }
  return null;
}

function hasRelativeTraversalSegments(filePath: string): boolean {
  if (filePath.includes("\0")) {
    return true;
  }
  const rawSegments = filePath.split(/[/\\]/);
  return rawSegments.some((segment) => segment === "." || segment === "..");
}

function checkFileMode(
  filePath: string,
  mode: number,
  requireStrictPermissions: boolean,
  rejectGroupWorldWritable: boolean,
): { ok: true } | { ok: false; reason: "permissive_mode"; message: string } {
  if (requireStrictPermissions && (mode & 0o077) !== 0) {
    const octal = (mode & 0o777).toString(8).padStart(4, "0");
    return {
      ok: false,
      reason: "permissive_mode",
      message: `Refusing to read ${filePath}: permissions ${octal} are too permissive (expected 0600 or stricter)`,
    };
  }
  if (!requireStrictPermissions && rejectGroupWorldWritable && (mode & 0o022) !== 0) {
    const octal = (mode & 0o777).toString(8).padStart(4, "0");
    return {
      ok: false,
      reason: "permissive_mode",
      message: `Refusing to read ${filePath}: permissions ${octal} are group- or world-writable`,
    };
  }
  return { ok: true };
}

function inspectPathSegmentsForSymlinks(
  absolutePath: string,
):
  | { ok: true; normalizedPath: string; targetStat: fs.Stats }
  | {
      ok: false;
      reason: "missing" | "symlink" | "not_regular_file" | "permissive_mode" | "io_error";
      message: string;
    } {
  const normalized = path.resolve(absolutePath);
  const root = path.parse(normalized).root;
  const remainder = normalized.slice(root.length);
  const parts = remainder.split(path.sep).filter((segment) => segment.length > 0);

  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]!);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return {
          ok: false,
          reason: "missing",
          message: `Path does not exist: ${absolutePath}`,
        };
      }
      return {
        ok: false,
        reason: "io_error",
        message: `Failed to inspect path segment ${current}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        reason: "symlink",
        message: `Refusing to read through symlinked path segment: ${current}`,
      };
    }

    const isLast = i === parts.length - 1;
    if (!isLast) {
      if (!stat.isDirectory()) {
        return {
          ok: false,
          reason: "not_regular_file",
          message: `Parent path segment is not a directory: ${current}`,
        };
      }
      if ((stat.mode & 0o002) !== 0 && (stat.mode & 0o1000) === 0) {
        const octal = (stat.mode & 0o7777).toString(8).padStart(4, "0");
        return {
          ok: false,
          reason: "permissive_mode",
          message: `Refusing to read through world-writable directory without sticky bit (${octal}): ${current}`,
        };
      }
    } else {
      if (!stat.isFile()) {
        return {
          ok: false,
          reason: "not_regular_file",
          message: `Path is not a regular file: ${absolutePath}`,
        };
      }
      return { ok: true, normalizedPath: normalized, targetStat: stat };
    }
  }

  return {
    ok: false,
    reason: "not_regular_file",
    message: `Path is not a regular file: ${absolutePath}`,
  };
}

/**
 * Safely read a local file using `lstat` across every path segment and `O_NOFOLLOW` + `fstat`
 * to prevent symlink traversal, group/world-readable key exposure, and TOCTOU swaps.
 */
export function readRestrictedLocalFile(
  filePath: string,
  options: ReadLocalFileOptions = {},
): LocalFileReadResult {
  const requireStrictPermissions = options.requireStrictPermissions ?? true;
  const rejectGroupWorldWritable = options.rejectGroupWorldWritable ?? false;
  const maxBytes = options.maxBytes ?? MAX_LOCAL_FILE_BYTES;

  if (!path.isAbsolute(filePath)) {
    return {
      ok: false,
      reason: "not_absolute",
      message: `Local file path must be absolute: ${filePath}`,
    };
  }

  if (hasRelativeTraversalSegments(filePath)) {
    return {
      ok: false,
      reason: "invalid_path",
      message: `Refusing to read path containing relative traversal segments: ${filePath}`,
    };
  }

  const segmentCheck = inspectPathSegmentsForSymlinks(filePath);
  if (!segmentCheck.ok) {
    return segmentCheck;
  }

  const expectedUid = getEffectiveUid(options.expectedUid);
  const preStat = segmentCheck.targetStat;
  if (expectedUid !== null && preStat.uid !== expectedUid) {
    return {
      ok: false,
      reason: "uid_mismatch",
      message: `Refusing to read ${filePath}: file owner UID ${preStat.uid} does not match expected UID ${expectedUid}`,
    };
  }

  const preModeCheck = checkFileMode(
    filePath,
    preStat.mode,
    requireStrictPermissions,
    rejectGroupWorldWritable,
  );
  if (!preModeCheck.ok) {
    return preModeCheck;
  }

  if (preStat.size > maxBytes) {
    return {
      ok: false,
      reason: "too_large",
      message: `Refusing to read ${filePath}: file exceeds ${maxBytes} bytes`,
    };
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(segmentCheck.normalizedPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const fdStat = fs.fstatSync(fd);

    if (!fdStat.isFile()) {
      return {
        ok: false,
        reason: "not_regular_file",
        message: `Opened descriptor is not a regular file: ${filePath}`,
      };
    }

    if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) {
      return {
        ok: false,
        reason: "toctou_mismatch",
        message: `Refusing to read ${filePath}: file identity changed during open`,
      };
    }

    if (process.platform === "linux") {
      try {
        const fdRealPath = fs.readlinkSync(`/proc/self/fd/${fd}`);
        if (fdRealPath !== segmentCheck.normalizedPath) {
          return {
            ok: false,
            reason: "toctou_mismatch",
            message: `Refusing to read ${filePath}: opened file path changed during open`,
          };
        }
      } catch (procError) {
        const code = (procError as NodeJS.ErrnoException).code;
        if (
          code !== "ENOENT" &&
          code !== "ENOTDIR" &&
          code !== "EACCES" &&
          code !== "EPERM"
        ) {
          throw procError;
        }
      }
    }

    if (expectedUid !== null && fdStat.uid !== expectedUid) {
      return {
        ok: false,
        reason: "uid_mismatch",
        message: `Refusing to read ${filePath}: opened file owner UID ${fdStat.uid} does not match expected UID ${expectedUid}`,
      };
    }

    const fdModeCheck = checkFileMode(
      filePath,
      fdStat.mode,
      requireStrictPermissions,
      rejectGroupWorldWritable,
    );
    if (!fdModeCheck.ok) {
      return fdModeCheck;
    }

    if (fdStat.size > maxBytes) {
      return {
        ok: false,
        reason: "too_large",
        message: `Refusing to read ${filePath}: file exceeds ${maxBytes} bytes`,
      };
    }

    const chunks: Buffer[] = [];
    let totalRead = 0;
    const buf = Buffer.allocUnsafe(4096);
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        return {
          ok: false,
          reason: "too_large",
          message: `Refusing to read ${filePath}: file exceeds ${maxBytes} bytes`,
        };
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }

    return {
      ok: true,
      content: Buffer.concat(chunks, totalRead).toString("utf8"),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      return {
        ok: false,
        reason: "symlink",
        message: `Refusing to follow symlink while opening ${filePath}`,
      };
    }
    if (code === "ENOENT") {
      return {
        ok: false,
        reason: "missing",
        message: `Path does not exist: ${filePath}`,
      };
    }
    return {
      ok: false,
      reason: "io_error",
      message: `Failed to read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on read-only descriptor.
      }
    }
  }
}

/**
 * Parse a simple `.env` file (`KEY=VALUE`, optional `export ` prefix, single/double quotes).
 */
export function parseDotenv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    let value = withoutExport.slice(eqIndex + 1).trim();
    if (value.startsWith("\"") && value.length >= 2) {
      const closing = findClosingQuote(value, "\"");
      if (closing !== -1) {
        value = unescapeDoubleQuoted(value.slice(1, closing));
      }
    } else if (value.startsWith("'") && value.length >= 2) {
      const closing = value.indexOf("'", 1);
      if (closing !== -1) {
        value = value.slice(1, closing);
      }
    } else {
      const commentIdx = value.search(/\s+#/);
      if (commentIdx !== -1) {
        value = value.slice(0, commentIdx).trim();
      }
    }

    result[key] = value;
  }

  return result;
}

function findClosingQuote(value: string, quote: string): number {
  for (let i = 1; i < value.length; i += 1) {
    if (value[i] === "\\" && i + 1 < value.length) {
      i += 1;
      continue;
    }
    if (value[i] === quote) {
      return i;
    }
  }
  return -1;
}

function unescapeDoubleQuoted(raw: string): string {
  return raw.replace(/\\(["\\nrt])/g, (_match, char: string) => {
    switch (char) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      default:
        return char;
    }
  });
}

/**
 * Parse a single raw secret token from a key file.
 */
export function parseRawKeyFile(content: string): string | undefined {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  if (lines.length !== 1) {
    return undefined;
  }

  const candidate = lines[0]!;
  if (/\s/.test(candidate)) {
    return undefined;
  }

  return candidate;
}

/**
 * Extract `base_url` from a Codex `config.toml` file.
 * Prefers the active `[model_providers.<model_provider>]` section when declared,
 * otherwise falls back to top-level `base_url` or the first `[model_providers.*]` `base_url`.
 */
export function parseCodexConfigBaseUrl(content: string): string | undefined {
  let currentSection = "";
  let activeModelProvider: string | undefined;
  let topLevelBaseUrl: string | undefined;
  const providerBaseUrls = new Map<string, string>();

  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const sectionMatch = /^\[([^\]]+)\]/.exec(trimmed);
    if (sectionMatch) {
      currentSection = sectionMatch[1]!.trim();
      continue;
    }

    const kvMatch = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(trimmed);
    if (!kvMatch) {
      continue;
    }

    const key = kvMatch[1]!;
    const value = parseTomlStringValue(kvMatch[2]!);
    if (value === undefined) {
      continue;
    }

    if (currentSection === "" && key === "model_provider") {
      activeModelProvider = value;
      continue;
    }

    if (key !== "base_url") {
      continue;
    }

    if (currentSection === "") {
      topLevelBaseUrl = value;
      continue;
    }

    const providerMatch = /^model_providers\.(.+)$/.exec(currentSection);
    if (providerMatch) {
      const providerKey = stripTomlQuotes(providerMatch[1]!.trim());
      if (providerKey) {
        providerBaseUrls.set(providerKey, value);
      }
    }
  }

  const candidates: Array<string | undefined> = [];
  if (activeModelProvider) {
    candidates.push(providerBaseUrls.get(activeModelProvider));
  }
  candidates.push(topLevelBaseUrl);
  for (const url of providerBaseUrls.values()) {
    candidates.push(url);
  }

  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    const normalized = normalizeGatewayBaseUrl(candidate);
    if (normalized) {
      return normalized;
    }
  }

  return undefined;
}

function stripTomlQuotes(raw: string): string {
  if ((raw.startsWith("\"") && raw.endsWith("\"")) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function parseTomlStringValue(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.startsWith("\"")) {
    const closing = findClosingQuote(trimmed, "\"");
    if (closing === -1) {
      return undefined;
    }
    return unescapeDoubleQuoted(trimmed.slice(1, closing));
  }
  if (trimmed.startsWith("'")) {
    const closing = trimmed.indexOf("'", 1);
    if (closing === -1) {
      return undefined;
    }
    return trimmed.slice(1, closing);
  }
  return undefined;
}

/**
 * Discover local OmniRoute virtual keys and gateway origin from standard BB host files:
 * - `~/.config/bb/omniroute-runtime.env` (0600 strict)
 * - `~/.config/bb/omniroute-claude.key` (0600 strict)
 * - `~/.codex/config.toml` (non-secret `base_url` fallback, symlink & UID checked)
 */
export function discoverLocalOmniRoute(options: LocalDiscoveryOptions = {}): DiscoveredOmniRouteConfig {
  const homeDir = options.homeDir ?? os.homedir();
  const expectedUid = options.expectedUid;
  const warnings: string[] = [];

  let baseUrl: string | undefined;
  let codexKey: string | undefined;
  let claudeKey: string | undefined;
  let antigravityKey: string | undefined;

  const runtimeEnvPath = path.join(homeDir, ".config", "bb", "omniroute-runtime.env");
  const runtimeEnv = readRestrictedLocalFile(runtimeEnvPath, {
    requireStrictPermissions: true,
    expectedUid,
  });
  if (runtimeEnv.ok) {
    const envVars = parseDotenv(runtimeEnv.content);
    codexKey = nonEmptyString(envVars.OMNIROUTE_API_KEY);
    antigravityKey = nonEmptyString(envVars.GEMINI_API_KEY);

    const urlCandidates = [
      envVars.OMNIROUTE_BASE_URL,
      envVars.GOOGLE_GEMINI_BASE_URL,
      envVars.ANTHROPIC_BASE_URL,
      envVars.OPENAI_BASE_URL,
    ];
    for (const candidate of urlCandidates) {
      if (!candidate) {
        continue;
      }
      const normalized = normalizeGatewayBaseUrl(candidate);
      if (normalized) {
        baseUrl = normalized;
        break;
      }
    }
  } else if (runtimeEnv.reason !== "missing") {
    warnings.push(runtimeEnv.message);
  }

  const claudeKeyPath = path.join(homeDir, ".config", "bb", "omniroute-claude.key");
  const claudeKeyFile = readRestrictedLocalFile(claudeKeyPath, {
    requireStrictPermissions: true,
    expectedUid,
  });
  if (claudeKeyFile.ok) {
    claudeKey = parseRawKeyFile(claudeKeyFile.content);
  } else if (claudeKeyFile.reason !== "missing") {
    warnings.push(claudeKeyFile.message);
  }

  if (!baseUrl) {
    const codexConfigPath = path.join(homeDir, ".codex", "config.toml");
    const codexConfig = readRestrictedLocalFile(codexConfigPath, {
      requireStrictPermissions: false,
      rejectGroupWorldWritable: true,
      expectedUid,
    });
    if (codexConfig.ok) {
      baseUrl = parseCodexConfigBaseUrl(codexConfig.content);
    } else if (codexConfig.reason !== "missing") {
      warnings.push(codexConfig.message);
    }
  }

  return {
    baseUrl,
    codexKey,
    claudeKey,
    antigravityKey,
    warnings,
  };
}

function nonEmptyString(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
