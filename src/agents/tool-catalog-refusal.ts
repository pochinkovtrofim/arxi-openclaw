/** Why a catalog call was refused before its tool ran, for diagnostics only. */
export type ToolCatalogRefusal = {
  reason: "unknown_tool" | "ambiguous_tool" | "direct_call_only" | "input_contract";
  /** Name from the catalog; never the name the model wrote. */
  tool?: string;
};
const refusals = new WeakMap<Error, ToolCatalogRefusal>();

export function markToolCatalogRefusal<T extends Error>(error: T, refusal: ToolCatalogRefusal): T {
  refusals.set(error, refusal);
  return error;
}

export function getToolCatalogRefusal(error: unknown): ToolCatalogRefusal | undefined {
  return error instanceof Error ? refusals.get(error) : undefined;
}
