import { stableStringify } from "@openclaw/normalization-core";

export function createMcpStructuredContentMirrorMatcher(
  structuredContent: Record<string, unknown>,
): (text: string) => boolean {
  const [onlyKey, ...otherKeys] = Object.keys(structuredContent);
  const wrapped =
    onlyKey !== undefined && otherKeys.length === 0 ? structuredContent[onlyKey] : undefined;
  let canonical: string | undefined;
  let canonicalWrapped: string | undefined;
  return (text) => {
    if (typeof wrapped === "string" && text === wrapped) {
      return true;
    }
    try {
      const parsed = stableStringify(
        JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
          // Parsing can round a precise numeric ID or decimal. Only
          // discard text whose number spelling survives unchanged.
          if (typeof value === "number" && context?.source !== JSON.stringify(value)) {
            throw new Error("MCP text contains a non-canonical JSON number");
          }
          return value;
        }),
      );
      return (
        parsed === (canonical ??= stableStringify(structuredContent)) ||
        (wrapped !== undefined && parsed === (canonicalWrapped ??= stableStringify(wrapped)))
      );
    } catch {
      // Not JSON, a non-canonical number, or too deeply nested to compare: keep the block.
      return false;
    }
  };
}
