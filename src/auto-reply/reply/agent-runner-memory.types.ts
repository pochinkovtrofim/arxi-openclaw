import type { InternalSessionEntry as SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import type { VerboseLevel } from "../thinking.js";
import type { GetReplyOptions } from "../types.js";
import type { FollowupRun } from "./queue/types.js";

/** Optional maintenance shares the same session and cancellation authority as a flush. */
export type SessionCompactionRunParams = Omit<MemoryFlushRunParams, "resolvedVerboseLevel"> & {
  agentHarnessId?: string;
  compactionRequestBudget?: import("../../agents/sessions/compaction/preparation.types.js").CompactionRequestBudget;
  authorize?: () => boolean;
  beforeCompaction?: (entry: SessionEntry) => Promise<SessionEntry | undefined>;
  coldCacheAhead?: boolean;
  onColdCacheNotDue?: (delayMs: number) => void;
  nearContextBudget?: boolean;
  onCompactionStart?: () => void;
};

export type MemoryFlushOutcome = "skipped" | "completed" | "failed" | "exhausted";

export type MemoryFlushResult = {
  sessionEntry?: SessionEntry;
  outcome: MemoryFlushOutcome;
};

export type MemoryFlushRunParams = {
  recoveryContextTokenBudget?: number;
  compactionPending?: true;
  preflightAdmission?: UserTurnTranscriptAdmissionReceipt;
  cfg: OpenClawConfig;
  followupRun: FollowupRun;
  promptForEstimate?: string;
  opts?: Pick<GetReplyOptions, "promptCacheKey" | "runId">;
  defaultModel: string;
  resolvedVerboseLevel: VerboseLevel;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  runtimePolicySessionKey?: string;
  storePath?: string;
  replyOperation?: ReplyOperation;
  abortSignal?: AbortSignal;
  attemptSignal?: AbortSignal;
  beforeFlush?: () => Promise<void>;
};
