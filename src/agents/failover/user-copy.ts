import { stableStringify } from "@openclaw/normalization-core";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatCommandErrorForUser } from "../../process/command-error.js";
import {
  CONTEXT_OVERFLOW_ERROR_MESSAGE,
  extractErrorHttpStatus,
  extractLeadingHttpStatus,
  formatRawAssistantErrorForUi,
  formatTransportErrorCopy,
  isCloudflareOrHtmlErrorPage,
  isGenericProviderInternalError,
  MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE,
  parseApiErrorInfo,
  parseApiErrorPayload,
} from "../../shared/assistant-error-format.js";
import { renderUserMessage, resolveUserMessage } from "../../shared/user-message.js";
import { formatExecDeniedUserMessage } from "../exec-approval-result.js";
import {
  API_KEY_EXPIRED_ERROR_CODE,
  renderAssistantRequestFailureCopy,
  ERROR_DETAILS_HINT,
  ERROR_PREFIX_RE,
  renderFormatErrorCopy,
} from "./assistant-request-failure-copy.js";
import { formatBillingErrorMessage, renderBillingErrorDetail } from "./billing-error-detail.js";
import { classifyFailoverReasonCore } from "./classify-core.js";
import {
  AUTH_PROFILE_COOLDOWN_ERROR_CODE,
  CLI_LIVE_SESSION_REFUSAL_TEXT,
  MODEL_CHAT_REJECTED_CODE,
  MODEL_CHAT_REJECTED_TEXT,
  MODEL_CHAT_UNSUPPORTED_TEXT,
  type FallbackAttemptRecord,
} from "./error.js";
import {
  isPeriodicUsageLimitErrorMessage,
  isProviderCompletedErrorFinishReasonMessage,
  splitFailoverAggregateLegs,
} from "./message-patterns.js";
import {
  classifyProviderRequestFacets,
  type ProviderRequestFacet,
} from "./request-error-facets.js";
import type { FailoverClassification, FailoverReason } from "./signal.js";
import {
  renderAuthProfileFailoverCopy,
  renderCliTimeoutReplyCopy,
  renderCodexAppServerFailureCopy,
  renderCodexCredentialPlaceholderCopy,
} from "./user-copy-runtime-failures.js";
export {
  renderAuthProfileFailoverCopy,
  renderCliTimeoutReplyCopy,
  renderCodexAppServerFailureCopy,
};
export { formatBillingErrorMessage } from "./billing-error-detail.js";

type FailoverUserCopyContext = {
  raw?: string;
  provider?: string;
  model?: string;
  authMode?: string;
};

type FailoverBaseCopyRenderer = (context: FailoverUserCopyContext) => string;

const renderRateLimitErrorUserMessage = () =>
  renderUserMessage(
    { code: "rate_limit" },
    "⚠️ The AI service needs a short break. Please try again in a few minutes.",
  );
export const AUTH_INVALID_TOKEN_USER_TEXT =
  "Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.";
export function renderInvalidTokenText(): string {
  return renderUserMessage({ code: "auth_invalid_token" }, AUTH_INVALID_TOKEN_USER_TEXT);
}
export const TLS_CERTIFICATE_ERROR_USER_TEXT =
  "Couldn't connect securely to the AI service. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.";
export const OAUTH_REFRESH_CONTENTION_USER_TEXT =
  "Another sign-in is still in progress. Wait a moment, then try again.";
const renderSelectedAuthProfileUnavailableUserText = () =>
  renderUserMessage(
    { code: "selected_auth_unavailable" },
    "This saved login isn't available. Choose another login under Models in the OpenClaw app or run `openclaw configure`.",
  );
export const renderFailoverCodeUserCopy = (
  code: unknown,
  reason?: FailoverReason,
): string | undefined =>
  code === "model_chat_unsupported"
    ? MODEL_CHAT_UNSUPPORTED_TEXT
    : code === MODEL_CHAT_REJECTED_CODE
      ? MODEL_CHAT_REJECTED_TEXT
      : code === "selected_auth_profile_unavailable"
        ? renderSelectedAuthProfileUnavailableUserText()
        : code === AUTH_PROFILE_COOLDOWN_ERROR_CODE
          ? (reason && renderAssistantRequestFailureCopy({ reason })) ||
            renderRateLimitErrorUserMessage()
          : code === "refresh_contention"
            ? OAUTH_REFRESH_CONTENTION_USER_TEXT
            : CLI_LIVE_SESSION_REFUSAL_TEXT.get(code);
