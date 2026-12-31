import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginCoreCronReconciledContext } from "../plugins/hook-cron-context.js";
import type { PluginHookCronReconciledEvent } from "../plugins/hook-gateway.types.js";
import type { GatewayCronState } from "./server-cron-contract.js";

type GatewayCronReconciliationArmParams = {
  reason: PluginHookCronReconciledEvent["reason"];
  config: OpenClawConfig;
  cronState: GatewayCronState;
};

export type GatewayCronReconciliation = {
  arm: (params: GatewayCronReconciliationArmParams) => {
    complete: () => Promise<void>;
  };
  invalidate: () => void;
};

export function createGatewayCronReconciliation(params: {
  port: number;
  workspaceDir: string;
  isClosing: () => boolean;
  runHook: (
    event: PluginHookCronReconciledEvent,
    ctx: PluginCoreCronReconciledContext,
  ) => Promise<void>;
}): GatewayCronReconciliation {
  let activeAbortController: AbortController | undefined;

  const supersedeActive = () => {
    activeAbortController?.abort();
    activeAbortController = undefined;
  };

  return {
    arm: ({ reason, config, cronState }) => {
      supersedeActive();
      const abortController = new AbortController();
      activeAbortController = abortController;
      const service = cronState.cron;
      const cron = service;
      const event: PluginHookCronReconciledEvent = {
        reason,
        enabled: cronState.cronEnabled,
      };
      let completed = false;

      return {
        complete: async () => {
          if (completed) {
            return;
          }
          completed = true;
          if (params.isClosing() || abortController.signal.aborted) {
            return;
          }
          await params.runHook(event, {
            port: params.port,
            config,
            workspaceDir: params.workspaceDir,
            getCron: () => cron,
            abortSignal: abortController.signal,
          });
        },
      };
    },
    invalidate: supersedeActive,
  };
}
