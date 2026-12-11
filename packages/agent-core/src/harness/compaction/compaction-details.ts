/** The details a generated compaction boundary persists. */
import { asOptionalRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";

/** Longest run-owned request a boundary carries; longer persisted values are dropped on read. */
export const MAX_LATEST_USER_REQUEST_CHARS = 800;
/** Longest initial brief a subagent compaction pins across compactions. */
export const MAX_PINNED_INITIAL_BRIEF_CHARS = 2_000;
export const PINNED_INITIAL_BRIEF_HEADING = "## Initial task brief (pinned)";

/** File-operation details stored on generated compaction entries. */
export interface CompactionDetails {
  /** Files read in the compacted history. */
  readFiles: string[];
  /** Files modified in the compacted history. */
  modifiedFiles: string[];
  /** Run-owned request that remains active across another compaction generation. */
  latestUnresolvedUserRequest?: string;
  /** Original task brief pinned across repeated subagent compactions. */
  pinnedInitialBrief?: string;
  /** The best available summary was committed without passing the safeguard audit. */
  qualityDegraded?: true;
  /** Recent history was retained without a new summary after a provider refusal. */
  summaryRefused?: true;
}

export function parseCompactionDetails(value: unknown): CompactionDetails | undefined {
  const details = asOptionalRecord(value);
  if (!details || !isStringArray(details.readFiles) || !isStringArray(details.modifiedFiles)) {
    return undefined;
  }
  const request = details.latestUnresolvedUserRequest;
  const latestUnresolvedUserRequest =
    typeof request === "string" && request.length <= MAX_LATEST_USER_REQUEST_CHARS
      ? request
      : undefined;
  const rawPinnedBrief = details.pinnedInitialBrief;
  const pinnedInitialBrief =
    typeof rawPinnedBrief === "string" &&
    rawPinnedBrief.length > 0 &&
    rawPinnedBrief.length <= MAX_PINNED_INITIAL_BRIEF_CHARS
      ? rawPinnedBrief
      : undefined;
  return {
    readFiles: details.readFiles,
    modifiedFiles: details.modifiedFiles,
    ...(latestUnresolvedUserRequest ? { latestUnresolvedUserRequest } : {}),
    ...(pinnedInitialBrief ? { pinnedInitialBrief } : {}),
    ...(details.qualityDegraded === true ? { qualityDegraded: true as const } : {}),
    ...(details.summaryRefused === true ? { summaryRefused: true as const } : {}),
  };
}