const renderModelCapacityErrorUserMessage = () =>
  renderUserMessage(
    { code: "model_capacity" },
    "⚠️ Selected model is at capacity. Try a different model, or wait and retry.",
  );
const renderOverloadedErrorUserMessage = () =>
  renderUserMessage(
    { code: "overloaded" },
    "The AI service is temporarily overloaded. Please try again in a moment.",
  );
const renderRateLimitRetryMessage = () =>
  renderUserMessage(
    { code: "rate_limit_retry" },
    "⚠️ The AI service needs a short break. Please try again in a few minutes.",
  );
const MODEL_CAPACITY_ERROR_RE = /\b(?:selected\s+)?model\s+(?:is\s+)?at capacity\b/i;
const RATE_LIMIT_SPECIFIC_HINT_RE =
  /\bmin(ute)?s?\b|\bhours?\b|\bseconds?\b|\btry again (?:in|at)\b|\bresets?\b|\bplan\b|\bquota\b|重置|分钟|小时|秒后|额度|配额/i;
const CONTEXT_OVERFLOW_ERROR_HEAD_RE =
  /^(?:context overflow:|request_too_large\b|request size exceeds\b|request exceeds the maximum size\b|context (?:length|window) exceeded\b|maximum context length\b|prompt is too long\b|exceeds model context window\b)/i;
const PROVIDER_PROMPT_SIZE_LIMIT_RE =
  /\b(?:this\s+)?prompt\s+(?:is\s+)?(?:too long|longer than)\b.{0,120}\b(?:free tier|single request|per[- ]request)\b/i;
const PROVIDER_PROMPT_SIZE_LIMIT_USER_MESSAGE =
  "⚠️ The provider rejected this request because the prompt exceeds its per-request limit. Shorten the prompt and try again, or choose a model with a larger limit.";
const PROVIDER_PROMPT_SIZE_ERROR_PARSE_MAX_LENGTH = 16_384;
const NON_ERROR_PROVIDER_PAYLOAD_MAX_LENGTH = 16_384;
const NON_ERROR_PROVIDER_PAYLOAD_PREFIX_RE = /^codex\s*error(?:\s+\d{3})?[:\s-]+/i;

function extractProviderRateLimitMessage(raw: string): string | undefined {
  const withoutPrefix = raw.replace(ERROR_PREFIX_RE, "").trim();
  const info = parseApiErrorInfo(raw) ?? parseApiErrorInfo(withoutPrefix);
  const candidate =
    info?.message ?? (extractLeadingHttpStatus(withoutPrefix)?.rest || withoutPrefix);
  if (!candidate || !RATE_LIMIT_SPECIFIC_HINT_RE.test(candidate)) {
    return undefined;
  }
  if (isCloudflareOrHtmlErrorPage(withoutPrefix)) {
    return undefined;
  }
  const trimmed = candidate.trim().replace(/\s+\((?:rate_limit|overloaded|unknown)\)$/iu, "");
  if (
    trimmed.length > 300 ||
    trimmed.startsWith("{") ||
    /^(?:<!doctype\s+html\b|<html\b)/i.test(trimmed)
  ) {
    return undefined;
  }
  return `⚠️ ${trimmed}`;
}

