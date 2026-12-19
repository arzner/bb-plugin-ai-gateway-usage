import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import type { GatewayKeyTarget } from "./adapters/types.js";
import {
  discoverLocalOmniRoute,
  normalizeGatewayBaseUrl,
  parseDotenvDetailed,
  readRestrictedLocalFile,
  type DiscoveredOmniRouteConfig,
  type DiscoveredProviderUrlState,
  type LocalDiscoveryOptions,
} from "./security/local-discovery.js";

export type SecretKeySettingName =
  | "omnirouteCodexKey"
  | "omnirouteClaudeKey"
  | "omnirouteAntigravityKey";

export const RESERVED_BUILTIN_TARGET_IDS: ReadonlySet<string> = new Set([
  "omniroute:codex",
  "omniroute:claude-code",
  "omniroute:acp-antigravity",
]);

const TARGET_ID_PATTERN = /^[a-z0-9][a-z0-9:_-]*$/iu;

const extraTargetEntrySchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(128)
      .superRefine((value, ctx) => {
        if (!TARGET_ID_PATTERN.test(value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              'Target id must start with an alphanumeric character and contain only letters, digits, ":", "_", or "-" (cannot contain "~" or whitespace).',
          });
          return;
        }
        if (RESERVED_BUILTIN_TARGET_IDS.has(value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Target id "${value}" is reserved for built-in OmniRoute settings.`,
          });
        }
      }),
    adapter: z.enum(["omniroute"]),
    providerId: z.string().min(1).max(128),
    gatewayProviderHint: z.string().min(1).max(64).optional(),
    label: z.string().min(1).max(128),
    baseUrl: z
      .string()
      .min(1)
      .refine(
        (value) => normalizeGatewayBaseUrl(value) !== null,
        "baseUrl must be an http:// or https:// URL without embedded credentials",
      )
      .optional(),
    keySetting: z
      .enum([
        "omnirouteCodexKey",
        "omnirouteClaudeKey",
        "omnirouteAntigravityKey",
      ])
      .optional(),
    keyFile: z.string().min(1).max(512).optional(),
    keyEnvVar: z.string().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const hasSetting = entry.keySetting !== undefined;
    const hasFile = entry.keyFile !== undefined;
    if (hasSetting === hasFile) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Specify exactly one of keySetting or keyFile",
      });
    }
    if (entry.keyEnvVar !== undefined && !hasFile) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "keyEnvVar can only be used together with keyFile",
      });
    }
  });

export const extraTargetsArraySchema = z
  .array(extraTargetEntrySchema)
  .max(32)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (let index = 0; index < entries.length; index += 1) {
      const id = entries[index]!.id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, "id"],
          message: `Duplicate target id "${id}"`,
        });
      }
      seen.add(id);
    }
  });

export type ExtraTargetEntry = z.infer<typeof extraTargetEntrySchema>;

export function validateExtraTargetsJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return "Additional gateway targets must be valid JSON.";
  }
  const result = extraTargetsArraySchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    return issue?.message ?? "Invalid additional gateway targets configuration.";
  }
  return null;
}

export const extraTargetsJsonStringSchema = z
  .string()
  .max(16_384, "Additional gateway targets JSON must be at most 16384 characters.")
  .superRefine((value, ctx) => {
    const error = validateExtraTargetsJson(value);
    if (error !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: error,
      });
    }
  });

export const baseUrlSettingSchema = z
  .string()
  .max(512)
  .refine(
    (value) => value.trim() === "" || normalizeGatewayBaseUrl(value) !== null,
    "Must be an http:// or https:// URL without embedded credentials.",
  );

export const sourceLabelSettingSchema = z
  .string()
  .max(64, "Source label must be at most 64 characters.");

export function definePluginSettings(bb: BbPluginApi) {
  return bb.settings.define({
    sourceLabel: {
      type: "string",
      label: "Source label",
      description:
        "Label shown in the top-right source picker of BB's Provider usage card.",
      default: "AI Gateway",
      experimental_schema: sourceLabelSettingSchema,
    },
    autoDiscoverLocalOmniRoute: {
      type: "boolean",
      label: "Auto-discover local OmniRoute files",
      description:
        "Read 0600 local OmniRoute runtime files (~/.config/bb/omniroute-runtime.env, ~/.config/bb/omniroute-claude.key) and ~/.codex/config.toml base_url when explicit settings are left blank.",
      default: true,
    },
    omnirouteBaseUrl: {
      type: "string",
      label: "OmniRoute base URL",
      description:
        "Gateway origin URL, for example https://gateway.example.com. Trailing /v1, /api/v1, or /v1beta suffixes are stripped automatically.",
      default: "",
      experimental_schema: baseUrlSettingSchema,
    },
    omnirouteCodexKey: {
      type: "string",
      label: "OmniRoute Codex virtual key",
      description:
        "Key-scoped virtual API key for OpenAI Codex (requires self:usage; grant self:account-quota for upstream windows).",
      secret: true,
    },
    omnirouteClaudeKey: {
      type: "string",
      label: "OmniRoute Claude Code virtual key",
      description:
        "Key-scoped virtual API key for Anthropic Claude Code (requires self:usage; grant self:account-quota for upstream windows).",
      secret: true,
    },
    omnirouteAntigravityKey: {
      type: "string",
      label: "OmniRoute Antigravity virtual key",
      description:
        "Key-scoped virtual API key for Google Antigravity ACP (requires self:usage; grant self:account-quota for upstream windows).",
      secret: true,
    },
    extraTargetsJson: {
      type: "string",
      label: "Additional gateway targets (JSON)",
      description:
        "Optional JSON array of additional targets referencing a secret setting (keySetting) or a local 0600 file (keyFile). Never embed raw API keys here.",
      experimental_multiline: true,
      default: "[]",
      experimental_schema: extraTargetsJsonStringSchema,
    },
  });
}

export interface PluginSettingsSnapshot {
  sourceLabel: string;
  autoDiscoverLocalOmniRoute: boolean;
  omnirouteBaseUrl: string;
  omnirouteCodexKey?: string;
  omnirouteClaudeKey?: string;
  omnirouteAntigravityKey?: string;
  extraTargetsJson: string;
}

export interface ResolvedGatewayConfig {
  sourceLabel: string;
  targets: GatewayKeyTarget[];
  missingBaseUrl: boolean;
  warnings: string[];
}

function trimNonEmpty(value: string | undefined | null): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readExtraTargetKeyFile(
  entry: ExtraTargetEntry,
  options?: LocalDiscoveryOptions,
): { apiKey: string | null; warning?: string } {
  const filePath = entry.keyFile;
  if (!filePath) {
    return { apiKey: null };
  }
  const read = readRestrictedLocalFile(filePath, options);
  if (!read.ok) {
    return {
      apiKey: null,
      warning: `Skipped target "${entry.id}": keyFile ${read.reason}`,
    };
  }
  if (entry.keyEnvVar) {
    const parsedEnv = parseDotenvDetailed(read.content);
    if (!parsedEnv.ok) {
      return {
        apiKey: null,
        warning: `Skipped target "${entry.id}": keyFile is malformed (${parsedEnv.error})`,
      };
    }
    const envMap = parsedEnv.vars;
    const rawValue = Object.hasOwn(envMap, entry.keyEnvVar)
      ? envMap[entry.keyEnvVar]
      : undefined;
    const value = trimNonEmpty(rawValue);
    if (!value) {
      return {
        apiKey: null,
        warning: `Skipped target "${entry.id}": keyEnvVar "${entry.keyEnvVar}" was not found in keyFile`,
      };
    }
    return { apiKey: value };
  }
  const firstLine = read.content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("#"));
  if (!firstLine) {
    return {
      apiKey: null,
      warning: `Skipped target "${entry.id}": keyFile is empty`,
    };
  }
  return { apiKey: firstLine };
}

function providerUrlStateForKeySetting(
  keySetting: SecretKeySettingName,
  discovered: DiscoveredOmniRouteConfig,
): DiscoveredProviderUrlState {
  switch (keySetting) {
    case "omnirouteCodexKey":
      return discovered.providerUrls.codex;
    case "omnirouteClaudeKey":
      return discovered.providerUrls.claude;
    case "omnirouteAntigravityKey":
      return discovered.providerUrls.antigravity;
  }
}

function providerUrlStateForSlug(
  rawSlug: string,
  discovered: DiscoveredOmniRouteConfig,
): DiscoveredProviderUrlState | null {
  const normalized = rawSlug.trim().toLowerCase();
  if (
    normalized === "codex" ||
    normalized === "openai" ||
    normalized === "openai-codex"
  ) {
    return discovered.providerUrls.codex;
  }
  if (
    normalized === "claude" ||
    normalized === "anthropic" ||
    normalized === "claude-code"
  ) {
    return discovered.providerUrls.claude;
  }
  if (
    normalized === "agy" ||
    normalized === "antigravity" ||
    normalized === "acp-antigravity" ||
    normalized === "google-antigravity"
  ) {
    return discovered.providerUrls.antigravity;
  }
  return null;
}

function resolveExtraTargetBaseUrl(
  entry: ExtraTargetEntry,
  explicitBaseUrl: string | null,
  sharedHostUrl: string | null,
  discovered: DiscoveredOmniRouteConfig,
): { baseUrl: string | null; warning?: string } {
  if (entry.baseUrl) {
    const normalized = normalizeGatewayBaseUrl(entry.baseUrl);
    return normalized
      ? { baseUrl: normalized }
      : {
          baseUrl: null,
          warning: `Skipped target "${entry.id}": invalid baseUrl.`,
        };
  }

  if (explicitBaseUrl !== null) {
    return { baseUrl: explicitBaseUrl };
  }

  const targetState = providerUrlStateForSlug(
    entry.gatewayProviderHint ?? entry.providerId,
    discovered,
  );

  if (entry.keySetting) {
    const settingState = providerUrlStateForKeySetting(
      entry.keySetting,
      discovered,
    );
    if (settingState.tainted || !settingState.baseUrl) {
      return {
        baseUrl: null,
        warning: settingState.tainted
          ? `Skipped target "${entry.id}": local gateway URL discovery for secret setting "${entry.keySetting}" is ambiguous or tainted; set baseUrl on the extra target or configure omnirouteBaseUrl.`
          : `Skipped target "${entry.id}": no baseUrl configured or discovered for secret setting "${entry.keySetting}".`,
      };
    }
    if (
      targetState !== null &&
      (targetState.tainted ||
        !targetState.baseUrl ||
        targetState.baseUrl !== settingState.baseUrl)
    ) {
      return {
        baseUrl: null,
        warning: `Skipped target "${entry.id}": discovered gateway URL for provider "${entry.gatewayProviderHint ?? entry.providerId}" does not unambiguously match "${entry.keySetting}"; set baseUrl explicitly on the extra target or configure omnirouteBaseUrl.`,
      };
    }
    return { baseUrl: settingState.baseUrl };
  }

  // entry.keyFile
  if (targetState !== null) {
    if (targetState.tainted) {
      return {
        baseUrl: null,
        warning: `Skipped target "${entry.id}": local gateway URL discovery for provider "${entry.gatewayProviderHint ?? entry.providerId}" is ambiguous or tainted; set baseUrl on the extra target or configure omnirouteBaseUrl.`,
      };
    }
    if (!targetState.baseUrl) {
      return {
        baseUrl: null,
        warning: `Skipped target "${entry.id}": no baseUrl configured or discovered.`,
      };
    }
    return { baseUrl: targetState.baseUrl };
  }

  // Custom unknown provider slug with keyFile: only use sharedHostUrl when the host
  // has zero ambiguity and no built-in provider's URL state is tainted.
  const anyProviderTainted =
    discovered.providerUrls.codex.tainted ||
    discovered.providerUrls.claude.tainted ||
    discovered.providerUrls.antigravity.tainted;
  if (!discovered.hostUrlsAmbiguous && !anyProviderTainted && sharedHostUrl) {
    return { baseUrl: sharedHostUrl };
  }
  return {
    baseUrl: null,
    warning:
      discovered.hostUrlsAmbiguous || anyProviderTainted
        ? `Skipped target "${entry.id}": local gateway URLs are ambiguous or tainted; set baseUrl on the extra target or configure omnirouteBaseUrl.`
        : `Skipped target "${entry.id}": no baseUrl configured or discovered.`,
  };
}

/**
 * Decide the single gateway origin each secret key setting may be sent to.
 * The built-in target's origin, when it is registered with the explicit key,
 * is authoritative. Otherwise every extra target using the setting must agree
 * on one origin; on disagreement the setting maps to `null` and all of its
 * extra targets are rejected, so the outcome never depends on their order.
 */
function allowedSecretSlotOrigins(
  entries: readonly ExtraTargetEntry[],
  builtInOrigins: ReadonlyMap<SecretKeySettingName, string>,
  resolveOrigin: (entry: ExtraTargetEntry) => string | null,
): Map<SecretKeySettingName, string | null> {
  const extraOrigins = new Map<SecretKeySettingName, Set<string>>();
  for (const entry of entries) {
    if (!entry.keySetting || builtInOrigins.has(entry.keySetting)) {
      continue;
    }
    const origin = resolveOrigin(entry);
    if (origin === null) {
      continue;
    }
    const slotOrigins = extraOrigins.get(entry.keySetting) ?? new Set<string>();
    slotOrigins.add(origin);
    extraOrigins.set(entry.keySetting, slotOrigins);
  }
  const allowed = new Map<SecretKeySettingName, string | null>(builtInOrigins);
  for (const [slot, slotOrigins] of extraOrigins) {
    allowed.set(slot, slotOrigins.size === 1 ? [...slotOrigins][0]! : null);
  }
  return allowed;
}

export function resolveGatewayConfig(
  settings: PluginSettingsSnapshot,
  discoveryOptions?: LocalDiscoveryOptions,
): ResolvedGatewayConfig {
  const warnings: string[] = [];
  const sourceLabel = trimNonEmpty(settings.sourceLabel) ?? "AI Gateway";

  const discovered = settings.autoDiscoverLocalOmniRoute
    ? discoverLocalOmniRoute(discoveryOptions)
    : {
        baseUrl: undefined,
        hostUrlsAmbiguous: false,
        providerUrls: {
          codex: { baseUrl: undefined, tainted: false },
          claude: { baseUrl: undefined, tainted: false },
          antigravity: { baseUrl: undefined, tainted: false },
        },
        codexKey: undefined,
        claudeKey: undefined,
        antigravityKey: undefined,
        warnings: [],
      };
  warnings.push(...discovered.warnings);

  const explicitBaseUrlRaw = trimNonEmpty(settings.omnirouteBaseUrl);
  let explicitBaseUrl: string | null = null;
  if (explicitBaseUrlRaw !== null) {
    explicitBaseUrl = normalizeGatewayBaseUrl(explicitBaseUrlRaw);
    if (explicitBaseUrl === null) {
      warnings.push("Ignored invalid omnirouteBaseUrl setting.");
    }
  }

  const sharedHostUrl = !discovered.hostUrlsAmbiguous
    ? (discovered.baseUrl ?? null)
    : null;

  const builtInSpecs: ReadonlyArray<{
    id: string;
    providerId: string;
    gatewayProviderHint: string;
    label: string;
    keySetting: SecretKeySettingName;
    explicitKey: string | null;
    discoveredKey: string | null;
    discoveredUrlState: {
      baseUrl?: string;
      tainted: boolean;
      reason?: "conflict" | "invalid" | "ambiguous_host";
    };
  }> = [
    {
      id: "omniroute:codex",
      providerId: "codex",
      gatewayProviderHint: "codex",
      label: "Codex (OmniRoute)",
      keySetting: "omnirouteCodexKey",
      explicitKey: trimNonEmpty(settings.omnirouteCodexKey),
      discoveredKey: discovered.codexKey ?? null,
      discoveredUrlState: discovered.providerUrls.codex,
    },
    {
      id: "omniroute:claude-code",
      providerId: "claude-code",
      gatewayProviderHint: "claude",
      label: "Claude Code (OmniRoute)",
      keySetting: "omnirouteClaudeKey",
      explicitKey: trimNonEmpty(settings.omnirouteClaudeKey),
      discoveredKey: discovered.claudeKey ?? null,
      discoveredUrlState: discovered.providerUrls.claude,
    },
    {
      id: "omniroute:acp-antigravity",
      providerId: "acp-antigravity",
      gatewayProviderHint: "agy",
      label: "Antigravity (OmniRoute)",
      keySetting: "omnirouteAntigravityKey",
      explicitKey: trimNonEmpty(settings.omnirouteAntigravityKey),
      discoveredKey: discovered.antigravityKey ?? null,
      discoveredUrlState: discovered.providerUrls.antigravity,
    },
  ];

  const targetMap = new Map<string, GatewayKeyTarget>();
  let anyKeyWithoutBaseUrl = false;
  const skippedMismatchedDiscovered: string[] = [];
  const skippedAmbiguousDiscovered: string[] = [];
  const skippedNoUrlDiscovered: string[] = [];
  // Gateway origin each secret key setting is bound to by its built-in target.
  // A secret key is only ever sent to one gateway origin.
  const secretSlotOrigins = new Map<SecretKeySettingName, string>();

  for (const spec of builtInSpecs) {
    if (spec.explicitKey) {
      let resolvedBaseUrl: string | null = explicitBaseUrl;
      if (resolvedBaseUrl === null) {
        if (spec.discoveredUrlState.tainted) {
          anyKeyWithoutBaseUrl = true;
          warnings.push(
            `Skipped target "${spec.id}": omnirouteBaseUrl is empty and local URL discovery for ${spec.id} is ambiguous, conflicting, or invalid. Configure omnirouteBaseUrl explicitly.`,
          );
          continue;
        }
        resolvedBaseUrl = spec.discoveredUrlState.baseUrl ?? null;
      }
      if (!resolvedBaseUrl) {
        anyKeyWithoutBaseUrl = true;
        continue;
      }
      targetMap.set(spec.id, {
        id: spec.id,
        adapter: "omniroute",
        providerId: spec.providerId,
        gatewayProviderHint: spec.gatewayProviderHint,
        label: spec.label,
        baseUrl: resolvedBaseUrl,
        apiKey: spec.explicitKey,
      });
      secretSlotOrigins.set(spec.keySetting, resolvedBaseUrl);
      continue;
    }

    if (!spec.discoveredKey) {
      continue;
    }

    if (spec.discoveredUrlState.tainted) {
      skippedAmbiguousDiscovered.push(spec.id);
      continue;
    }

    const providerDiscoveredUrl = spec.discoveredUrlState.baseUrl ?? null;
    if (explicitBaseUrl !== null) {
      if (
        providerDiscoveredUrl !== null &&
        providerDiscoveredUrl !== explicitBaseUrl
      ) {
        skippedMismatchedDiscovered.push(spec.id);
        continue;
      }
      targetMap.set(spec.id, {
        id: spec.id,
        adapter: "omniroute",
        providerId: spec.providerId,
        gatewayProviderHint: spec.gatewayProviderHint,
        label: spec.label,
        baseUrl: explicitBaseUrl,
        apiKey: spec.discoveredKey,
      });
      continue;
    }

    if (!providerDiscoveredUrl) {
      anyKeyWithoutBaseUrl = true;
      skippedNoUrlDiscovered.push(spec.id);
      continue;
    }

    targetMap.set(spec.id, {
      id: spec.id,
      adapter: "omniroute",
      providerId: spec.providerId,
      gatewayProviderHint: spec.gatewayProviderHint,
      label: spec.label,
      baseUrl: providerDiscoveredUrl,
      apiKey: spec.discoveredKey,
    });
  }

  if (skippedAmbiguousDiscovered.length > 0) {
    warnings.push(
      `Skipped auto-discovered local OmniRoute key(s) (${skippedAmbiguousDiscovered.join(", ")}) because local gateway URL configuration is conflicting, invalid, or ambiguous across providers. Configure explicit secret key settings and omnirouteBaseUrl.`,
    );
  }

  if (skippedNoUrlDiscovered.length > 0) {
    warnings.push(
      `Skipped auto-discovered local OmniRoute key(s) (${skippedNoUrlDiscovered.join(", ")}) because no gateway URL was discovered for that provider. A provider never uses another provider's URL: set its own base URL variable, OMNIROUTE_BASE_URL, or omnirouteBaseUrl.`,
    );
  }

  if (skippedMismatchedDiscovered.length > 0) {
    warnings.push(
      `Skipped auto-discovered local OmniRoute key(s) (${skippedMismatchedDiscovered.join(", ")}) because omnirouteBaseUrl points to a different origin than the discovered gateway URL. Configure explicit secret key settings or align omnirouteBaseUrl.`,
    );
  }

  const rawExtra = settings.extraTargetsJson.trim();
  if (rawExtra.length > 0 && rawExtra !== "[]") {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawExtra);
    } catch {
      warnings.push("Ignored invalid extraTargetsJson: malformed JSON.");
      parsedJson = null;
    }
    if (parsedJson !== null) {
      const parsed = extraTargetsArraySchema.safeParse(parsedJson);
      if (!parsed.success) {
        warnings.push(
          `Ignored invalid extraTargetsJson: ${parsed.error.issues[0]?.message ?? "schema mismatch"}.`,
        );
      } else {
        const slotOrigins = allowedSecretSlotOrigins(
          parsed.data,
          secretSlotOrigins,
          (entry) =>
            RESERVED_BUILTIN_TARGET_IDS.has(entry.id) || targetMap.has(entry.id)
              ? null
              : resolveExtraTargetBaseUrl(
                  entry,
                  explicitBaseUrl,
                  sharedHostUrl,
                  discovered,
                ).baseUrl,
        );
        for (const entry of parsed.data) {
          if (RESERVED_BUILTIN_TARGET_IDS.has(entry.id) || targetMap.has(entry.id)) {
            warnings.push(
              `Skipped target "${entry.id}": target id is reserved or already configured.`,
            );
            continue;
          }
          const baseUrlResolution = resolveExtraTargetBaseUrl(
            entry,
            explicitBaseUrl,
            sharedHostUrl,
            discovered,
          );
          if (!baseUrlResolution.baseUrl) {
            anyKeyWithoutBaseUrl = true;
            if (baseUrlResolution.warning) {
              warnings.push(baseUrlResolution.warning);
            }
            continue;
          }
          const resolvedBaseUrl = baseUrlResolution.baseUrl;
          if (
            entry.keySetting &&
            slotOrigins.get(entry.keySetting) !== resolvedBaseUrl
          ) {
            warnings.push(
              `Skipped target "${entry.id}": secret setting "${entry.keySetting}" would be sent to more than one gateway origin. A secret key is only ever sent to one gateway; use a separate key for another gateway.`,
            );
            continue;
          }

          let apiKey: string | null = null;
          if (entry.keySetting) {
            apiKey = trimNonEmpty(settings[entry.keySetting]);
            if (!apiKey) {
              warnings.push(
                `Skipped target "${entry.id}": secret setting "${entry.keySetting}" is empty.`,
              );
              continue;
            }
          } else if (entry.keyFile) {
            const keyRead = readExtraTargetKeyFile(entry, discoveryOptions);
            if (keyRead.warning) {
              warnings.push(keyRead.warning);
            }
            apiKey = keyRead.apiKey;
            if (!apiKey) {
              continue;
            }
          }

          if (!apiKey) {
            continue;
          }

          targetMap.set(entry.id, {
            id: entry.id,
            adapter: entry.adapter,
            providerId: entry.providerId,
            ...(entry.gatewayProviderHint
              ? { gatewayProviderHint: entry.gatewayProviderHint }
              : {}),
            label: entry.label,
            baseUrl: resolvedBaseUrl,
            apiKey,
          });
        }
      }
    }
  }

  return {
    sourceLabel,
    targets: Array.from(targetMap.values()),
    missingBaseUrl: targetMap.size === 0 && anyKeyWithoutBaseUrl,
    warnings,
  };
}
