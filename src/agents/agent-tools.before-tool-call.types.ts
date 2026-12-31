import type { WorkerToolAttempt } from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronFailureRepairToolsAllow } from "../gateway/cron-creator-authority-grant.types.js";
import type { DiagnosticToolTerminalReason } from "../infra/diagnostic-events.js";
import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import type {
  PluginApprovedToolExecution,
  PluginApprovalResolution,
  PluginHookBeforeToolCallResult,
} from "../plugins/hook-before-tool-call-result.js";
import type { PluginHookToolRequesterContext } from "../plugins/hook-tool-context.types.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { SessionControllerWatchdogAttempt } from "../sessions/session-controller.watchdog.js";
import type { SkillSnapshot, SkillTelemetrySource, SkillUsagePath } from "../skills/types.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";
import type { ToolOutcomeObserver } from "./tool-outcome-observation.js";

export type HookContext = {
  awaitSessionDiffBaseline?: () => Promise<void>;
  watchdogAttempt?: SessionControllerWatchdogAttempt;
  getRunAbortDeadlineAtMs?: () => number | undefined;
  agentId?: string;
  config?: OpenClawConfig;
  toolOwnerPluginId?: string;
  cwd?: string;
  remoteCwd?: boolean;
  workspaceDir?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
  trigger?: string;
  /** Native input origin retained for tool-owned scheduled-run authorization. */
  inputProvenance?: InputProvenance;
  /**
   * The failed automation this run repairs, set only on the scheduler's own repair turn from
   * its redeemed grant (`readFailureRepairHookContext`).
   */
  failureRepairJobId?: string;
  /**
   * That job's own tools, read from the stored job when the repair turn started: `"all"` for an
   * unrestricted job. A tool may give the repair turn a scheduled run's access only when listed.
   */
  failureRepairToolsAllow?: CronFailureRepairToolsAllow;
  /** Device-scoped operator session allowed to review approvals initiated by this run. */
  approvalReviewerDeviceId?: string;
  requestOperatorHookApproval?: (
    request: Record<string, unknown>,
    timeoutMs: number,
  ) => Promise<PluginApprovalResponse>;
  trace?: DiagnosticTraceContext;
  channelId?: string;
  requester?: PluginHookToolRequesterContext;
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  onToolOutcome?: ToolOutcomeObserver;
  reportToolAttempt?: (event: WorkerToolAttempt) => void;
  admitToolCall?: (request: {
    toolName: string;
    params: unknown;
    toolCallId?: string;
    attemptId?: string;
    signal?: AbortSignal;
  }) => Promise<HookOutcome>;
  allocateToolOutcomeOrdinal?: (toolCallId?: string) => number;
  skillsSnapshot?: SkillSnapshot;
  skillUsagePaths?: SkillUsagePath[];
  skillCommand?: {
    commandName: string;
    skillFile?: string;
    skillName: string;
    skillSource?: SkillTelemetrySource;
    toolName?: string;
  };
  sandbox?: {
    root: string;
    bridge: SandboxFsBridge;
  };
};

export type BeforeToolCallFailureDisposition = "blocked" | DiagnosticToolTerminalReason;

export type PluginApprovalResponse = {
  terminalReason?: string | null;
  id?: string;
  decision?: unknown;
  deliveryRoute?: string;
  expiresAtMs?: number;
};

type PluginApprovalRequest = NonNullable<PluginHookBeforeToolCallResult["requireApproval"]>;

export type PendingApprovedPluginToolExecution = {
  callback: NonNullable<PluginApprovalRequest["beforeApprovedExecution"]>;
  approved: PluginApprovedToolExecution;
};

export type DeferredPluginToolApproval = {
  approval: PluginApprovalRequest;
  toolName: string;
  toolCallId?: string;
  ctx?: HookContext;
  baseParams: unknown;
  overrideParams?: unknown;
};

export type BeforeToolCallPolicyDiagnosticState = {
  hasBeforeToolCallHook: boolean;
  trustedToolPolicies: Array<{
    id: string;
    pluginId: string;
    pluginName?: string;
  }>;
};

export type HookBlockedReason =
  | "plugin-before-tool-call"
  | "plugin-approval"
  | "plugin-approval-unavailable";

type HookBlockedOutcome = {
  blocked: true;
  deniedReason?: HookBlockedReason;
  reason: string;
  params?: unknown;
};

export type HookOutcome =
  | (HookBlockedOutcome & { kind: "veto"; genericDecision?: true })
  | (HookBlockedOutcome & {
      kind: "failure";
      disposition: BeforeToolCallFailureDisposition;
    })
  | {
      blocked: false;
      params: unknown;
      assertAdmissionCurrent?: () => void;
      ownerDecision?: true;
      approvalResolution?: PluginApprovalResolution;
      pendingApprovedExecution?: PendingApprovedPluginToolExecution;
      deferredApproval?: DeferredPluginToolApproval;
    };