const FAILOVER_REASON_BASE_COPY = {
  auth: () => renderInvalidTokenText(),
  auth_permanent: () => renderInvalidTokenText(),
  format: (context) => renderFormatErrorCopy(context.raw ?? ""),
  rate_limit: (context) =>
    renderRateLimitOrOverloadedCopy({ reason: "rate_limit", raw: context.raw }),
  overloaded: (context) =>
    renderRateLimitOrOverloadedCopy({ reason: "overloaded", raw: context.raw }),
  billing: (context) =>
    formatBillingErrorMessage(context.provider, context.model, context.authMode),
  server_error: () =>
    renderUserMessage(
      { code: "server_error" },
      "LLM request failed: provider returned an internal error.",
    ),
  route_unavailable: () =>
    renderUserMessage(
      { code: "provider_internal" },
      "The provider cannot serve this model right now. Choose another model.",
    ),
  timeout: () => renderUserMessage({ code: "timeout" }, "LLM request timed out."),
  tls_certificate: () =>
    renderUserMessage(
      { code: "tls_certificate" },
      "LLM request failed: TLS certificate validation rejected the provider endpoint. Check the endpoint hostname, proxy, and local certificate trust.",
    ),
  context_overflow: () =>
    renderUserMessage({ code: "context_overflow" }, CONTEXT_OVERFLOW_ERROR_MESSAGE),
  model_not_found: () =>
    renderUserMessage(
      { code: "model_not_found" },
      "The selected model was not found by the provider. Check the model id or choose a different model.",
    ),
  session_expired: () =>
    renderUserMessage(
      { code: "session_expired" },
      "The provider session expired. Start a new session and try again.",
    ),
  empty_response: () =>
    renderUserMessage(
      { code: "empty_response" },
      "The model returned an empty response. Please try again.",
    ),
  no_error_details: () =>
    renderUserMessage({ code: "unknown_error" }, "LLM request failed with an unknown error."),
  unclassified: () => renderUserMessage({ code: "request_failed" }, "LLM request failed."),
  unknown: () =>
    renderUserMessage({ code: "unknown_error" }, "LLM request failed with an unknown error."),
} satisfies Record<FailoverReason, FailoverBaseCopyRenderer>;
function renderProviderPromptSizeLimitCopy(raw: string): string | undefined {
  if (raw.length > PROVIDER_PROMPT_SIZE_ERROR_PARSE_MAX_LENGTH) {
    return undefined;
  }
  const status = extractErrorHttpStatus(raw);
  if (status?.code !== 400) {
    return undefined;
  }
  const info = parseApiErrorInfo(raw) ?? parseApiErrorInfo(status.rest);
  const providerMessage = info?.message ?? status.rest;
  return providerMessage.length <= 300 && PROVIDER_PROMPT_SIZE_LIMIT_RE.test(providerMessage)
    ? renderUserMessage({ code: "prompt_size_limit" }, PROVIDER_PROMPT_SIZE_LIMIT_USER_MESSAGE)
    : undefined;
}

/** Render only controller-recorded exhaustion, never infer it from provider text. */
export function renderRateLimitRetryExhaustion(
  retries: number | undefined,
  finalModel = false,
): string | undefined {
  if (retries === undefined) {
    return undefined;
  }
  const scope = finalModel ? " on the final model" : "";
  return retries === 0
    ? `Automatic rate-limit recovery is disabled${scope} for this session (retry.provider.maxRetries: 0).`
    : `Rate-limit recovery stopped${scope} after ${retries} automatic ${retries === 1 ? "retry" : "retries"} without a completed model response. Check completed work before trying again.`;
}

/** A watchdog stop mid-backoff interrupted recovery; zero retries never means it was disabled. */
export function renderRateLimitRecoveryStopped(retries: number): string {
  return (
    (retries > 0 && renderRateLimitRetryExhaustion(retries)) ||
    "Rate-limit recovery stopped without a completed model response. Check completed work before trying again."
  );
}

type RateLimitResetContext = {
  rateLimitResetAt?: number;
  rateLimitAccounts?: FallbackAttemptRecord["rateLimitAccounts"];
  provider?: string;
  model?: string;
  locale?: string;
  timeZone?: string;
  nowMs?: number;
  /** Overload wording; the provider-stated wait renders the same way. */
  overloaded?: boolean;
};

