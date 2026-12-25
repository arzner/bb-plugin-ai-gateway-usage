import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isTomlTable, parseToml } from "./toml-lite.js";

const MAX_LOCAL_FILE_BYTES = 64 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;

export interface ReadLocalFileOptions {
  /** Require the permission bits to be exactly `0600` or `0400`. Defaults to `true`. */
  requireStrictPermissions?: boolean;
  /** When `requireStrictPermissions` is `false`, reject group- or world-writable files (`(mode & 0o022) !== 0`). */
  rejectGroupWorldWritable?: boolean;
  /** Expected file owner UID. Defaults to `process.getuid()` on POSIX systems. */
  expectedUid?: number;
  /** Maximum readable file size in bytes. Defaults to 64 KiB. */
  maxBytes?: number;
  /** Platform whose file permission rules apply. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

export type LocalFileReadResult =
  | {
      ok: true;
      content: string;
      /** Permission bits of the opened file (checked on the descriptor). */
      mode: number;
    }
  | {
      ok: false;
      reason:
        | "unsupported_platform"
        | "missing"
        | "not_absolute"
        | "invalid_path"
        | "symlink"
        | "not_regular_file"
        | "uid_mismatch"
        | "permissive_mode"
        | "toctou_mismatch"
        | "too_large"
        | "invalid_encoding"
        | "io_error";
      message: string;
    };

export interface DiscoveredProviderUrlState {
  baseUrl?: string;
  tainted: boolean;
  reason?: "conflict" | "invalid" | "ambiguous_host";
}

export interface DiscoveredOmniRouteConfig {
  /** Unambiguous host-wide gateway URL when every present local URL agrees and is valid. */
  baseUrl?: string;
  /** True when local files declare conflicting or invalid gateway URLs across the host. */
  hostUrlsAmbiguous: boolean;
  /** Per-provider resolved URL state preventing cross-gateway key leakage. */
  providerUrls: {
    codex: DiscoveredProviderUrlState;
    claude: DiscoveredProviderUrlState;
    antigravity: DiscoveredProviderUrlState;
  };
  /**
   * URL state for the discovered Claude key only: like `providerUrls.claude`,
   * plus Claude Code's settings.json URL when those settings bind it to this
   * very key. Never used for any other key.
   */
  claudeKeyUrl: DiscoveredProviderUrlState;
  codexKey?: string;
  claudeKey?: string;
  antigravityKey?: string;
  warnings: string[];
}

