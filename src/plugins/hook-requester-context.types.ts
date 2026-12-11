/** Host-derived identity for the message requester that initiated a tool call. */
export type PluginHookToolRequesterContext = {
  /** Channel/plugin id, for example `discord` or `telegram`. */
  readonly channel?: string;
  /** Channel account used by the agent when multiple accounts are configured. */
  readonly accountId?: string;
  /** Channel-scoped sender id when the host received one. */
  readonly senderId?: string;
  /** Host-admitted conversation identity, without deriving it from tool arguments. */
  readonly conversationId?: string;
  readonly chatType?: string;
  /** True only when the host resolved the sender as an owner. */
  readonly senderIsOwner?: boolean;
  /** Provider-native role ids when the channel supplies them. */
  readonly roleIds?: readonly string[];
  /**
   * Paired device id of the Gateway connection that sent this turn, after the Gateway
   * verified the device signature. Never taken from request params or client info.
   */
  readonly deviceId?: string;
};