/** Provider deadlines outrank generic retry advice; diagnostic bodies never become this copy. */
export function renderRateLimitResetCopy(params: RateLimitResetContext): string | undefined {
  const { nowMs = Date.now(), rateLimitAccounts: accounts } = params;
  const resetAt = params.rateLimitResetAt ?? 0;
  if (resetAt - nowMs <= 60_000 || !Number.isFinite(resetAt - nowMs)) {
    return undefined;
  }
  const format = (at: number) => {
    const remainingMs = at - nowMs;
    const unit = remainingMs >= 86_400_000 ? "day" : remainingMs >= 3_600_000 ? "hour" : "minute";
    const divisor = unit === "day" ? 86_400_000 : unit === "hour" ? 3_600_000 : 60_000;
    const options: Intl.DateTimeFormatOptions = {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
      timeZone: params.timeZone,
    };
    try {
      return `${new Intl.RelativeTimeFormat(params.locale).format(Math.ceil(remainingMs / divisor), unit)} (${new Intl.DateTimeFormat(params.locale, options).format(at)})`;
    } catch {
      // Invalid saved display preferences must not hide the provider's reset.
      return `${new Intl.RelativeTimeFormat("en").format(Math.ceil(remainingMs / divisor), unit)} (${new Date(at).toISOString()})`;
    }
  };
  const route = [params.provider, params.model].filter(Boolean).join("/") || "This model";
  // The enforced reset stays the latest; account facts only add which account resets first.
  if (accounts && accounts.earliest.at > nowMs) {
    return `⚠️ Retry with account ${accounts.earliest.account} ${format(accounts.earliest.at)}. Account ${accounts.latest.account} resets ${format(accounts.latest.at)}. To try sooner, choose another model or set up fallbacks in Settings.`;
  }
  return `⚠️ ${route} is ${params.overloaded ? "overloaded" : "rate-limited"}. The provider says to retry ${format(resetAt)}. Choose another model in the model picker, or configure Model fallbacks in Settings (\`agents.defaults.model.fallbacks\`).`;
}

/** Render rate-limit versus overload copy from the canonical classified reason. */
export function renderRateLimitOrOverloadedCopy(
  params: RateLimitResetContext & {
    reason: Extract<FailoverReason, "rate_limit" | "overloaded">;
    raw?: string;
    rateLimitRetriesExhausted?: number;
  },
): string {
  // A provider-stated wait outranks generic "in a moment" advice for both reasons.
  const deadlineCopy =
    renderRateLimitResetCopy({ ...params, overloaded: params.reason === "overloaded" }) ??
    (params.reason === "rate_limit"
      ? renderRateLimitRetryExhaustion(params.rateLimitRetriesExhausted)
      : undefined);
  if (deadlineCopy) {
    return deadlineCopy;
  }
  const raw = params.raw ?? "";
  if (MODEL_CAPACITY_ERROR_RE.test(raw)) {
    return renderModelCapacityErrorUserMessage();
  }
  if (params.reason === "overloaded") {
    return renderOverloadedErrorUserMessage();
  }
  // Product copy replaces provider-supplied rate-limit wording as well as the default.
  const copy = resolveUserMessage({ code: "rate_limit" });
  if (copy !== undefined) {
    return copy;
  }
  const promptSizeCopy = renderProviderPromptSizeLimitCopy(raw);
  if (promptSizeCopy) {
    return promptSizeCopy;
  }
  for (const leg of splitFailoverAggregateLegs(raw)) {
    const fromLeg = extractProviderRateLimitMessage(leg);
    if (fromLeg) {
      return fromLeg;
    }
  }
  return extractProviderRateLimitMessage(raw) ?? renderRateLimitErrorUserMessage();
}

export function formatDiskSpaceErrorCopy(raw: string): string | undefined {
  const lower = normalizeLowercaseStringOrEmpty(raw);
  return /\benospc\b/i.test(raw) ||
    lower.includes("no space left on device") ||
    lower.includes("disk full")
    ? renderUserMessage(
        { code: "disk_full" },
        "OpenClaw could not write local session data because the disk is full. Free some disk space and try again.",
      )
    : undefined;
}

export function isInvalidStreamingEventOrderError(raw: string): boolean {
  const lower = normalizeLowercaseStringOrEmpty(raw);
  return (
    lower.includes("unexpected event order") &&
    lower.includes("message_start") &&
    lower.includes("message_stop")
  );
}

export function isStreamingJsonParseError(raw: string): boolean {
  return raw.trim() === MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE;
}

