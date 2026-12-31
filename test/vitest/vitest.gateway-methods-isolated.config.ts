import type { ViteUserConfig } from "vitest/config";
import { gatewayMethodsIsolatedTestFiles } from "./vitest.gateway-server-paths.mjs";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";

export function createGatewayMethodsIsolatedVitestConfig(
  env: Record<string, string | undefined> = process.env,
): ViteUserConfig {
  return createScopedVitestConfig(gatewayMethodsIsolatedTestFiles, {
    dir: "src/gateway",
    env,
    intersectIncludeFile: true,
    isolate: true,
    name: "gateway-methods-isolated",
    passWithNoTests: true,
    pool: "forks",
    useNonIsolatedRunner: true,
  });
}

export default createGatewayMethodsIsolatedVitestConfig();