export interface LocalDiscoveryOptions {
  homeDir?: string;
  expectedUid?: number;
  /**
   * Claude Code's configuration directory. Defaults to `$CLAUDE_CONFIG_DIR`
   * when `homeDir` is not overridden, otherwise to `<homeDir>/.claude`.
   */
  claudeConfigDir?: string;
  /** Platform whose file permission rules apply. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

/**
 * Whether local files can be read safely at all. Windows protects files with
 * ACLs; Node reports mode 0666 and UID 0 for ordinary files there, so nothing
 * shows who else can read or replace a key file.
 */
export function localFilePermissionsVerifiable(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform !== "win32";
}

/** A discovery that found nothing: no key, no URL, nothing ambiguous. */
export function emptyDiscovery(warnings: string[] = []): DiscoveredOmniRouteConfig {
  return {
    baseUrl: undefined,
    hostUrlsAmbiguous: false,
    providerUrls: {
      codex: { baseUrl: undefined, tainted: false },
      claude: { baseUrl: undefined, tainted: false },
      antigravity: { baseUrl: undefined, tainted: false },
    },
    claudeKeyUrl: { baseUrl: undefined, tainted: false },
    codexKey: undefined,
    claudeKey: undefined,
    antigravityKey: undefined,
    warnings,
  };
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

/** Quote a path as one POSIX shell argument, for copy-paste fix suggestions. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function checkFileMode(
  filePath: string,
  mode: number,
  requireStrictPermissions: boolean,
  rejectGroupWorldWritable: boolean,
): { ok: true } | { ok: false; reason: "permissive_mode"; message: string } {
  const permissionBits = mode & 0o7777;
  if (
    requireStrictPermissions &&
    permissionBits !== 0o600 &&
    permissionBits !== 0o400
  ) {
    const octal = permissionBits.toString(8).padStart(4, "0");
    return {
      ok: false,
      reason: "permissive_mode",
      message: `Refusing to read ${filePath}: permissions ${octal} are not allowed (expected 0600 or 0400). Fix with: chmod 600 ${shellQuote(filePath)}`,
    };
  }
  if (!requireStrictPermissions && rejectGroupWorldWritable && (mode & 0o022) !== 0) {
    const octal = (mode & 0o777).toString(8).padStart(4, "0");
    return {
      ok: false,
      reason: "permissive_mode",
      message: `Refusing to read ${filePath}: permissions ${octal} are group- or world-writable. Fix with: chmod go-w ${shellQuote(filePath)}`,
    };
  }
  return { ok: true };
}

function inspectPathSegmentsForSymlinks(
  absolutePath: string,
  options: {
    expectedUid: number | null;
    requireStrictPermissions: boolean;
  },
):
  | { ok: true; normalizedPath: string; targetStat: fs.Stats }
  | {
      ok: false;
      reason:
        | "missing"
        | "symlink"
        | "not_regular_file"
        | "uid_mismatch"
        | "permissive_mode"
        | "toctou_mismatch"
        | "io_error";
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

      if (
        options.expectedUid !== null &&
        stat.uid !== 0 &&
        stat.uid !== options.expectedUid
      ) {
        return {
          ok: false,
          reason: "uid_mismatch",
          message: `Refusing to read through ancestor directory owned by UID ${stat.uid} (expected root or ${options.expectedUid}): ${current}`,
        };
      }

      const isSticky = (stat.mode & 0o1000) !== 0;
      if (!isSticky && (stat.mode & 0o022) !== 0) {
        const octal = (stat.mode & 0o7777).toString(8).padStart(4, "0");
        return {
          ok: false,
          reason: "permissive_mode",
          message:
            `Refusing to read through group- or world-writable directory without sticky bit (${octal}): ${current}. ` +
            "Other users who can write there could swap the files read from it. If the directory's group is yours alone " +
            `(for example a private group with umask 002), remove group and other write access: chmod go-w ${shellQuote(current)}`,
        };
      }

      const isImmediateParent = i === parts.length - 2;
      if (isImmediateParent && options.requireStrictPermissions && (stat.mode & 0o002) !== 0) {
        const octal = (stat.mode & 0o7777).toString(8).padStart(4, "0");
        return {
          ok: false,
          reason: "permissive_mode",
          message:
            `Refusing to read secret file directly inside world-writable directory (${octal}): ${current}. ` +
            "Keep secret files in a private directory such as ~/.config/bb (mode 0700).",
        };
      }

      if (O_DIRECTORY !== 0) {
        let dirFd: number | null = null;
        try {
          dirFd = fs.openSync(
            current,
            fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_DIRECTORY,
          );
          const dirFdStat = fs.fstatSync(dirFd);
          if (!dirFdStat.isDirectory()) {
            return {
              ok: false,
              reason: "not_regular_file",
              message: `Parent path segment is not a directory: ${current}`,
            };
          }
          if (dirFdStat.dev !== stat.dev || dirFdStat.ino !== stat.ino) {
            return {
              ok: false,
              reason: "toctou_mismatch",
              message: `Refusing to read ${absolutePath}: ancestor directory changed during walk (${current})`,
            };
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ELOOP") {
            return {
              ok: false,
              reason: "symlink",
              message: `Refusing to read through symlinked path segment: ${current}`,
            };
          }
          if (code === "ENOENT") {
            return {
              ok: false,
              reason: "missing",
              message: `Path does not exist: ${absolutePath}`,
            };
          }
          if (code === "ENOTDIR") {
            return {
              ok: false,
              reason: "not_regular_file",
              message: `Parent path segment is not a directory: ${current}`,
            };
          }
          if (
            (code === "EACCES" || code === "EPERM") &&
            stat.uid === 0 &&
            !isImmediateParent
          ) {
            // Traverse-only root-owned outer directory (e.g. 0711); lstat already verified.
          } else {
            return {
              ok: false,
              reason: "io_error",
              message: `Failed to verify ancestor directory ${current}: ${error instanceof Error ? error.message : String(error)}`,
            };
          }
        } finally {
          if (dirFd !== null) {
            try {
              fs.closeSync(dirFd);
            } catch {
              // Ignore close error on read-only directory descriptor.
            }
          }
        }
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
 * Safely read a local file using `lstat` across every path segment and `O_NOFOLLOW | O_NONBLOCK` + `fstat`
 * to prevent symlink traversal, FIFO blocking, untrusted parent directories, key exposure, and TOCTOU swaps.
 * On Windows it refuses every path without touching it: permissions cannot be verified there.
 */
export function readRestrictedLocalFile(
  filePath: string,
  options: ReadLocalFileOptions = {},
): LocalFileReadResult {
  const requireStrictPermissions = options.requireStrictPermissions ?? true;
  const rejectGroupWorldWritable = options.rejectGroupWorldWritable ?? false;
  const maxBytes = options.maxBytes ?? MAX_LOCAL_FILE_BYTES;

  if (!localFilePermissionsVerifiable(options.platform)) {
    return {
      ok: false,
      reason: "unsupported_platform",
      message: `Refusing to read ${filePath}: file permissions cannot be verified on Windows.`,
    };
  }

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

  const expectedUid = getEffectiveUid(options.expectedUid);
  const segmentCheck = inspectPathSegmentsForSymlinks(filePath, {
    expectedUid,
    requireStrictPermissions,
  });
  if (!segmentCheck.ok) {
    return segmentCheck;
  }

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
    fd = fs.openSync(
      segmentCheck.normalizedPath,
      fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
    );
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

    if (process.platform === "linux" && fs.existsSync("/proc/self/fd")) {
      let fdRealPath: string;
      try {
        fdRealPath = fs.readlinkSync(`/proc/self/fd/${fd}`);
      } catch {
        return {
          ok: false,
          reason: "toctou_mismatch",
          message: `Refusing to read ${filePath}: unable to verify opened file path`,
        };
      }
      if (fdRealPath !== segmentCheck.normalizedPath) {
        return {
          ok: false,
          reason: "toctou_mismatch",
          message: `Refusing to read ${filePath}: opened file path changed during open`,
        };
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

    let content: string;
    try {
      // Return the file content verbatim (including a leading BOM); the
      // TOML and dotenv parsers each strip exactly one leading BOM.
      content = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(Buffer.concat(chunks, totalRead));
    } catch {
      return {
        ok: false,
        reason: "invalid_encoding",
        message: `Refusing to read ${filePath}: file is not valid UTF-8`,
      };
    }

    return {
      ok: true,
      content,
      mode: fdStat.mode & 0o7777,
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

export type DotenvParseResult =
  | { ok: true; vars: Record<string, string> }
  | { ok: false; error: string };

const DISALLOWED_DOTENV_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasUnescapedQuote(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === "\\" && i + 1 < value.length) {
      i += 1;
      continue;
    }
    if (value[i] === '"' || value[i] === "'") {
      return true;
    }
  }
  return false;
}

/**
 * Strictly parse a `.env` file (`KEY=VALUE`, optional `export ` prefix,
 * single/double quotes) fail-closed. Any malformed non-comment line returns
 * `{ ok: false, error }`.
 */
export function parseDotenvDetailed(content: string): DotenvParseResult {
  const result = Object.create(null) as Record<string, string>;
  const normalized = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = normalized.split(/\r?\n/);

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const lineNo = lineIndex + 1;
    const trimmed = lines[lineIndex]!.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const exportMatch = /^export\s+(.+)$/u.exec(trimmed);
    const withoutExport = exportMatch ? exportMatch[1]!.trim() : trimmed;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) {
      return {
        ok: false,
        error: `Malformed .env assignment on line ${lineNo} (missing "=")`,
      };
    }

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) || DISALLOWED_DOTENV_KEYS.has(key)) {
      return {
        ok: false,
        error: `Invalid .env variable name on line ${lineNo}`,
      };
    }

    const rawValue = withoutExport.slice(eqIndex + 1).trim();
    let value: string;
    if (rawValue.startsWith('"')) {
      const closing = findClosingQuote(rawValue, '"');
      if (closing === -1) {
        return {
          ok: false,
          error: `Unclosed double-quoted value for ${key} on line ${lineNo}`,
        };
      }
      const trailing = rawValue.slice(closing + 1);
      if (trailing.length > 0 && !/^\s+#/u.test(trailing)) {
        return {
          ok: false,
          error: `Unexpected trailing characters after quoted value for ${key} on line ${lineNo}`,
        };
      }
      value = unescapeDoubleQuoted(rawValue.slice(1, closing));
    } else if (rawValue.startsWith("'")) {
      const closing = rawValue.indexOf("'", 1);
      if (closing === -1) {
        return {
          ok: false,
          error: `Unclosed single-quoted value for ${key} on line ${lineNo}`,
        };
      }
      const trailing = rawValue.slice(closing + 1);
      if (trailing.length > 0 && !/^\s+#/u.test(trailing)) {
        return {
          ok: false,
          error: `Unexpected trailing characters after quoted value for ${key} on line ${lineNo}`,
        };
      }
      value = rawValue.slice(1, closing);
    } else {
      let unquoted = rawValue;
      const commentIdx = unquoted.search(/\s+#/);
      if (commentIdx !== -1) {
        unquoted = unquoted.slice(0, commentIdx).trim();
      }
      if (hasUnescapedQuote(unquoted)) {
        return {
          ok: false,
          error: `Unexpected quote character in unquoted value for ${key} on line ${lineNo}`,
        };
      }
      value = unquoted;
    }

    result[key] = value;
  }

  return { ok: true, vars: result };
}

/**
 * Parse a simple `.env` file (`KEY=VALUE`, optional `export ` prefix, single/double quotes).
 */
export function parseDotenv(content: string): Record<string, string> {
  const parsed = parseDotenvDetailed(content);
  return parsed.ok
    ? parsed.vars
    : (Object.create(null) as Record<string, string>);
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
  // A raw key file holds exactly one bare key. An assignment (`NAME=value`) or
  // a quoted value means a different file format; never send the whole line,
  // which may carry another service's secret, as a Bearer token.
  if (
    /\s/.test(candidate) ||
    /^[A-Za-z_][A-Za-z0-9_]*=/u.test(candidate) ||
    /^["']/u.test(candidate)
  ) {
    return undefined;
  }

  return candidate;
}

export interface ParsedCodexBaseUrl {
  baseUrl?: string;
  invalid: boolean;
  /**
   * True when `config.toml` explicitly selects a model provider, either with
   * top-level `model_provider` or through the active `profile`.
   */
  hasExplicitModelProvider: boolean;
  /**
   * `env_key` of the active `[model_providers.<name>]` table: the environment
   * variable whose key Codex sends to `baseUrl`. Undefined when not declared.
   */
  envKey?: string;
}

function resolveTomlUrlCandidates(
  rawCandidates: ReadonlyArray<string | undefined>,
): { baseUrl?: string; invalid: boolean } {
  const resolved = resolveCandidateUrls(rawCandidates);
  if (resolved.invalid || resolved.conflict) {
    return { baseUrl: undefined, invalid: true };
  }
  return { baseUrl: resolved.baseUrl, invalid: false };
}

/**
 * Extract the active `base_url` from a Codex `config.toml` file using a
 * fail-closed TOML v1.0 parser:
 * - Any TOML syntax error or non-string active `profile` / `model_provider` /
 *   `base_url` / `openai_base_url` / `env_key` returns `invalid: true`.
 * - The active provider is `[profiles.<profile>].model_provider` when a
 *   top-level `profile` is set and its table declares one, otherwise the
 *   top-level `model_provider`. A `profile` without a matching table is invalid.
 * - When a provider is selected, inspect ONLY the exact key
 *   `[model_providers.<provider>]` (never `.trim()` the provider key and never
 *   fall back to top-level `base_url` or inactive tables). When the provider
 *   is `"openai"`, also honor top-level `openai_base_url`. The table's
 *   `env_key` is returned so callers can confirm which key the URL serves.
 * - When no provider is selected, inspect top-level `base_url` and
 *   top-level `openai_base_url` (failing closed if they conflict or are invalid).
 */
export function parseCodexConfigBaseUrlDetailed(content: string): ParsedCodexBaseUrl {
  const parsed = parseToml(content);
  if (!parsed.ok) {
    return { baseUrl: undefined, invalid: true, hasExplicitModelProvider: false };
  }

  const root = parsed.value;
  let rawProvider: unknown;
  let hasModelProvider = Object.hasOwn(root, "model_provider");
  if (hasModelProvider) {
    rawProvider = root.model_provider;
  }

  if (Object.hasOwn(root, "profile")) {
    const profileName = root.profile;
    const profiles = Object.hasOwn(root, "profiles") ? root.profiles : undefined;
    if (
      typeof profileName !== "string" ||
      !isTomlTable(profiles) ||
      !Object.hasOwn(profiles, profileName) ||
      !isTomlTable(profiles[profileName])
    ) {
      return { baseUrl: undefined, invalid: true, hasExplicitModelProvider: true };
    }
    const profile = profiles[profileName];
    if (Object.hasOwn(profile, "model_provider")) {
      hasModelProvider = true;
      rawProvider = profile.model_provider;
    }
  }

  let rawTopLevelOpenAiBaseUrl: string | undefined;
  if (Object.hasOwn(root, "openai_base_url")) {
    if (typeof root.openai_base_url !== "string") {
      return {
        baseUrl: undefined,
        invalid: true,
        hasExplicitModelProvider: hasModelProvider,
      };
    }
    rawTopLevelOpenAiBaseUrl = root.openai_base_url;
  }

  if (hasModelProvider) {
    if (typeof rawProvider !== "string" || rawProvider.trim().length === 0) {
      return { baseUrl: undefined, invalid: true, hasExplicitModelProvider: true };
    }

    let rawProviderBaseUrl: string | undefined;
    let envKey: string | undefined;
    if (Object.hasOwn(root, "model_providers")) {
      const providersTable = root.model_providers;
      if (!isTomlTable(providersTable)) {
        return { baseUrl: undefined, invalid: true, hasExplicitModelProvider: true };
      }

      if (Object.hasOwn(providersTable, rawProvider)) {
        const activeTable = providersTable[rawProvider];
        if (!isTomlTable(activeTable)) {
          return { baseUrl: undefined, invalid: true, hasExplicitModelProvider: true };
        }
        if (Object.hasOwn(activeTable, "base_url")) {
          if (typeof activeTable.base_url !== "string") {
            return { baseUrl: undefined, invalid: true, hasExplicitModelProvider: true };
          }
          rawProviderBaseUrl = activeTable.base_url;
        }
        if (Object.hasOwn(activeTable, "env_key")) {
          if (typeof activeTable.env_key !== "string") {
            return { baseUrl: undefined, invalid: true, hasExplicitModelProvider: true };
          }
          envKey = activeTable.env_key;
        }
      }
    }

    const candidates =
      rawProvider === "openai"
        ? [rawProviderBaseUrl, rawTopLevelOpenAiBaseUrl]
        : [rawProviderBaseUrl];
    const resolved = resolveTomlUrlCandidates(candidates);
    return {
      baseUrl: resolved.baseUrl,
      invalid: resolved.invalid,
      hasExplicitModelProvider: true,
      ...(envKey !== undefined ? { envKey } : {}),
    };
  }

  let rawTopLevelBaseUrl: string | undefined;
  if (Object.hasOwn(root, "base_url")) {
    if (typeof root.base_url !== "string") {
      return { baseUrl: undefined, invalid: true, hasExplicitModelProvider: false };
    }
    rawTopLevelBaseUrl = root.base_url;
  }

  const resolved = resolveTomlUrlCandidates([
    rawTopLevelBaseUrl,
    rawTopLevelOpenAiBaseUrl,
  ]);
  return {
    baseUrl: resolved.baseUrl,
    invalid: resolved.invalid,
    hasExplicitModelProvider: false,
  };
}

/**
 * Backward-compatible helper returning only the normalized active `base_url` from `config.toml`.
 */
export function parseCodexConfigBaseUrl(content: string): string | undefined {
  return parseCodexConfigBaseUrlDetailed(content).baseUrl;
}

interface CandidateUrlResolution {
  baseUrl?: string;
  conflict: boolean;
  invalid: boolean;
}

function resolveCandidateUrls(
  rawCandidates: ReadonlyArray<string | undefined>,
): CandidateUrlResolution {
  const uniqueUrls = new Set<string>();
  let invalid = false;

  for (const raw of rawCandidates) {
    const trimmed = nonEmptyString(raw);
    if (!trimmed) {
      continue;
    }
    const normalized = normalizeGatewayBaseUrl(trimmed);
    if (normalized === null) {
      invalid = true;
    } else {
      uniqueUrls.add(normalized);
    }
  }

  if (uniqueUrls.size > 1) {
    return { baseUrl: undefined, conflict: true, invalid };
  }

  if (!invalid && uniqueUrls.size === 1) {
    return { baseUrl: [...uniqueUrls][0], conflict: false, invalid: false };
  }

  return { baseUrl: undefined, conflict: false, invalid };
}

/**
 * A provider only ever uses its own discovered URL: the provider-specific
 * variable or the explicitly shared `OMNIROUTE_BASE_URL` (both are part of
 * `direct`). It never inherits another provider's URL; without a URL of its
 * own it reports none, so only an explicit `omnirouteBaseUrl` can supply one.
 * `blocked` marks a provider whose own configuration rules out the gateway
 * (Codex with an explicit `model_provider` that has no `base_url`).
 */
function finalizeProviderUrlState(
  direct: CandidateUrlResolution,
  blocked = false,
): DiscoveredProviderUrlState {
  if (direct.conflict) {
    return { baseUrl: undefined, tainted: true, reason: "conflict" };
  }
  if (direct.invalid) {
    return { baseUrl: undefined, tainted: true, reason: "invalid" };
  }
  if (direct.baseUrl !== undefined) {
    return { baseUrl: direct.baseUrl, tainted: false };
  }
  if (blocked) {
    return { baseUrl: undefined, tainted: true, reason: "ambiguous_host" };
  }
  return { baseUrl: undefined, tainted: false };
}

/** File name of the discovered Claude Code key under `~/.config/bb/`. */
const CLAUDE_KEY_FILE_NAME = "omniroute-claude.key";

export interface ParsedClaudeSettings {
  /** `env.ANTHROPIC_BASE_URL`, untrimmed. */
  baseUrl?: string;
  /** Inline keys Claude Code sends (`env.ANTHROPIC_AUTH_TOKEN`, `env.ANTHROPIC_API_KEY`). */
  inlineKeys: string[];
  /** `apiKeyHelper`, the command whose output Claude Code sends as its key. */
  apiKeyHelper?: string;
  /** Names of all variables in `env` (they apply to `apiKeyHelper` too). */
  envNames: string[];
  invalid: boolean;
}

/**
 * Parse the parts of Claude Code's `settings.json` that decide which gateway
 * and key it uses. Strict JSON; a wrong type for any of these fields makes the
 * whole file invalid (fail closed).
 */
export function parseClaudeSettings(content: string): ParsedClaudeSettings {
  const invalid: ParsedClaudeSettings = { inlineKeys: [], envNames: [], invalid: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.replace(/^\uFEFF/u, ""));
  } catch {
    return invalid;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return invalid;
  }
  const settings = parsed as Record<string, unknown>;
  const result: ParsedClaudeSettings = { inlineKeys: [], envNames: [], invalid: false };
  if (Object.hasOwn(settings, "apiKeyHelper")) {
    if (typeof settings.apiKeyHelper !== "string") {
      return invalid;
    }
    result.apiKeyHelper = settings.apiKeyHelper;
  }
  if (!Object.hasOwn(settings, "env")) {
    return result;
  }
  const env = settings.env;
  if (env === null || typeof env !== "object" || Array.isArray(env)) {
    return invalid;
  }
  const envRecord = env as Record<string, unknown>;
  result.envNames = Object.keys(envRecord);
  for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
    if (!Object.hasOwn(envRecord, name)) {
      continue;
    }
    const value = envRecord[name];
    if (typeof value !== "string") {
      return invalid;
    }
    if (name === "ANTHROPIC_BASE_URL") {
      result.baseUrl = value;
    } else if (value.trim().length > 0) {
      result.inlineKeys.push(value.trim());
    }
  }
  return result;
}