export function getApiErrorPayloadFingerprint(raw?: string): string | null {
  if (!raw) {
    return null;
  }
  const payload = parseApiErrorPayload(raw);
  return payload ? stableStringify(payload) : null;
}

export function isRawApiErrorPayload(raw?: string): boolean {
  return getApiErrorPayloadFingerprint(raw) !== null;
}

/** Recognize provider HTTP/HTML failures from canonical classification facts. */
export function isLikelyHttpErrorText(raw: string): boolean {
  if (isCloudflareOrHtmlErrorPage(raw)) {
    return true;
  }
  const status = extractLeadingHttpStatus(raw);
  return Boolean(
    status &&
    status.code >= 400 &&
    (classifyFailoverReasonCore(raw) !== null ||
      classifyProviderRequestFacets({ status: status.code, message: raw }) !== null),
  );
}

function shouldRewriteRawPayloadWithoutErrorContext(raw: string): boolean {
  if (
    raw.length > NON_ERROR_PROVIDER_PAYLOAD_MAX_LENGTH ||
    !NON_ERROR_PROVIDER_PAYLOAD_PREFIX_RE.test(raw)
  ) {
    return false;
  }
  const info = parseApiErrorInfo(raw);
  const normalizedType = normalizeLowercaseStringOrEmpty(info?.type);
  if (normalizedType.endsWith("_error")) {
    return true;
  }
  const code = Number(info?.httpCode);
  return Number.isFinite(code) && code >= 400;
}

/** Sanitize presentation text, then render error copy from classified facts when requested. */
export function renderSanitizedUserFacingText(
  sanitized: string,
  opts?: { errorContext?: boolean },
): string {
  if (!sanitized) {
    return sanitized;
  }
  const trimmed = sanitized.trim();
  if (!opts?.errorContext) {
    return shouldRewriteRawPayloadWithoutErrorContext(trimmed)
      ? formatRawAssistantErrorForUi(trimmed)
      : sanitized;
  }
  if (renderBillingErrorDetail(trimmed) === trimmed) {
    return trimmed;
  }
  for (const format of [
    renderCodexCredentialPlaceholderCopy,
    formatCommandErrorForUser,
    formatExecDeniedUserMessage,
    formatDiskSpaceErrorCopy,
  ]) {
    const copy = format(trimmed);
    if (copy) {
      return copy;
    }
  }
  if (/incorrect role information|roles must alternate/i.test(trimmed)) {
    return renderUserMessage(
      { code: "message_order" },
      "Message ordering conflict - please try again. If this persists, use /new to start a fresh session.",
    );
  }
  const reason = classifyFailoverReasonCore(trimmed);
  const status = extractLeadingHttpStatus(trimmed);
  const rawPayload = isRawApiErrorPayload(trimmed);
  if (
    reason === "context_overflow" &&
    (rawPayload ||
      (status && status.code >= 400) ||
      ERROR_PREFIX_RE.test(trimmed) ||
      CONTEXT_OVERFLOW_ERROR_HEAD_RE.test(trimmed))
  ) {
    return FAILOVER_REASON_BASE_COPY.context_overflow();
  }
  if (reason === "billing" || reason === "rate_limit" || reason === "overloaded") {
    return reason === "billing"
      ? formatBillingErrorMessage(undefined, undefined, undefined, trimmed)
      : renderRateLimitOrOverloadedCopy({ reason, raw: trimmed });
  }
  // Labeled HTTP statuses require the full grammar; keep provider retry detail above.
  const providerRequestCode = resolveProviderRequestFailureCode({
    classification: reason ? { kind: "reason", reason } : null,
    facet: null,
    status: extractErrorHttpStatus(trimmed)?.code,
  });
  if (providerRequestCode) {
    return PROVIDER_REQUEST_COPY[providerRequestCode]();
  }
  if (isGenericProviderInternalError(trimmed)) {
    return formatRawAssistantErrorForUi(trimmed);
  }
  if (isInvalidStreamingEventOrderError(trimmed)) {
    return renderUserMessage(
      { code: "streaming_invalid" },
      "LLM request failed: provider returned an invalid streaming response. Please try again.",
    );
  }
  if (rawPayload || (status && status.code >= 400 && reason)) {
    return formatRawAssistantErrorForUi(trimmed);
  }
  if (isStreamingJsonParseError(trimmed)) {
    return renderUserMessage(
      { code: "streaming_fragment" },
      "LLM streaming response contained a malformed fragment. Please try again.",
    );
  }
  if (ERROR_PREFIX_RE.test(trimmed)) {
    const transport = formatTransportErrorCopy(trimmed);
    if (transport) {
      return transport;
    }
    if (isProviderCompletedErrorFinishReasonMessage(trimmed)) {
      return formatRawAssistantErrorForUi(trimmed);
    }
    if (reason === "timeout") {
      return FAILOVER_REASON_BASE_COPY.timeout();
    }
    return formatRawAssistantErrorForUi(trimmed);
  }
  return sanitized;
}

