import { AnthropicFormulaAdapter } from "./anthropicAdapter";
import { FormulaProviderError } from "./errors";
import { OpenAICompatibleFormulaAdapter } from "./openAICompatibleAdapter";
import type { ProviderTransportOptions } from "./transport";
import {
  FORMULA_PROVIDER_ADAPTER_VERSION,
  type FormulaProviderAdapter,
  type ProviderProfile,
} from "./types";

export class FormulaProviderRegistry {
  private readonly adapters = new Map<string, FormulaProviderAdapter>();

  constructor(adapters: readonly FormulaProviderAdapter[]) {
    for (const adapter of adapters) {
      if (
        adapter.apiVersion !== FORMULA_PROVIDER_ADAPTER_VERSION ||
        !adapter.adapterId.trim() ||
        this.adapters.has(adapter.adapterId)
      ) {
        throw new FormulaProviderError("invalid-profile");
      }
      this.adapters.set(adapter.adapterId, adapter);
    }
  }

  public get(adapterId: string): FormulaProviderAdapter | undefined {
    return this.adapters.get(adapterId);
  }

  public require(
    profile: Pick<ProviderProfile, "adapterId">,
  ): FormulaProviderAdapter {
    const adapter = this.get(profile.adapterId);
    if (!adapter) throw new FormulaProviderError("invalid-profile");
    return adapter;
  }

  public list(): readonly FormulaProviderAdapter[] {
    return [...this.adapters.values()];
  }
}

export function createBuiltInFormulaProviderRegistry(
  options: ProviderTransportOptions = {},
): FormulaProviderRegistry {
  return new FormulaProviderRegistry([
    new OpenAICompatibleFormulaAdapter(options),
    new AnthropicFormulaAdapter(options),
  ]);
}
