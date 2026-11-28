import type { PreparedPairedComputerUse } from "./computer-use-node-capabilities.js";
import { assembleOpenClawTools, wrapOpenClawTools } from "./openclaw-tools.finalize.js";
import type { OpenClawToolsOptions } from "./openclaw-tools.types.js";
import type { AnyAgentTool } from "./tools/common.js";

// A built computer tool remembers how to be re-created with a prepared paired-node surface,
// through the same captured options and assembly steps as the full build that made it.
const computerToolRebuilders = new WeakMap<
  AnyAgentTool,
  (prepared: PreparedPairedComputerUse) => AnyAgentTool | undefined
>();

/** Re-creates a built computer tool exactly as a full build would, for a prepared surface. */
export function rebuildOpenClawComputerTool(
  built: AnyAgentTool,
  prepared: PreparedPairedComputerUse,
): AnyAgentTool | undefined {
  return computerToolRebuilders.get(built)?.(prepared);
}

/**
 * The assembly every OpenClaw tool passes after construction: client capabilities,
 * availability, action descriptor, before-tool-call hook and gateway caller identity.
 * The computer tool reuses it, with the same options, when it is re-created alone.
 */
export function createOpenClawToolAssembly(params: {
  options: OpenClawToolsOptions | undefined;
  hookAgentId: string;
  gatewayCallerAccountId: string | undefined;
  resolvedConfig: OpenClawToolsOptions["config"];
  createComputerTool: (options?: OpenClawToolsOptions) => AnyAgentTool | null;
}) {
  const { options, hookAgentId, resolvedConfig } = params;
  const assemble = (candidates: AnyAgentTool[]) =>
    assembleOpenClawTools({ tools: candidates, options, config: resolvedConfig });
  const wrap = (assembled: AnyAgentTool[]) =>
    wrapOpenClawTools({
      tools: assembled,
      options,
      config: resolvedConfig,
      hookAgentId,
      gatewayCallerAccountId: params.gatewayCallerAccountId,
    });
  /** Wraps the assembled list and lets its computer tool be re-created later. */
  const finish = (assembled: AnyAgentTool[], computerTool: AnyAgentTool | null) => {
    const wrapped = wrap(assembled);
    const builtComputer = wrapped[computerTool ? assembled.indexOf(computerTool) : -1];
    if (builtComputer) {
      computerToolRebuilders.set(builtComputer, (prepared) => {
        const rebuilt = params.createComputerTool({ ...options, pairedNodeComputerUse: prepared });
        // Availability finalization sees computer alone here, which is exact only because
        // computer has no availability binding (pinned by tool-resolution.computer-rebuild.test.ts).
        return rebuilt ? wrap(assemble([rebuilt]))[0] : undefined;
      });
    }
    return wrapped;
  };
  return { assemble, finish };
}