const GENERIC_EXTERNAL_RUN_FAILURE_DEFAULT_TEXT =
  "⚠️ OpenClaw couldn't finish this request. Check the conversation before trying again. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.";
export function renderExternalRunFailureText(): string {
  return renderUserMessage(
    { code: "external_run_failure" },
    GENERIC_EXTERNAL_RUN_FAILURE_DEFAULT_TEXT,
  );
}
/** Core default wording; rendered copy goes through `renderExternalRunFailureText`. */
export const GENERIC_EXTERNAL_RUN_FAILURE_TEXT = GENERIC_EXTERNAL_RUN_FAILURE_DEFAULT_TEXT;
export const PROVIDER_CONVERSATION_STATE_ERROR_USER_MESSAGE =
  "⚠️ The model provider rejected the conversation state. Please try again, or use /new to start a fresh session.";
export function renderConversationStateErrorText(): string {
  return renderUserMessage(
    { code: "conversation_state" },
    PROVIDER_CONVERSATION_STATE_ERROR_USER_MESSAGE,
  );
}
const renderProviderRateLimitOrQuotaErrorUserMessage = () =>
  renderUserMessage(
    { code: "rate_limit_quota" },
    "⚠️ The AI service can't accept more requests right now. Wait a few minutes, then try again. If it continues, check your account's usage and billing limits.",
  );
const renderProviderInternalErrorUserMessage = () =>
  renderUserMessage(
    { code: "provider_internal" },
    "⚠️ The model provider returned a temporary internal error before replying. Try again in a moment, or switch to another model if it keeps happening.",
  );

const renderProviderAuthenticationErrorUserMessage = () => `⚠️ ${renderInvalidTokenText()}`;
const renderProviderModelUnavailableUserMessage = () =>
  renderUserMessage(
    { code: "model_unavailable" },
    "⚠️ This model was not found. Choose another model in the OpenClaw app or run `openclaw configure`.",
  );

const PROVIDER_REQUEST_COPY = {
  provider_authentication_error: renderProviderAuthenticationErrorUserMessage,
  provider_conversation_state_error: renderConversationStateErrorText,
  provider_internal_error: renderProviderInternalErrorUserMessage,
  provider_model_unavailable: renderProviderModelUnavailableUserMessage,
  provider_rate_limit_or_quota_error: renderProviderRateLimitOrQuotaErrorUserMessage,
};

type ProviderRequestErrorCode = keyof typeof PROVIDER_REQUEST_COPY;

function resolveProviderRequestFailureCode(params: {
  classification: FailoverClassification | null;
  facet: ProviderRequestFacet | null;
  status?: number;
  code?: string;
}): ProviderRequestErrorCode | undefined {
  const reason =
    params.classification?.kind === "reason" ? params.classification.reason : undefined;
  if (reason === "auth" && params.status === 401) {
    // An expired key cannot be fixed by signing in; its copy is rendered from the provider code.
    return params.code === API_KEY_EXPIRED_ERROR_CODE ? undefined : "provider_authentication_error";
  }
  if (reason === "model_not_found") {
    return "provider_model_unavailable";
  }
  switch (params.facet) {
    case "quota-429":
      return "provider_rate_limit_or_quota_error";
    case "conversation-state":
      return "provider_conversation_state_error";
    case "provider-internal":
    case "provider-internal-503":
      return "provider_internal_error";
    default:
      return undefined;
  }
}

