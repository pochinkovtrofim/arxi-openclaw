import type { AgentTerminalSnapshot } from "../agents/agent-terminal-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  PluginHookGatewayCronService,
  PluginHookGatewayCronJob,
  PluginHookGatewayCronRunStatus,
  PluginHookGatewayCronDeliveryStatus,
} from "./hook-cron.types.js";
export type { PluginHookGatewayCronService, PluginHookGatewayCronJob } from "./hook-cron.types.js";
/** Gateway lifecycle and cron hook contracts shared by plugin hosts and consumers. */

export type PluginHookGatewayContext = {
  port?: number;
  config?: OpenClawConfig;
  workspaceDir?: string;
  getCron?: () => PluginHookGatewayCronService | undefined;
  abortSignal?: AbortSignal;
};

export type PluginHookCronReconciledContext = PluginHookGatewayContext & {
  abortSignal: AbortSignal;
};

export type PluginHookGatewayStartEvent = {
  port: number;
};

export type PluginHookGatewayStopEvent = {
  reason?: string;
};

export type PluginHookCronReconciledEvent = {
  reason: "startup" | "reload";
  enabled: boolean;
};

export type PluginHookCronChangedEvent = {
  agentTerminal?: AgentTerminalSnapshot;
  action: "added" | "updated" | "removed" | "started" | "finished" | "scheduled";
  jobId: string;
  job?: PluginHookGatewayCronJob;
  sessionTarget?: string;
  agentId?: string;
  runAtMs?: number;
  durationMs?: number;
  status?: PluginHookGatewayCronRunStatus;
  completionStatus?: "succeeded" | "failed" | "unknown";
  error?: string;
  summary?: string;
  delivered?: boolean;
  deliveryStatus?: PluginHookGatewayCronDeliveryStatus;
  deliveryError?: string;
  deliverySuppressionReason?: string;
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  nextRunAtMs?: number;
  model?: string;
  provider?: string;
};