/** How Claude Code's settings relate to the discovered Claude key. */
type ClaudeKeyBinding = "bound" | "other_key" | "unknown";

const SHELL_KEY_PATHS = (homeDir: string): string[] => {
  const relative = `.config/bb/${CLAUDE_KEY_FILE_NAME}`;
  const absolute = `${homeDir.replace(/\/+$/u, "")}/${relative}`;
  return [
    `~/${relative}`,
    `$HOME/${relative}`,
    `"$HOME/${relative}"`,
    `\${HOME}/${relative}`,
    `"\${HOME}/${relative}"`,
    absolute,
    `"${absolute}"`,
    `'${absolute}'`,
  ];
};

/** Only the blanks a shell itself ignores: spaces and tabs. */
function stripShellBlanks(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/gu, "");
}

/**
 * Printable ASCII and tabs only: anything else (a carriage return, a
 * non-breaking space) could make the shell read a different file name.
 */
const PLAIN_SHELL_TEXT = /^[\x20-\x7E\t]*$/u;
/** Paths a shell takes literally: no globbing, expansion, or quoting characters. */
const SHELL_LITERAL_PATH = /^[A-Za-z0-9._/~-]+$/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * The one command that prints the key file and nothing else, in the forms
 * bb hosts use: `cat <path>` or `tr -d "\r\n" < <path>`, optionally with
 * `exec` and `/bin/` or `/usr/bin/`, where `<path>` is exactly
 * `~/.config/bb/omniroute-claude.key` (as `~/…`, `$HOME/…`, `${HOME}/…`, or the
 * absolute path; quoted or not).
 */