export function resolveProviderRequestFailureCopy(params: {
  classification: FailoverClassification | null;
  facet: ProviderRequestFacet | null;
  status?: number;
  code?: string;
}) {
  const code = resolveProviderRequestFailureCode(params);
  if (!code) {
    return undefined;
  }
  return {
    code,
    userMessage: PROVIDER_REQUEST_COPY[code](),
  };
}

export type ReplyFallbackAttempt = FallbackAttemptRecord & { authMode?: string };

/** Render the reply surface's rate-limit copy, including structured cooldown context. */
export function renderRateLimitReplyCopy(
  params: RateLimitResetContext & {
    message: string;
    reason?: FailoverReason;
    code?: string;
    attempts?: readonly ReplyFallbackAttempt[];
    rateLimitRetriesExhausted?: number;
    cooldownExpiry?: number | null;
    sanitizeText?: (text: string) => string;
  },
): string {
  const attempts = params.attempts ?? [];
  const limited = attempts.find(
    (attempt) =>
      attempt.reason === "rate_limit" &&
      (attempt.rateLimitResetAt ?? 0) > (params.nowMs ?? Date.now()) + 60_000,
  );
  const resetCopy = renderRateLimitResetCopy(limited ? { ...params, ...limited } : params);
  if (resetCopy && !attempts.some((attempt) => attempt.reason === "billing")) {
    return resetCopy;
  }
  // Host-authored failures keep their own copy; cooldown copy below adds expiry detail.
  const code = params.code ?? attempts.at(-1)?.code;
  const codeCopy =
    code === AUTH_PROFILE_COOLDOWN_ERROR_CODE ? undefined : renderFailoverCodeUserCopy(code);
  if (codeCopy) {
    return codeCopy;
  }
  // Local cooldown diagnostics name the operator's saved login; only provider text becomes copy.
  const providerMessage = params.code === AUTH_PROFILE_COOLDOWN_ERROR_CODE ? "" : params.message;
  if (params.reason === "rate_limit") {
    const promptSizeCopy = renderProviderPromptSizeLimitCopy(params.message);
    if (promptSizeCopy) {
      return promptSizeCopy;
    }
  }
  const exhaustion =
    params.reason === "rate_limit" && !attempts.some((attempt) => attempt.reason === "billing")
      ? renderRateLimitRetryExhaustion(
          attempts.length
            ? attempts.at(-1)?.rateLimitRetriesExhausted
            : params.rateLimitRetriesExhausted,
          attempts.length > 1,
        )
      : undefined;
  if (exhaustion) {
    return exhaustion;
  }
  const { reason: directReason, provider: directProvider, sanitizeText } = params;
  const usageAttempt = attempts.find(
    (candidate) =>
      candidate.provider === "openai" &&
      candidate.reason === "rate_limit" &&
      candidate.code !== AUTH_PROFILE_COOLDOWN_ERROR_CODE &&
      candidate.error,
  );
  const text =
    usageAttempt?.error ??
    (directProvider === "openai" && directReason === "rate_limit" ? providerMessage : undefined);
  if (text) {
    // The attempt already classifies this as a rate limit. A presentation plugin
    // must not depend on recognizing the provider's free-form wording again.
    const message = (
      resolveUserMessage({ code: "rate_limit" }) ??
      renderSanitizedUserFacingText(sanitizeText?.(text) ?? text, {
        errorContext: true,
      })
    )
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean)
      .join(" ")
      .trim();
    if (message) {
      const truncated = message.length > 500 ? `${truncateUtf16Safe(message, 497)}...` : message;
      return truncated.startsWith("⚠️") ? truncated : `⚠️ ${truncated}`;
    }
  }

  if (attempts.some((attempt) => attempt.reason === "billing") || params.reason === "billing") {
    return renderBillingReplyCopy({ ...params, rawError: params.message });
  }
  if (attempts.length === 0) {
    if (params.reason === "rate_limit" && isPeriodicUsageLimitErrorMessage(providerMessage)) {
      const copy = renderSanitizedUserFacingText(
        params.sanitizeText?.(providerMessage) ?? providerMessage,
        { errorContext: true },
      );
      return copy.startsWith("⚠️") ? copy : `⚠️ ${copy}`;
    }
    return renderRateLimitRetryMessage();
  }
  // Product copy replaces provider-supplied rate-limit wording.
  const providerHintsAllowed = resolveUserMessage({ code: "rate_limit" }) === undefined;
  for (const attempt of attempts) {
    if (
      !providerHintsAllowed ||
      attempt.reason !== "rate_limit" ||
      attempt.code === AUTH_PROFILE_COOLDOWN_ERROR_CODE ||
      !attempt.error
    ) {
      continue;
    }
    const hint = extractProviderRateLimitMessage(attempt.error);
    if (hint) {
      return params.sanitizeText?.(hint) ?? hint;
    }
  }
  const expiry = params.cooldownExpiry;
  const nowMs = params.nowMs ?? Date.now();
  if (typeof expiry === "number" && expiry > nowMs) {
    const secsLeft = Math.max(1, Math.ceil((expiry - nowMs) / 1000));
    return secsLeft <= 60
      ? renderUserMessage(
          { code: "cooldown_seconds", seconds: secsLeft },
          `⚠️ The AI service needs a short break. Please try again in ~${secsLeft}s.`,
        )
      : renderUserMessage(
          { code: "cooldown_minutes", minutes: Math.ceil(secsLeft / 60) },
          `⚠️ The AI service needs a short break. Please try again in ~${Math.ceil(secsLeft / 60)} min.`,
        );
  }
  const attemptedModels = new Set(
    attempts.map((attempt) => `${attempt.provider}/${attempt.model}`),
  );
  return attemptedModels.size > 1 &&
    attempts.every((attempt) => attempt.reason === "rate_limit" || attempt.reason === "overloaded")
    ? renderUserMessage(
        { code: "all_models_limited" },
        "⚠️ The AI services are busy. Please try again in a few minutes.",
      )
    : renderRateLimitRetryMessage();
}

