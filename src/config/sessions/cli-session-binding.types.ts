export type CliSessionReseedReceipt = {
  version: 1;
  promptHash: string;
  localSessionId: string;
  userTurnDisposition: "persisted" | "omitted";
};

export type CliSessionBinding = {
  sessionId: string;
  resumeCheckpointId?: string;
  compactionAnchor?: { checkpointId: string; entryId: string };
  forkNextResume?: true;
  forceReuse?: boolean;
  authProfileId?: string;
  authEpoch?: string;
  authEpochVersion?: number;
  extraSystemPromptHash?: string;
  messageToolPolicyHash?: string;
  /** Every tool the prompt named. Decides reuse only for a binding without `ownToolNamesHash`. */
  promptToolNamesHash?: string;
  /** The same without the tools of configured MCP servers, which come and go with their server. */
  ownToolNamesHash?: string;
  cwdHash?: string;
  mcpConfigHash?: string;
  mcpResumeHash?: string;
  reseedReceipt?: CliSessionReseedReceipt;
  transcriptCursor?: {
    localSessionId: string;
    entryId: string | null;
    runId: string;
    userEntryId?: string;
  };
};