function isKeyFileReaderCommand(command: string, homeDir: string): boolean {
  const keyPath = `(?:${SHELL_KEY_PATHS(homeDir).map(escapeRegExp).join("|")})`;
  const bin = "(?:/usr/bin/|/bin/)?";
  const newlines = `(?:"\\\\r\\\\n"|'\\\\r\\\\n'|"\\\\n"|'\\\\n'|"\\\\n\\\\r"|'\\\\n\\\\r')`;
  const reader = new RegExp(
    `^(?:exec[ \\t]+)?(?:${bin}cat[ \\t]+${keyPath}|${bin}tr[ \\t]+-d[ \\t]+${newlines}[ \\t]*<[ \\t]*${keyPath})$`,
    "u",
  );
  return reader.test(stripShellBlanks(command));
}

const SHEBANG = /^#!(?:\/bin\/(?:ba)?sh|\/usr\/bin\/env[ \t]+(?:ba)?sh)$/u;
/** `set` lines that print nothing (a bare `set -o` would list every option). */
const SILENT_SET_LINES = new Set([
  "set -e",
  "set -u",
  "set -eu",
  "set -ue",
  "set -e -u",
  "set -eo pipefail",
  "set -euo pipefail",
  "set -ueo pipefail",
  "set -o pipefail",
  "set -o errexit",
  "set -o nounset",
]);

