import type { BbPluginApi } from "@get-bb/plugin-sdk";

import {
  OmniRouteUsageAdapter,
  type FetchLike,
} from "./src/adapters/omniroute.js";
import { GatewayAdapterRegistry } from "./src/adapters/registry.js";
import {
  definePluginSettings,
  resolveGatewayConfig,
  type ResolvedGatewayConfig,
} from "./src/config.js";
import { providerUsageV1Contract } from "./src/contract.js";
import {
  localFilePermissionsVerifiable,
  type LocalDiscoveryOptions,
} from "./src/security/local-discovery.js";
import { UsageService } from "./src/usage-service.js";

export interface GatewayUsagePluginDeps {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  cacheTtlMs?: number;
  refreshMinIntervalMs?: number;
  discoveryOptions?: LocalDiscoveryOptions;
}

export function createGatewayUsagePlugin(deps: GatewayUsagePluginDeps = {}) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const platform = deps.discoveryOptions?.platform;
    const settings = definePluginSettings(bb, platform);
    let currentConfig: ResolvedGatewayConfig = resolveGatewayConfig(
      await settings.get(),
      deps.discoveryOptions,
    );

    const logWarnings = (warnings: readonly string[]) => {
      for (const warning of warnings) {
        bb.log.warn(warning);
      }
    };

    // Where local files are never read, the status must not suggest them.
    const localFilesUsable = localFilePermissionsVerifiable(platform);

    const reportConfigurationStatus = (config: ResolvedGatewayConfig) => {
      if (config.targets.length > 0) {
        return;
      }
      if (config.missingBaseUrl) {
        bb.status.needsConfiguration(
          `OmniRoute virtual key(s) detected, but omnirouteBaseUrl is not configured${localFilesUsable ? " or discovered" : ""}. Run \`bb plugin config ai-gateway-usage set omnirouteBaseUrl https://gateway.example.com\`.`,
        );
      } else {
        bb.status.needsConfiguration(
          `No AI gateway targets configured. Set omnirouteBaseUrl and at least one virtual key in Settings → Installed plugins → AI Gateway Usage${localFilesUsable ? ", or enable local 0600 auto-discovery" : ""}.`,
        );
      }
    };

    logWarnings(currentConfig.warnings);
    reportConfigurationStatus(currentConfig);

    const registry = new GatewayAdapterRegistry([
      new OmniRouteUsageAdapter({
        fetchImpl: deps.fetchImpl,
        timeoutMs: deps.timeoutMs,
      }),
    ]);

    const service = new UsageService({
      registry,
      getConfig: () => currentConfig,
      kv: bb.storage.kv,
      now: deps.now,
      cacheTtlMs: deps.cacheTtlMs,
      refreshMinIntervalMs: deps.refreshMinIntervalMs,
      onPersistError: (message) => bb.log.warn(message),
    });
    await service.init();

    settings.onChange((next) => {
      currentConfig = resolveGatewayConfig(next, deps.discoveryOptions);
      logWarnings(currentConfig.warnings);
      service.reconcileConfiguration();
      reportConfigurationStatus(currentConfig);
    });

    bb.rpc.register(
      providerUsageV1Contract,
      {
        "provider-usage.v1.listResources": () => service.listResources(),
        "provider-usage.v1.getResource": (input, context) =>
          service.getResource(input, context.experimental_signal),
      },
      {
        experimental_discoverable: true,
        experimental_description:
          "Read AI gateway subscription windows, quota shares, and virtual-key budgets.",
      },
    );

    bb.onDispose(() => service.dispose());
  };
}

export default createGatewayUsagePlugin();