export function renderBillingReplyCopy(params: {
  provider?: string;
  model?: string;
  authMode?: string;
  rawError?: string;
  attempts?: readonly ReplyFallbackAttempt[];
}): string {
  const attempts = params.attempts ?? [];
  const detail = attempts.length
    ? attempts.find((attempt) => attempt.reason === "billing")?.error
    : params.rawError;
  const billingFailure =
    attempts.length > 0
      ? attempts.find(
          (attempt) =>
            attempt.reason === "billing" &&
            (attempt.authMode === "oauth" || attempt.authMode === "token"),
        )
      : params.authMode === "oauth" || params.authMode === "token"
        ? params
        : undefined;
  return billingFailure
    ? formatBillingErrorMessage(
        billingFailure.provider,
        billingFailure.model,
        billingFailure.authMode,
        detail,
      )
    : formatBillingErrorMessage(undefined, undefined, undefined, detail);
}

export function renderMissingApiKeyReplyCopy(params?: {
  provider: string;
  providerGuidance?: boolean;
}): string | null {
  const copy = resolveUserMessage({ code: "missing_credentials" });
  if (copy !== undefined) {
    return copy;
  }
  const provider = params?.provider.trim().toLowerCase();
  if (!provider) {
    return null;
  }
  if (provider === "openai" && params?.providerGuidance) {
    return "⚠️ OpenAI needs a different sign-in for this model. Open Models in the OpenClaw app or run `openclaw configure` to choose how to connect.";
  }
  return provider === "openai"
    ? "⚠️ Couldn't connect to OpenAI. Run `openclaw doctor --fix`, then try again. If it still fails, open Models in the OpenClaw app or run `openclaw configure`."
    : "⚠️ This AI service isn't set up yet. Sign in under Models in the OpenClaw app or run `openclaw configure`.";
}

export function renderControlUiAgentFailureCopy(): string {
  return `⚠️ OpenClaw couldn't finish this reply. Check the conversation before trying again. ${ERROR_DETAILS_HINT}`;
}