/**
 * True when a helper script does nothing but print the key file: a shell
 * shebang, optional `set -e…` lines, comments, and exactly one reader
 * command (see `isKeyFileReaderCommand`). Nothing is executed.
 */
function isKeyFileReaderScript(content: string, homeDir: string): boolean {
  const lines = content.split("\n");
  if (!lines.every((line) => PLAIN_SHELL_TEXT.test(line))) {
    return false;
  }
  if (!SHEBANG.test(stripShellBlanks(lines[0] ?? ""))) {
    return false;
  }
  let readers = 0;
  for (const raw of lines.slice(1)) {
    const line = stripShellBlanks(raw);
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    if (SILENT_SET_LINES.has(line.replace(/[ \t]+/gu, " "))) {
      continue;
    }
    if (!isKeyFileReaderCommand(line, homeDir)) {
      return false;
    }
    readers += 1;
  }
  return readers === 1;
}

/**
 * Decide whether Claude Code sends the discovered key:
 * - inline keys in `settings.json`: bound only when they all equal it;
 *   any other inline key means Claude Code uses another key;
 * - otherwise `apiKeyHelper`: bound when it is itself a reader of
 *   `~/.config/bb/omniroute-claude.key`, or a single absolute or `~/` path
 *   (no `.`/`..` segments) to a script that is one (read with the same file
 *   checks, never executed);
 * - anything else, or no discovered key, cannot be verified.
 */
