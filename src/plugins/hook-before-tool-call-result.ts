import type { ApprovalScope } from "../infra/approval-scope.js";

export const PluginApprovalResolutions = {
  ALLOW_ONCE: "allow-once",
  ALLOW_ALWAYS: "allow-always",
  DENY: "deny",
  TIMEOUT: "timeout",
  CANCELLED: "cancelled",
} as const;

export type PluginApprovalResolution =
  (typeof PluginApprovalResolutions)[keyof typeof PluginApprovalResolutions];

export type PluginApprovedToolExecution = Readonly<{
  approvalId: string;
  decision: "allow-once" | "allow-always";
  toolName: string;
  toolCallId?: string;
  params: unknown;
}>;

export type PluginHookBeforeToolCallResult = {
  params?: Record<string, unknown>;
  block?: boolean;
  blockReason?: string;
  requireApproval?: {
    title: string;
    description: string;
    scope?: ApprovalScope;
    severity?: "info" | "warning" | "critical";
    timeoutMs?: number;
    /** Override timeout text and return the timeout as a blocked tool result. */
    timeoutReason?: string;
    /** End the wait as its timeout would when the Owner writes into the waiting run. */
    endOnOwnerInput?: boolean;
    allowedDecisions?: Array<"allow-once" | "allow-always" | "deny">;
    /** Opaque plugin-owned JSON retained with the approval, never common presentation. */
    pluginData?: Record<string, unknown>;
    pluginId?: string;
    onResolution?: (decision: PluginApprovalResolution) => Promise<void> | void;
    beforeApprovedExecution?: (approval: PluginApprovedToolExecution) => Promise<void> | void;
  };
};
