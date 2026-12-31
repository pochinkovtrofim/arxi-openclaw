import type { McpConnectionAuthority } from "../agents/mcp-connection-authority.types.js";

export type McpServerConnectionResolveContext = {
  /** Trusted message sender id when the run has a current human requester. */
  requesterSenderId?: string;
  /** Channel account id that received the message. */
  agentAccountId?: string;
  messageChannel?: string;
  /** Agent selected by the admitted run. */
  agentId?: string;
  /** Canonical session key selected by core. */
  sessionKey?: string;
  /** Admitted conversation shape (for example direct or group). */
  chatType?: string;
  /** Canonical conversation or topic id selected by core. */
  conversationId?: string;
  /** Runtime lifecycle generation selected by core. */
  runtimeGeneration?: string;
  /**
   * Diagnostic trace id of the run that resolves the connection, for cross-boundary audit
   * correlation. Later runs of the same requester reuse the connection, so it never binds
   * authority.
   */
  traceId?: string;
  /** Event consumers need an owner-held authorization observation, not only credentials. */
  requireLiveAuthority?: true;
};

export type McpServerConnectionResolved = {
  url: string;
  headers?: Record<string, string>;
  /** Re-resolve live headers during long tool runs before short-lived credentials expire. */
  refreshAfterMs?: number;
  /** Core-owned callback; plugin-supplied callbacks are ignored. */
  refreshHeaders?: () => Promise<Record<string, string>>;
  /** Required when requireLiveAuthority is set. Disposal releases observation, not the account. */
  authority?: McpConnectionAuthority;
};

export type OpenClawPluginMcpServerConnectionResolver = {
  serverName: string;
  /**
   * Keep the default requester requirement unless the connection is authorized
   * by a separate host boundary using canonical agent and session identity.
   */
  requiresRequesterIdentity?: boolean;
  resolve: (
    ctx: McpServerConnectionResolveContext,
  ) => McpServerConnectionResolved | null | Promise<McpServerConnectionResolved | null>;
};

export type PluginMcpServerConnectionResolverRegistration = {
  pluginId: string;
  pluginName?: string;
  resolver: OpenClawPluginMcpServerConnectionResolver;
  source: string;
  rootDir?: string;
};