/**
 * Variables that change what a helper command reads or runs: `settings.json`
 * `env` also applies to `apiKeyHelper`, so with any of them set the helper
 * cannot be verified without running it.
 */
const HELPER_ENV_OVERRIDES = new Set(["HOME", "PATH", "ENV", "BASH_ENV", "IFS", "CDPATH", "SHELLOPTS", "BASHOPTS"]);

function resolveClaudeKeyBinding(
  settings: ParsedClaudeSettings,
  claudeKey: string | undefined,
  claudeKeyFileIsBare: boolean,
  homeDir: string,
  expectedUid: number | undefined,
  platform: NodeJS.Platform | undefined,
): ClaudeKeyBinding {
  if (claudeKey === undefined) {
    return "unknown";
  }
  if (settings.inlineKeys.length > 0) {
    return settings.inlineKeys.every((key) => key === claudeKey) ? "bound" : "other_key";
  }
  const helper = stripShellBlanks(settings.apiKeyHelper ?? "");
  if (
    !helper ||
    !PLAIN_SHELL_TEXT.test(helper) ||
    // The home directory is part of every recognized key path; with shell
    // characters in it the shell could resolve another file.
    !SHELL_LITERAL_PATH.test(homeDir) ||
    // The helper prints the file as it is: only a file holding exactly the
    // key (plus a line break) prints the key the plugin read from it.
    !claudeKeyFileIsBare ||
    settings.envNames.some((name) => HELPER_ENV_OVERRIDES.has(name) || name.startsWith("BASH_FUNC_"))
  ) {
    return "unknown";
  }
  if (isKeyFileReaderCommand(helper, homeDir)) {
    return "bound";
  }
  if (
    !/^(?:\/|~\/)/u.test(helper) ||
    // A trailing slash names a directory for the shell; path resolution here
    // would drop it and read the file instead.
    helper.endsWith("/") ||
    !SHELL_LITERAL_PATH.test(helper) ||
    hasRelativeTraversalSegments(helper)
  ) {
    return "unknown";
  }
  const scriptPath = helper.startsWith("~/")
    ? `${homeDir.replace(/\/+$/u, "")}/${helper.slice(2)}`
    : helper;
  const script = readRestrictedLocalFile(scriptPath, {
    requireStrictPermissions: false,
    rejectGroupWorldWritable: true,
    expectedUid,
    platform,
  });
  // Claude Code runs the script itself, so it must be executable by its owner.
  return script.ok && (script.mode & 0o100) !== 0 && isKeyFileReaderScript(script.content, homeDir)
    ? "bound"
    : "unknown";
}

/**
 * Claude Code's settings file: `$CLAUDE_CONFIG_DIR/settings.json` (taken as
 * is: absolute, no `.`/`..` segments, never trimmed or normalized), else
 * `<homeDir>/.claude/settings.json`. Null when the configured directory is
 * not acceptable.
 */
function resolveClaudeSettingsPath(options: LocalDiscoveryOptions, homeDir: string): string | null {
  let dir: string | undefined = options.claudeConfigDir;
  if (dir === undefined && options.homeDir === undefined) {
    const fromEnv = process.env.CLAUDE_CONFIG_DIR;
    dir = fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : undefined;
  }
  if (dir === undefined) {
    return path.join(homeDir, ".claude", "settings.json");
  }
  if (!path.isAbsolute(dir) || hasRelativeTraversalSegments(dir)) {
    return null;
  }
  return `${dir.replace(/\/+$/u, "")}/settings.json`;
}

/** Environment variable that holds the discovered Codex OmniRoute key. */
const CODEX_KEY_ENV_VAR = "OMNIROUTE_API_KEY";

/**
 * Discover local OmniRoute virtual keys and per-provider gateway origins from standard BB host files:
 * - `~/.config/bb/omniroute-runtime.env` (0600 strict)
 * - `~/.config/bb/omniroute-claude.key` (0600 strict)
 * - `~/.codex/config.toml` (non-secret active `base_url`, used for the Codex key only when the
 *   active provider's `env_key` is `OMNIROUTE_API_KEY`; symlink, UID, and non-group/world-writable checked)
 * - `~/.claude/settings.json` or `$CLAUDE_CONFIG_DIR/settings.json` (`env.ANTHROPIC_BASE_URL`,
 *   used for the Claude key only when the settings show Claude Code sends that key; same checks)
 *
 * On Windows no file is read: the result is empty, with one warning.
 */

