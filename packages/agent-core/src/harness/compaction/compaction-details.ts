import { asOptionalRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";

export const MAX_LATEST_USER_REQUEST_CHARS = 800;
/** Longest initial brief a subagent compaction pins across compactions. */
export const MAX_PINNED_INITIAL_BRIEF_CHARS = 2_000;
export const PINNED_INITIAL_BRIEF_HEADING = "## Initial task brief (pinned)";

export interface CompactionDetails {
  readFiles: string[];
  modifiedFiles: string[];
  latestUnresolvedUserRequest?: string;
  /** Original task brief pinned across repeated subagent compactions. */
  pinnedInitialBrief?: string;
  /** The best available summary was committed without passing the safeguard audit. */
  qualityDegraded?: true;
  summaryRefused?: true;
  historyDropped?: true;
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
    ...(details.historyDropped === true ? { historyDropped: true as const } : {}),
  };
}
