import { sha256Hex } from "../../infra/crypto-digest.js";
import type { PreparedCliRunContext } from "./types.js";

type CliLiveSessionFingerprintParams = {
  context: PreparedCliRunContext;
  argv: readonly string[];
  argv0?: string;
  env: Readonly<Record<string, string>>;
};

/** Fingerprints every process-stable input without retaining secrets or volatile artifact paths. */
export function buildCliLiveSessionFingerprint(params: CliLiveSessionFingerprintParams): string {
  return sha256Hex(JSON.stringify(buildCliLiveSessionFingerprintInputs(params)));
}

/** Trace labels of the fingerprint inputs, in the order a changed one is named. */
const FINGERPRINT_PART_LABELS = {
  argv: "argv",
  argv0: "argv0",
  workspaceDirHash: "workspace",
  cwdHash: "cwd",
  provider: "provider",
  model: "model",
  agentAccountId: "account",
  authProfileIdHash: "auth-profile",
  authEpochHash: "auth-epoch",
  extraSystemPromptHash: "extra-system-prompt",
  promptToolNamesHash: "tool-names",
  mcpResumeHash: "mcp",
  credentialFingerprint: "credential",
  nativeLoginOwnerHash: "native-login",
  // Checked after tools, extra prompt, and MCP so their changes report their
  // specific cause instead of being masked by the composed systemPrompt digest,
  // while staying ahead of skills so skills+systemPrompt reports system-prompt.
  systemPromptHash: "system-prompt",
  skillsFingerprint: "skills",
  env: "env",
} as const satisfies Record<keyof ReturnType<typeof buildCliLiveSessionFingerprintInputs>, string>;

/** A fingerprint input's trace label, or "unknown" when the previous inputs are missing. */
export type CliLiveSessionFingerprintPartLabel =
  | (typeof FINGERPRINT_PART_LABELS)[keyof typeof FINGERPRINT_PART_LABELS]
  | "unknown";

export type CliLiveSessionFingerprintParts = Readonly<Record<string, string>>;

/** One digest per fingerprint input, so a restart can name the input that changed. */
export function buildCliLiveSessionFingerprintParts(
  params: CliLiveSessionFingerprintParams,
): CliLiveSessionFingerprintParts {
  const inputs = buildCliLiveSessionFingerprintInputs(params);
  return Object.fromEntries(
    Object.entries(inputs).map(([key, value]) => [key, sha256Hex(JSON.stringify(value ?? null))]),
  );
}

/** The trace label of the first fingerprint input that differs, or "unknown". */
export function changedCliLiveSessionFingerprintPart(
  previous: CliLiveSessionFingerprintParts | undefined,
  next: CliLiveSessionFingerprintParts,
): CliLiveSessionFingerprintPartLabel {
  if (previous) {
    for (const [key, label] of Object.entries(FINGERPRINT_PART_LABELS)) {
      if (previous[key] !== next[key]) {
        return label;
      }
    }
  }
  return "unknown";
}

// Whose account, credential and model a process runs with, and where. A warm process
// differing in any of these serves no other turn, however silent.
const AUTHORITY_PART_KEYS = [
  "argv0",
  "workspaceDirHash",
  "cwdHash",
  "provider",
  "model",
  "agentAccountId",
  "authProfileIdHash",
  "authEpochHash",
  "credentialFingerprint",
  "nativeLoginOwnerHash",
] as const satisfies readonly (keyof typeof FINGERPRINT_PART_LABELS)[];

/**
 * The trace label of the first account, credential, model or workspace input two
 * processes differ in; undefined when they run with the same authority.
 */
export function changedCliLiveSessionAuthorityPart(
  previous: CliLiveSessionFingerprintParts,
  next: CliLiveSessionFingerprintParts,
): CliLiveSessionFingerprintPartLabel | undefined {
  const key = AUTHORITY_PART_KEYS.find((part) => previous[part] !== next[part]);
  return key ? FINGERPRINT_PART_LABELS[key] : undefined;
}

/** Whether the skills input is the only one that differs. */
export function onlyCliLiveSessionSkillsChanged(
  previous: CliLiveSessionFingerprintParts,
  next: CliLiveSessionFingerprintParts,
): boolean {
  return (
    previous.skillsFingerprint !== next.skillsFingerprint &&
    Object.keys(FINGERPRINT_PART_LABELS).every(
      (key) => key === "skillsFingerprint" || previous[key] === next[key],
    )
  );
}