export function discoverLocalOmniRoute(
  options: LocalDiscoveryOptions = {},
): DiscoveredOmniRouteConfig {
  const { platform, expectedUid } = options;
  if (!localFilePermissionsVerifiable(platform)) {
    return emptyDiscovery([
      "Local OmniRoute auto-discovery is not supported on Windows, because file permissions cannot be verified there: no local file was read. Set omnirouteBaseUrl and the virtual keys in the plugin settings instead; turn off autoDiscoverLocalOmniRoute to stop this message.",
    ]);
  }
  const homeDir = options.homeDir ?? os.homedir();
  const warnings: string[] = [];

  let envVars: Record<string, string> = Object.create(null) as Record<string, string>;
  let codexKey: string | undefined;
  let claudeKey: string | undefined;
  let antigravityKey: string | undefined;
  let runtimeEnvRejected = false;

  const runtimeEnvPath = path.join(homeDir, ".config", "bb", "omniroute-runtime.env");
  const runtimeEnv = readRestrictedLocalFile(runtimeEnvPath, {
    requireStrictPermissions: true,
    expectedUid,
    platform,
  });
  if (runtimeEnv.ok) {
    const parsedEnv = parseDotenvDetailed(runtimeEnv.content);
    if (parsedEnv.ok) {
      envVars = parsedEnv.vars;
      codexKey = nonEmptyString(envVars.OMNIROUTE_API_KEY);
      antigravityKey = nonEmptyString(envVars.GEMINI_API_KEY);
    } else {
      runtimeEnvRejected = true;
      warnings.push(
        `Refusing to use malformed ~/.config/bb/omniroute-runtime.env: ${parsedEnv.error}`,
      );
      warnings.push(
        "Disabled auto-discovered local OmniRoute keys because ~/.config/bb/omniroute-runtime.env failed syntax checks.",
      );
    }
  } else if (runtimeEnv.reason !== "missing") {
    runtimeEnvRejected = true;
    warnings.push(runtimeEnv.message);
    warnings.push(
      "Disabled auto-discovered local OmniRoute keys because ~/.config/bb/omniroute-runtime.env failed security checks.",
    );
  }

  let claudeKeyFileIsBare = false;
  const claudeKeyPath = path.join(homeDir, ".config", "bb", "omniroute-claude.key");
  const claudeKeyFile = readRestrictedLocalFile(claudeKeyPath, {
    requireStrictPermissions: true,
    expectedUid,
    platform,
  });
  if (claudeKeyFile.ok) {
    claudeKey = parseRawKeyFile(claudeKeyFile.content);
    claudeKeyFileIsBare =
      claudeKey !== undefined && /^[^\r\n]+(?:\r?\n)?$/u.test(claudeKeyFile.content) &&
      claudeKeyFile.content.replace(/\r?\n$/u, "") === claudeKey;
    if (claudeKey === undefined) {
      warnings.push(
        "Ignored ~/.config/bb/omniroute-claude.key: it must contain exactly one bare key (no NAME=value lines or quotes).",
      );
    }
  } else if (claudeKeyFile.reason !== "missing") {
    warnings.push(claudeKeyFile.message);
  }

  // Always inspect ~/.codex/config.toml so Codex's configured gateway URL is never
  // silently shadowed by another provider's URL from omniroute-runtime.env.
  let codexToml: ParsedCodexBaseUrl = {
    baseUrl: undefined,
    invalid: false,
    hasExplicitModelProvider: false,
  };
  let codexConfigInvalid = false;
  const codexConfigPath = path.join(homeDir, ".codex", "config.toml");
  const codexConfig = readRestrictedLocalFile(codexConfigPath, {
    requireStrictPermissions: false,
    rejectGroupWorldWritable: true,
    expectedUid,
    platform,
  });
  if (codexConfig.ok) {
    codexToml = parseCodexConfigBaseUrlDetailed(codexConfig.content);
    if (codexToml.invalid) {
      warnings.push("Ignored invalid or unparseable ~/.codex/config.toml.");
    }
  } else if (codexConfig.reason !== "missing") {
    codexConfigInvalid = true;
    warnings.push(codexConfig.message);
  }

  // Claude Code may get its gateway from settings.json instead of the runtime env.
  let claudeSettings: ParsedClaudeSettings = { inlineKeys: [], envNames: [], invalid: false };
  let claudeSettingsInvalid = false;
  const claudeSettingsPath = resolveClaudeSettingsPath(options, homeDir);
  if (claudeSettingsPath === null) {
    claudeSettingsInvalid = true;
    warnings.push(
      "Ignored CLAUDE_CONFIG_DIR: it must be an absolute path without . or .. segments. The Claude Code gateway URL is not discovered from settings.json.",
    );
  } else {
    const claudeSettingsFile = readRestrictedLocalFile(claudeSettingsPath, {
      requireStrictPermissions: false,
      rejectGroupWorldWritable: true,
      expectedUid,
      platform,
    });
    if (claudeSettingsFile.ok) {
      claudeSettings = parseClaudeSettings(claudeSettingsFile.content);
      if (claudeSettings.invalid) {
        claudeSettingsInvalid = true;
        warnings.push("Ignored invalid Claude Code settings.json.");
      }
    } else if (claudeSettingsFile.reason !== "missing") {
      claudeSettingsInvalid = true;
      warnings.push(claudeSettingsFile.message);
    }
  }
  const claudeSettingsUrl = claudeSettingsInvalid ? undefined : claudeSettings.baseUrl;
  const claudeBinding: ClaudeKeyBinding =
    claudeSettingsInvalid
      ? "unknown"
      : resolveClaudeKeyBinding(claudeSettings, claudeKey, claudeKeyFileIsBare, homeDir, expectedUid, platform);
  if (claudeKey !== undefined && claudeBinding === "other_key") {
    warnings.push(
      "Claude Code settings.json sends a different key than ~/.config/bb/omniroute-claude.key, so the discovered Claude key is not used.",
    );
  } else if (
    claudeKey !== undefined &&
    nonEmptyString(claudeSettingsUrl) !== undefined &&
    claudeBinding === "unknown"
  ) {
    warnings.push(
      "Did not use ANTHROPIC_BASE_URL from Claude Code settings.json: its apiKeyHelper or inline key does not show that Claude Code sends ~/.config/bb/omniroute-claude.key.",
    );
  }

  // Fail closed across all auto-discovered keys when omniroute-runtime.env exists
  // on disk but failed integrity/permission checks: we cannot know which gateway
  // origins it declared, so no discovered key may fall back to another file or URL.
  if (runtimeEnvRejected) {
    return {
      baseUrl: undefined,
      hostUrlsAmbiguous: true,
      providerUrls: {
        codex: { baseUrl: undefined, tainted: true, reason: "invalid" },
        claude: { baseUrl: undefined, tainted: true, reason: "invalid" },
        antigravity: { baseUrl: undefined, tainted: true, reason: "invalid" },
      },
      claudeKeyUrl: { baseUrl: undefined, tainted: true, reason: "invalid" },
      codexKey,
      claudeKey,
      antigravityKey,
      warnings,
    };
  }

  const directAntigravity = resolveCandidateUrls([
    envVars.OMNIROUTE_BASE_URL,
    envVars.GOOGLE_GEMINI_BASE_URL,
  ]);
  // A settings.json URL serves the discovered Claude key only when the settings
  // show Claude Code sends that key. An unverified one still takes part in the
  // conflict check, so a differing runtime env URL is never trusted blindly.
  const directClaudeBase = resolveCandidateUrls([
    envVars.OMNIROUTE_BASE_URL,
    envVars.ANTHROPIC_BASE_URL,
    claudeSettingsUrl,
  ]);
  const runtimeClaudeUrl = resolveCandidateUrls([
    envVars.OMNIROUTE_BASE_URL,
    envVars.ANTHROPIC_BASE_URL,
  ]).baseUrl;
  // The provider URL (for any Claude key: explicit settings, extra targets)
  // comes from the runtime env only; settings.json takes part in the
  // conflict check.
  const directClaude: CandidateUrlResolution = {
    baseUrl: runtimeClaudeUrl,
    conflict: directClaudeBase.conflict,
    invalid: directClaudeBase.invalid || claudeSettingsInvalid,
  };
  // The discovered key's URL may also come from settings.json, which binds
  // that URL to exactly this key.
  const discoveredClaudeKeyUrl: CandidateUrlResolution = {
    ...directClaude,
    baseUrl: claudeBinding === "bound" ? directClaudeBase.baseUrl : runtimeClaudeUrl,
  };
  // A config.toml URL serves the discovered Codex key only when the active
  // provider declares that Codex sends exactly this key (`env_key`). Otherwise
  // the URL belongs to another key or gateway and must not receive it.
  const codexTomlBound =
    codexToml.baseUrl !== undefined && codexToml.envKey === CODEX_KEY_ENV_VAR;
  const codexTomlUnbound = codexToml.baseUrl !== undefined && !codexTomlBound;
  // Codex does not send OMNIROUTE_API_KEY when config.toml explicitly selects a
  // provider that is not bound to it (a different env_key, or none, e.g. the
  // built-in "openai" provider with its own auth), or points Codex at a URL
  // without that binding. Then OMNIROUTE_API_KEY is not Codex's key, so no URL
  // may receive it, not even OPENAI_BASE_URL: matching or leftover addresses do
  // not prove matching credentials. Decided before any URL is chosen.
  const codexKeyUnbound =
    codexTomlUnbound ||
    (codexToml.hasExplicitModelProvider && codexToml.envKey !== CODEX_KEY_ENV_VAR) ||
    (codexToml.envKey !== undefined && codexToml.envKey !== CODEX_KEY_ENV_VAR);
  const directCodexBase = resolveCandidateUrls([
    envVars.OMNIROUTE_BASE_URL,
    envVars.OPENAI_BASE_URL,
    codexTomlBound ? codexToml.baseUrl : undefined,
  ]);
  const directCodex: CandidateUrlResolution = {
    baseUrl:
      codexConfigInvalid || codexToml.invalid ? undefined : directCodexBase.baseUrl,
    conflict: directCodexBase.conflict,
    invalid: directCodexBase.invalid || codexConfigInvalid || codexToml.invalid,
  };

  const hostAll = resolveCandidateUrls([
    envVars.OMNIROUTE_BASE_URL,
    envVars.GOOGLE_GEMINI_BASE_URL,
    envVars.ANTHROPIC_BASE_URL,
    envVars.OPENAI_BASE_URL,
    codexToml.baseUrl,
    claudeSettingsUrl,
  ]);
  const anyInvalid =
    hostAll.invalid || codexConfigInvalid || codexToml.invalid || claudeSettingsInvalid;
  const hostUrlsAmbiguous = hostAll.conflict || anyInvalid;
  // Only the explicitly shared OMNIROUTE_BASE_URL may serve targets that are not
  // tied to one provider; a provider-specific URL is never shared.
  const explicitShared = resolveCandidateUrls([envVars.OMNIROUTE_BASE_URL]);
  const sharedHostUrl = !hostUrlsAmbiguous ? explicitShared.baseUrl : undefined;

  // If ~/.codex/config.toml explicitly selected a model_provider whose table defines
  // no base_url (e.g. built-in OpenAI), or points Codex at a URL that is not bound
  // to OMNIROUTE_API_KEY, Codex does not use this key with the gateway: keep the
  // discovered Codex key off any gateway URL found on this host.
  const codexBlocked =
    (codexToml.hasExplicitModelProvider || codexTomlUnbound) &&
    (hostAll.baseUrl !== undefined || hostUrlsAmbiguous);

  return {
    baseUrl: sharedHostUrl,
    hostUrlsAmbiguous,
    providerUrls: {
      codex: codexKeyUnbound
        ? { baseUrl: undefined, tainted: true, reason: "conflict" }
        : finalizeProviderUrlState(directCodex, codexBlocked),
      claude: finalizeProviderUrlState(directClaude),
      antigravity: finalizeProviderUrlState(directAntigravity),
    },
    // Claude Code sends another key: the discovered one is not used anywhere.
    claudeKeyUrl:
      claudeBinding === "other_key"
        ? { baseUrl: undefined, tainted: true, reason: "conflict" }
        : finalizeProviderUrlState(discoveredClaudeKeyUrl),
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
