import type { OpenClawPluginService } from "openclaw/plugin-sdk/plugin-entry";
import type { ControlUiTelemetryRelay } from "./service-control-ui-relay.js";
import type { createDiagnosticsOtelRuntime, ExporterHealthReporter } from "./service.runtime.js";

export function createDiagnosticsOtelService(
  controlUiRelay?: ControlUiTelemetryRelay,
): OpenClawPluginService {
  let runtime: ReturnType<typeof createDiagnosticsOtelRuntime> | undefined;
  return {
    id: "diagnostics-otel",
    reload: { configPrefixes: ["diagnostics.otel", "diagnostics.enabled"] },
    async start(ctx) {
      const cfg = ctx.config.diagnostics;
      const otel = cfg?.enabled !== false && cfg?.otel?.enabled ? cfg.otel : undefined;
      if (otel && !runtime) {
        const { createDiagnosticsOtelRuntime } = await import("./service.runtime.js");
        runtime = createDiagnosticsOtelRuntime(controlUiRelay);
      }
      // A disabling reload must still retire a previously started provider.
      await runtime?.start(
        ctx,
        otel,
        ctx.internalDiagnostics as unknown as ExporterHealthReporter | undefined,
      );
    },
    async stop(ctx) {
      await runtime?.stop(ctx);
    },
  };
}