function buildCliLiveSessionFingerprintInputs(params: CliLiveSessionFingerprintParams) {
  const context = params.context;
  const managedGrant = context.preparedBackend.mcpClientGrantCapture;
  const normalizeGrantToken = params.env.OPENCLAW_MCP_TOKEN === managedGrant?.transportToken;
  const normalizeMcpConfigPath = Boolean(context.preparedBackend.mcpConfigHash);
  const skillSnapshot = context.params.skillsSnapshot;
  const skillsFingerprint = skillSnapshot
    ? sha256Hex(
        JSON.stringify({
          promptHash: sha256Hex(skillSnapshot.prompt),
          skillFilter: skillSnapshot.skillFilter,
          skills: skillSnapshot.skills,
          librarySelections: skillSnapshot.librarySelections,
          resolvedSkills: (skillSnapshot.resolvedSkills ?? []).map((skill) => ({
            name: skill.name,
            description: skill.description,
            contentHash: skill.contentHash,
            filePath: skill.filePath,
            sourceInfo: skill.sourceInfo,
          })),
          // Shipped Plugin SDK callers may omit prepared content identities; retain their version
          // contract. Loaded snapshots use content identity, not watcher invalidation epochs.
          version: skillSnapshot.resolvedSkills?.every((skill) => Boolean(skill.contentHash))
            ? undefined
            : skillSnapshot.version,
        }),
      )
    : undefined;
  const omittedValueFlags = new Set(
    [
      context.preparedBackend.backend.systemPromptArg,
      context.preparedBackend.backend.systemPromptFileArg,
      "--session-id",
      "--resume",
      "-r",
    ].filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
  );
  const unstableValueFlags = new Set(
    [
      normalizeMcpConfigPath ? "--mcp-config" : undefined,
      skillsFingerprint ? "--plugin-dir" : undefined,
      skillsFingerprint ? "--plugin-dir-no-mcp" : undefined,
    ].filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
  );
  const argv: string[] = [];
  for (let index = 0; index < params.argv.length; index += 1) {
    const value = params.argv[index] ?? "";
    if (omittedValueFlags.has(value)) {
      index += 1;
      continue;
    }
    if ([...omittedValueFlags].some((flag) => value.startsWith(`${flag}=`))) {
      continue;
    }
    if (unstableValueFlags.has(value)) {
      argv.push("<unstable>");
      index += 1;
      continue;
    }
    if ([...unstableValueFlags].some((flag) => value.startsWith(`${flag}=`))) {
      argv.push("<unstable>");
      continue;
    }
    argv.push(value);
  }

  return {
    argv,
    argv0: params.argv0,
    workspaceDirHash: sha256Hex(context.workspaceDir),
    cwdHash: context.cwdHash ?? sha256Hex(context.cwd ?? context.workspaceDir),
    provider: context.params.provider,
    model: context.normalizedModel,
    // A warm process fixes its prompt at initialization; changed bytes require restart.
    systemPromptHash: sha256Hex(context.systemPrompt),
    agentAccountId: context.params.agentAccountId,
    authProfileIdHash: context.effectiveAuthProfileId
      ? sha256Hex(context.effectiveAuthProfileId)
      : undefined,
    authEpochHash: context.authEpoch ? sha256Hex(context.authEpoch) : undefined,
    extraSystemPromptHash: context.extraSystemPromptHash,
    promptToolNamesHash: context.promptToolNamesHash,
    mcpResumeHash: context.preparedBackend.mcpResumeHash ?? context.preparedBackend.mcpConfigHash,
    credentialFingerprint: context.preparedBackend.secretInput?.fingerprint,
    // A warm child keeps the login it started with. Reuse it only while the native owner
    // this run was prepared under is the one it was started under.
    nativeLoginOwnerHash:
      context.cliHistoryAdmission?.bindsNativeLogin &&
      context.cliHistoryAdmission.accountFingerprint
        ? sha256Hex(context.cliHistoryAdmission.accountFingerprint)
        : undefined,
    skillsFingerprint,
    env: Object.keys(params.env)
      .toSorted()
      .filter((key) => key !== "OPENCLAW_MCP_CLI_CAPTURE_KEY")
      .map((key) => [
        key,
        key === "OPENCLAW_MCP_TOKEN" && normalizeGrantToken
          ? "<managed-mcp-grant>"
          : params.env[key]
            ? sha256Hex(params.env[key])
            : "",
      ]),
  };
}
