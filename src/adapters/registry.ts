import type { GatewayAdapterKind, GatewayUsageAdapter } from "./types.js";

export class GatewayAdapterRegistry {
  private readonly adapters = new Map<GatewayAdapterKind, GatewayUsageAdapter>();

  constructor(initialAdapters: readonly GatewayUsageAdapter[] = []) {
    for (const adapter of initialAdapters) {
      this.register(adapter);
    }
  }

  register(adapter: GatewayUsageAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  get(kind: GatewayAdapterKind): GatewayUsageAdapter | undefined {
    return this.adapters.get(kind);
  }

  has(kind: GatewayAdapterKind): boolean {
    return this.adapters.has(kind);
  }

  listKinds(): GatewayAdapterKind[] {
    return [...this.adapters.keys()];
  }
}
