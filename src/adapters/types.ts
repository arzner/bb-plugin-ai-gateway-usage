import type { GetResourceOutput } from "../contract.js";

export type GatewayAdapterKind = "omniroute" | "litellm" | "openrouter";

export interface GatewayKeyTarget {
  /** Stable plugin-local resource ID, e.g. "omniroute:codex". */
  readonly id: string;
  readonly adapter: GatewayAdapterKind;
  /** Built-in BB provider ID (e.g. "codex", "claude-code", "acp-antigravity") or custom ID. */
  readonly providerId: string;
  /** Optional gateway-specific provider hint (e.g. "codex", "claude", "agy"). */
  readonly gatewayProviderHint?: string;
  /** Display label shown in BB's Provider usage card. */
  readonly label: string;
  /** Normalized http(s) origin/base URL without trailing /v1. */
  readonly baseUrl: string;
  /** Server-only least-privilege virtual key (never logged or serialized). */
  readonly apiKey: string;
}

export interface GatewayCollectOptions {
  readonly refresh: boolean;
  readonly signal: AbortSignal;
  readonly nowMs?: number;
  /** Optional clock callback evaluated after network I/O finishes for accurate timestamps. */
  readonly now?: () => number;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  /**
   * Every configured key (of all targets). Used only locally to make sure no
   * gateway-provided text shows one of them; never sent anywhere.
   */
  readonly knownKeys?: readonly string[];
}

export type GatewayCollectResult = GetResourceOutput;
export type GatewayUsageResult = GatewayCollectResult;

export interface GatewayUsageAdapter {
  readonly kind: GatewayAdapterKind;
  collect(
    target: GatewayKeyTarget,
    options: GatewayCollectOptions,
  ): Promise<GatewayCollectResult>;
}
