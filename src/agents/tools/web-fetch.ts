import { randomUUID } from "node:crypto";
import { extensionForMime, getFileExtension } from "@openclaw/media-core/mime";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import {
  asPositiveFiniteNumber,
  resolveIntegerOption,
  resolveOptionalIntegerOption,
} from "@openclaw/normalization-core/number-coercion";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { Type, type Static } from "typebox";
import type { AgentToolResult } from "../../../packages/agent-core/src/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import type { GuardedFetchResult } from "../../infra/net/fetch-guard.js";
import {
  assertHostnameAllowedWithPolicy,
  resolveSsrFPolicyForUrl,
  SsrFBlockedError,
  type LookupFn,
} from "../../infra/net/ssrf.js";
import { logWarn } from "../../logger.js";
import { assertSecretOwnerAvailable } from "../../secrets/runtime-degraded-state.js";
import { runtimeWebSecretOwnerId } from "../../secrets/runtime-web-secret-owner.js";
import type { RuntimeWebFetchMetadata } from "../../secrets/runtime-web-tools.types.js";
import {
  truncateSanitizedExternalContent,
  wrapExternalContent,
  wrapWebContent,
} from "../../security/external-content.js";
import { createLazyPromise } from "../../shared/lazy-promise.js";
import { isRecord } from "../../utils.js";
import { extractReadableContent } from "../../web-fetch/content-extractors.runtime.js";
import { resolveWebProviderConfig } from "../../web/provider-runtime-shared.js";
import type { SandboxFsBridge } from "../sandbox/fs-bridge.types.js";
import { stringEnum } from "../schema/string-enum.js";
import {
  writePrivateTempFile,
  type PrivateTempFileOptions,
} from "../sessions/tools/private-temp-file.js";
import { formatFullOutputFooter } from "../sessions/tools/tool-contracts.js";
import { setToolTerminalPresentation } from "../tool-terminal-presentation.js";
import type { AnyAgentTool } from "./common.js";
import {
  jsonResult,
  readPositiveIntegerParam,
  readToolStringParam,
  scheduleToolProgress,
  textResult,
} from "./common.js";
import {
  extractBasicHtmlContent,
  htmlToMarkdown,
  markdownToText,
  truncateWebFetchText,
  sanitizeWebFetchUrl,
  type ExtractMode,
} from "./web-fetch-utils.js";
import {
  DEFAULT_CACHE_TTL_MINUTES,
  DEFAULT_TIMEOUT_SECONDS,
  normalizeCacheKey,
  readCache,
  readResponseText,
  resolveCacheTtlMs,
  resolveTimeoutSeconds,
  writeCache,
} from "./web-shared.js";
import type { CacheEntry } from "./web-shared.js";
import { resolveWebToolRuntimeContext } from "./web-tool-runtime-context.js";

const EXTRACT_MODES = ["markdown", "text", "json", "raw"] as const;
type WebFetchExtractMode = (typeof EXTRACT_MODES)[number];
/** json/raw return the response body as data for code, not page text for reading. */
type WebFetchDataMode = Extract<WebFetchExtractMode, "json" | "raw">;

function isDataExtractMode(mode: WebFetchExtractMode): mode is WebFetchDataMode {
  return mode === "json" || mode === "raw";
}

function readExtractMode(value: string | undefined): WebFetchExtractMode {
  return EXTRACT_MODES.find((mode) => mode === value) ?? "markdown";
}

const DOCUMENT_EXTENSIONS = new Set([".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx"]);

const DEFAULT_FETCH_MAX_CHARS = 20_000;
const DEFAULT_FETCH_MAX_RESPONSE_BYTES = 750_000;
const FETCH_MAX_RESPONSE_BYTES_MIN = 32_000;
const FETCH_MAX_RESPONSE_BYTES_MAX = 10_000_000;
const DEFAULT_FETCH_MAX_REDIRECTS = 3;
const WEB_FETCH_PROGRESS_THRESHOLD_MS = 5_000;
const WEB_FETCH_PROGRESS_TEXT = "Fetching page content...";
const DEFAULT_ERROR_MAX_CHARS = 4_000;
const DEFAULT_ERROR_MAX_BYTES = 64_000;
// A refusal page is a bot wall or a short API note; the model needs only a glimpse.
const REFUSAL_DETAIL_MAX_CHARS = 300;
const WEB_FETCH_SPILL_MAX_CHARS = 2_000_000;
// Titles and warnings are display metadata: 256 chars each is ample. Their
// shared wrapped allowance leaves at least half of maxChars for page content.
const WEB_FETCH_FIELD_MAX_CHARS = 256;
const WEB_FETCH_METADATA_MAX_CHARS = 512;
// Keep URLs whole for tool chaining, matching the fetch-provider URL bound.
const WEB_FETCH_RESULT_URL_MAX_CHARS = 2_048;
const DEFAULT_FETCH_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7_2) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

const FETCH_CACHE = new Map<string, CacheEntry<Record<string, unknown>>>();

// Accept and Accept-Language are part of the fetch/readability contract,
// User-Agent has its own tools.web.fetch.userAgent key, and Undici owns
// Sec-Fetch-Mode.
const FETCH_BLOCKED_HEADER_NAMES = new Set([
  "accept",
  "accept-language",
  "user-agent",
  "sec-fetch-mode",
  "connection",
  "content-length",
  "expect",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const WebFetchSchema = Type.Object({
  url: Type.String({ description: "HTTP(S) URL." }),
  extractMode: Type.Optional(
    stringEnum(EXTRACT_MODES, {
      description:
        "markdown/text: readable page. json: parsed body in `json` (unsafe integers as strings). raw: body as sent in `text`. json/raw carry no inline markers; still untrusted.",
      default: "markdown",
    }),
  ),
  maxChars: Type.Optional(
    Type.Integer({
      description: "Max chars returned; truncates. json/raw values stay whole for code.",
      minimum: 100,
    }),
  ),
});

const WebFetchOutputSchema = Type.Object(
  {
    url: Type.String(),
    finalUrl: Type.String(),
    status: Type.Integer({ minimum: 0 }),
    contentType: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
    extractMode: stringEnum(EXTRACT_MODES),
    extractor: Type.String(),
    externalContent: Type.Object(
      {
        untrusted: Type.Literal(true),
        source: Type.Literal("web_fetch"),
        // false for json/raw: their data has no inline boundary markers.
        wrapped: Type.Boolean(),
        provider: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    truncated: Type.Boolean(),
    length: Type.Integer({ minimum: 0 }),
    rawLength: Type.Integer({ minimum: 0 }),
    spill: Type.Optional(
      Type.Object(
        {
          path: Type.String(),
          chars: Type.Integer({ minimum: 0 }),
          truncated: Type.Optional(Type.Literal(true)),
        },
        { additionalProperties: false },
      ),
    ),
    fetchedAt: Type.String(),
    tookMs: Type.Integer({ minimum: 0 }),
    text: Type.Optional(Type.String()),
    json: Type.Optional(Type.Unknown()),
    warning: Type.Optional(Type.String()),
    cached: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);

type WebFetchConfig = NonNullable<NonNullable<OpenClawConfig["tools"]>["web"]>["fetch"];
const loadWebFetchRuntime = createLazyPromise(() => import("../../web-fetch/runtime.js"));
const loadWebGuardedFetch = createLazyPromise(() => import("./web-guarded-fetch.js"));

function resolveFetchConfig(cfg?: OpenClawConfig): WebFetchConfig {
  return resolveWebProviderConfig(cfg, "fetch") as NonNullable<WebFetchConfig> | undefined;
}

/**
 * Operator headers web_fetch may actually send. Every dropped entry gets its own
 * warning: a silently ignored routing header looks exactly like working egress.
 * Header names are safe to log; values are not.
 */
function resolveFetchHeaders(fetch?: WebFetchConfig): Record<string, string> | undefined {
  const configured = fetch?.headers;
  if (!configured) {
    return undefined;
  }
  const resolved = new Map<string, { name: string; value: string }>();
  for (const [rawName, rawValue] of Object.entries(configured)) {
    const name = rawName.trim();
    const lowerName = name.toLowerCase();
    const prior = resolved.get(lowerName);
    if (prior) {
      resolved.delete(lowerName);
      logWarn(
        `[web-fetch] dropped case-colliding tools.web.fetch.headers entry: ${JSON.stringify(prior.name)}`,
      );
    }
    let value: string;
    try {
      value = new Headers([[name, rawValue]]).get(name) ?? "";
    } catch {
      logWarn(
        `[web-fetch] dropped tools.web.fetch.headers entry a request cannot carry: ${JSON.stringify(rawName)}`,
      );
      continue;
    }
    if (FETCH_BLOCKED_HEADER_NAMES.has(lowerName)) {
      logWarn(`[web-fetch] dropped reserved or framing tools.web.fetch.headers entry: ${name}`);
      continue;
    }
    resolved.set(lowerName, { name, value });
  }
  const entries = [...resolved.values()]
    .map(({ name, value }) => [name, value] as const)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function looksLikeHtml(value: string): boolean {
  const head = normalizeLowercaseStringOrEmpty(value.trimStart().slice(0, 256));
  return head.startsWith("<!doctype html") || head.startsWith("<html");
}

const WEB_FETCH_WRAPPER_WITH_WARNING_OVERHEAD = wrapWebContent("", "web_fetch").length;
const WEB_FETCH_WRAPPER_NO_WARNING_OVERHEAD = wrapExternalContent("", {
  source: "web_fetch",
  includeWarning: false,
}).length;

function formatTerminalWebFetchOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  return URL.parse(value)?.origin;
}

function formatWebFetchTerminalPresentation(result: unknown): { text: string } | undefined {
  if (!isRecord(result) || !isRecord(result.details)) {
    return undefined;
  }
  const details = result.details;
  const origin =
    formatTerminalWebFetchOrigin(details.finalUrl) ?? formatTerminalWebFetchOrigin(details.url);
  const status = typeof details.status === "number" ? details.status : undefined;
  if (!origin || status === undefined) {
    return undefined;
  }
  const lines = [`Web fetch completed.`, `Origin: ${origin}`, `Status: ${status}`];
  if (typeof details.contentType === "string" && details.contentType.trim()) {
    lines.push(`Content type: ${details.contentType.trim()}`);
  }
  if (typeof details.rawLength === "number" && Number.isFinite(details.rawLength)) {
    lines.push(`Content length: ${Math.max(0, Math.floor(details.rawLength))} characters`);
  }
  if (details.truncated === true) {
    lines.push("Truncated: yes");
  }
  return { text: lines.join("\n") };
}

function wrapWebFetchContent(value: string, maxChars: number): WebFetchWrappedContent {
  if (maxChars <= 0) {
    return { text: "", truncated: true, rawLength: value.length, length: 0 };
  }
  // Keep framing from outweighing source content in truncated previews. Short
  // sources can still retain the warning when both fit in full.
  const includeWarning =
    maxChars >=
    WEB_FETCH_WRAPPER_WITH_WARNING_OVERHEAD +
      Math.min(value.length, WEB_FETCH_WRAPPER_WITH_WARNING_OVERHEAD);
  const wrapperOverhead = includeWarning
    ? WEB_FETCH_WRAPPER_WITH_WARNING_OVERHEAD
    : WEB_FETCH_WRAPPER_NO_WARNING_OVERHEAD;
  const maxInner = Math.max(0, maxChars - wrapperOverhead);
  // Charge sanitizer expansion before wrapping; clipping a later marker can
  // increase output size, so a second raw-length adjustment is not sufficient.
  const truncated = truncateSanitizedExternalContent(value, maxInner);
  // Tiny budgets may be shorter than the boundary markers themselves.
  const wrapped = truncateWebFetchText(
    wrapExternalContent(truncated.text, { source: "web_fetch", includeWarning }),
    maxChars,
  );

  return {
    text: wrapped.text,
    truncated: truncated.truncated || wrapped.truncated,
    rawLength: value.length,
    length: wrapped.text.length,
  };
}

type WebFetchWrappedContent = Pick<
  Static<typeof WebFetchOutputSchema>,
  "truncated" | "rawLength" | "length" | "spill"
> & { text: string };

function normalizeContentType(value: string | null | undefined): string | undefined {
  return value?.split(";", 1)[0]?.trim().toLowerCase() || undefined;
}

function normalizeProviderFinalUrl(value: unknown): string | undefined {
  const trimmed = normalizeOptionalString(value);
  if (!trimmed || containsAsciiControlCharacter(trimmed) || trimmed.includes(" ")) {
    return undefined;
  }
  const url = URL.parse(trimmed);
  return url && (url.protocol === "http:" || url.protocol === "https:")
    ? url.toString()
    : undefined;
}

// Statuses a site answers when it will not serve an automated fetch: bot walls
// and missing sign-in (401, 403), rate limits (429), legal blocks (451) and
// LinkedIn's 999. Most failed fetches are these. Said as a generic failure,
// the model fetched the same site again instead of changing course.
const SITE_REFUSAL_STATUSES = new Set([401, 403, 429, 451, 999]);

/** An HTTP failure that says what to do next and carries its status for diagnostics. */
export function webFetchHttpError(status: number, detail: string): Error {
  const glimpse = detail ? ` The site answered: ${detail}` : "";
  const error = !SITE_REFUSAL_STATUSES.has(status)
    ? new Error(`Web fetch failed (${status}): ${detail}`)
    : status === 429
      ? new Error(
          `Web fetch refused by the site (429): it is limiting requests. This is not a network failure. Do not fetch this site again in this turn; use web_search for the same facts, or try the site later.${glimpse}`,
        )
      : new Error(
          `Web fetch refused by the site (${status}): it does not serve pages to automated fetches, so fetching it again will not help. This is not a network failure. Open the page with a browser tool if one is available, or find the same facts with web_search.${glimpse}`,
        );
  // Diagnostics record a valid HTTP status as the error code; 999 is not one.
  if (status >= 100 && status <= 599) {
    Object.defineProperty(error, "status", {
      value: status,
      enumerable: false,
      configurable: true,
    });
  }
  return error;
}

const PROXY_TUNNEL_STATUS = /Proxy response \((\d{3})\) !== 200 when HTTP Tunneling/u;

function proxyTunnelStatus(error: unknown): number | undefined {
  try {
    // Undici nests the proxy's answer in the fetch failure's causes.
    const match = PROXY_TUNNEL_STATUS.exec(formatErrorMessage(error));
    return match ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

/** The configured proxy, not the site, ended the request: say which, and what to try. */
function webFetchProxyError(status: number): Error {
  return new Error(
    status === 403
      ? "Web fetch could not open this site: the network proxy refused to connect to it (proxy status 403). The address may be wrong or not allowed from here. Check the address, or find the page with web_search."
      : `Web fetch could not reach this site: the network proxy failed to connect to it (proxy status ${status}). Its name may not resolve right now, or the site is down. Try once more later, or find the same facts with web_search.`,
  );
}

function throwIfFetchAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return;
  }
  // Async fetch, provider, and payload work can finish after an abort. Recheck
  // before wrapping, caching, or returning content from a canceled tool call.
  throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
}

function resolveResultFinalUrl(
  url: string,
  candidate: unknown,
): { finalUrl: string; oversizedFinalUrl: boolean } {
  const resolvedFinalUrl = normalizeProviderFinalUrl(candidate) ?? url;
  const oversizedFinalUrl =
    resolvedFinalUrl !== url && resolvedFinalUrl.length > WEB_FETCH_RESULT_URL_MAX_CHARS;
  // As with invalid provider URLs, retain the requested URL rather than invent
  // a different destination by clipping a redirect's path or query.
  return { finalUrl: oversizedFinalUrl ? url : resolvedFinalUrl, oversizedFinalUrl };
}

/**
 * Parse an API body for code. Integers past 2^53 and numbers outside double
 * range keep their source text as a string: a rounded id would silently name a
 * different record.
 */
function parseWebFetchJson(body: string): { value: unknown } | undefined {
  try {
    return {
      value: JSON.parse(
        body.replace(/^\uFEFF/u, ""),
        (_key, value: unknown, context?: { source?: string }) =>
          typeof value === "number" &&
          context?.source !== undefined &&
          (!Number.isFinite(value) ||
            (!Number.isSafeInteger(value) && /^-?\d+$/u.test(context.source)))
            ? context.source
            : value,
      ),
    };
  } catch {
    return undefined;
  }
}

/**
 * json/raw results: the body is data for guest code, so it carries no inline
 * boundary markers. `externalContent.untrusted` marks it instead, the tool's
 * network source taints the turn, and Code Mode wraps any of it that reaches
 * the model. Model-visible text is rendered separately by
 * `buildWebFetchDataResult`.
 */
function buildWebFetchDataPayload(params: {
  mode: WebFetchDataMode;
  requestedUrl: string;
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
  bodyTruncated: boolean;
  bytesRead: number;
  maxResponseBytes: number;
  tookMs: number;
}): Record<string, unknown> {
  const { mode, body } = params;
  const contentType = truncateWebFetchText(params.contentType, 256).text;
  let data: { json: unknown } | { text: string };
  if (mode === "json") {
    if (params.bodyTruncated) {
      throw new Error(
        `Web fetch json: the response is larger than ${params.maxResponseBytes} bytes, so its JSON is incomplete. Ask the API for less (a filter, limit or smaller page), or use extractMode "raw" for the first ${params.maxResponseBytes} bytes.`,
      );
    }
    const parsed = parseWebFetchJson(body);
    if (!parsed) {
      throw new Error(
        `Web fetch json: the ${contentType} response is not valid JSON. Use extractMode "raw" for its text, or "markdown" to read it as a page.`,
      );
    }
    data = { json: parsed.value };
  } else {
    data = { text: body };
  }
  const { finalUrl, oversizedFinalUrl } = resolveResultFinalUrl(
    params.requestedUrl,
    params.finalUrl,
  );
  return {
    url: params.requestedUrl,
    finalUrl,
    contentType,
    status: params.status,
    extractMode: mode,
    extractor: mode,
    externalContent: { untrusted: true, source: "web_fetch", wrapped: false },
    truncated: params.bodyTruncated || oversizedFinalUrl,
    length: body.length,
    rawLength: body.length,
    fetchedAt: new Date().toISOString(),
    tookMs: params.tookMs,
    ...data,
    ...(params.bodyTruncated
      ? { warning: `Response body incomplete after ${params.bytesRead} bytes.` }
      : {}),
  };
}

/**
 * Direct callers read the text block, not `details`: give them the same wrapped,
 * bounded and spilled view as markdown mode, while code receives the whole value.
 */
async function buildWebFetchDataResult(
  details: Record<string, unknown>,
  maxChars: number,
  output: PrivateTempFileOptions,
): Promise<AgentToolResult<Record<string, unknown>>> {
  const mode = details.extractMode === "json" ? "json" : "raw";
  const display = await buildWebFetchPayload({
    payload: {
      ...details,
      text:
        mode === "json"
          ? JSON.stringify(details.json, null, 2)
          : typeof details.text === "string"
            ? details.text
            : "",
    },
    requestedUrl: typeof details.url === "string" ? details.url : "",
    extractMode: mode,
    maxChars,
    tookMs: typeof details.tookMs === "number" ? details.tookMs : 0,
    output,
  });
  return textResult(JSON.stringify(display, null, 2), {
    ...details,
    // Aggregate truncation keeps the recovery footer only when details name it.
    ...(display.spill ? { spill: display.spill } : {}),
  });
}
async function buildWebFetchPayload(params: {
  providerId?: string;
  payload: unknown;
  requestedUrl: string;
  extractMode: WebFetchExtractMode;
  maxChars: number;
  tookMs: number;
  output: PrivateTempFileOptions;
}): Promise<Record<string, unknown>> {
  const payload = isRecord(params.payload) ? params.payload : {};
  let metadataTruncated = false;
  const boundProtocolField = (value: string, limit: number): string => {
    const bounded = truncateWebFetchText(value, limit);
    metadataTruncated ||= bounded.truncated;
    // The cache outlives the provider payload. Even an in-budget value can be a
    // slice of a discarded response; copy its UTF-16 units, including lone surrogates.
    return Buffer.from(bounded.text, "utf16le").toString("utf16le");
  };
  let remainingMetadataChars = Math.min(
    WEB_FETCH_METADATA_MAX_CHARS,
    Math.floor(params.maxChars / 2),
  );
  const wrapMetadata = (value: unknown): string | undefined => {
    if (typeof value !== "string" || !value) {
      return undefined;
    }
    const maxInner = Math.max(0, remainingMetadataChars - WEB_FETCH_WRAPPER_NO_WARNING_OVERHEAD);
    const bounded = truncateSanitizedExternalContent(
      value,
      Math.min(WEB_FETCH_FIELD_MAX_CHARS, maxInner),
    );
    metadataTruncated ||= bounded.truncated;
    if (!bounded.text) {
      return undefined;
    }
    const wrapped = wrapExternalContent(bounded.text, {
      source: "web_fetch",
      includeWarning: false,
    });
    remainingMetadataChars -= wrapped.length;
    return wrapped;
  };
  // Preserve the incomplete-response warning before spending the allowance on a title.
  const warning = wrapMetadata(payload.warning);
  const title = wrapMetadata(payload.title);
  const bodyMaxChars = params.maxChars - (title?.length ?? 0) - (warning?.length ?? 0);
  const rawText = typeof payload.text === "string" ? payload.text : "";
  const initialWrapped = wrapWebFetchContent(rawText, bodyMaxChars);
  const spillSourceTruncated = payload.truncated === true;
  const spillOutput = params.output;
  const spillWebFetchContent = async (): Promise<WebFetchWrappedContent> => {
    if (!initialWrapped.truncated) {
      return spillSourceTruncated ? { ...initialWrapped, truncated: true } : initialWrapped;
    }
    // maxChars/maxCharsCap bound the model-visible return text. Recoverable spill
    // uses this fixed file cap so vanished pages can still be read after truncation.
    const content = truncateUtf16Safe(rawText, WEB_FETCH_SPILL_MAX_CHARS);
    const spillChars = content.length;
    let spillPath: string;
    try {
      spillPath = await writePrivateTempFile(
        "openclaw-web-fetch",
        wrapWebContent(content, "web_fetch"),
        spillOutput,
      );
    } catch (error) {
      throwIfFetchAborted(spillOutput.signal);
      if (!spillOutput.sandbox) {
        throw error;
      }
      const notice = "\n\n[Full output unavailable in sandbox.]";
      const visible = wrapWebFetchContent(rawText, bodyMaxChars - notice.length);
      const text = `${visible.text}${notice}`;
      return { ...visible, truncated: true, text, length: text.length };
    }
    const spillCapped = rawText.length > WEB_FETCH_SPILL_MAX_CHARS;
    const isSpillTruncated = spillSourceTruncated || spillCapped;
    const spillNote = spillSourceTruncated
      ? " Spilled available content from truncated response."
      : spillCapped
        ? ` Spilled first ${spillChars} chars.`
        : "";
    const fullOutputFooter = formatFullOutputFooter(spillPath);
    const footer = `\n\n[Showing truncated web_fetch content. ${fullOutputFooter}.${spillNote}]`;
    const compactFooter = `[${fullOutputFooter}]`;
    let visible = initialWrapped;
    let text = initialWrapped.text;
    if (footer.length <= bodyMaxChars) {
      visible = wrapWebFetchContent(rawText, bodyMaxChars - footer.length);
      text = `${visible.text}${footer}`;
    } else if (compactFooter.length <= bodyMaxChars) {
      visible = { ...initialWrapped, text: "", length: 0 };
      text = compactFooter;
    }
    return {
      ...visible,
      truncated: true,
      text,
      length: text.length,
      spill: {
        path: spillPath,
        chars: spillChars,
        ...(isSpillTruncated ? { truncated: true } : {}),
      },
    };
  };
  const wrapped = await spillWebFetchContent();
  const providerRawLength =
    resolveOptionalIntegerOption(payload.rawLength, { min: 0 }) ?? wrapped.rawLength;
  const url = params.requestedUrl;
  const { finalUrl, oversizedFinalUrl } = resolveResultFinalUrl(url, payload.finalUrl);
  metadataTruncated ||= oversizedFinalUrl;
  const status = resolveIntegerOption(payload.status, 200, { min: 0 });
  const contentType =
    typeof payload.contentType === "string" ? normalizeContentType(payload.contentType) : undefined;
  const extractor =
    typeof payload.extractor === "string" && payload.extractor.trim()
      ? payload.extractor
      : (params.providerId ?? "raw");
  // These protocol fields are not prose and stay unwrapped, but provider or
  // response-controlled strings must not bypass the display-content budget.
  const boundedContentType = contentType ? boundProtocolField(contentType, 256) : undefined;
  const boundedExtractor = boundProtocolField(extractor, 128);
  const fetchedAt = boundProtocolField(
    typeof payload.fetchedAt === "string" && payload.fetchedAt
      ? payload.fetchedAt
      : new Date().toISOString(),
    64,
  );

  return {
    url,
    finalUrl,
    ...(boundedContentType ? { contentType: boundedContentType } : {}),
    status,
    ...(title ? { title } : {}),
    extractMode: params.extractMode,
    extractor: boundedExtractor,
    externalContent: {
      untrusted: true,
      source: "web_fetch",
      wrapped: true,
      ...(params.providerId ? { provider: params.providerId } : {}),
    },
    truncated: wrapped.truncated || metadataTruncated,
    length: wrapped.length,
    rawLength: providerRawLength,
    ...(wrapped.spill ? { spill: wrapped.spill } : {}),
    fetchedAt,
    tookMs: resolveOptionalIntegerOption(payload.tookMs, { min: 0 }) ?? params.tookMs,
    text: wrapped.text,
    ...(warning ? { warning } : {}),
  };
}

export function createWebFetchTool(options?: {
  config?: OpenClawConfig;
  sandboxed?: boolean;
  sandboxRoot?: string;
  sandboxFsBridge?: SandboxFsBridge;
  agentSessionKey?: string;
  spillOwner?: PrivateTempFileOptions["owner"];
  runtimeWebFetch?: RuntimeWebFetchMetadata;
  lateBindRuntimeConfig?: boolean;
  lookupFn?: LookupFn;
  hostnameAllowlistRef?: { value?: string[] };
}): AnyAgentTool | null {
  const fetch = resolveFetchConfig(options?.config);
  if (fetch?.enabled === false) {
    return null;
  }
  // Saved locations belong to the requesting session and filesystem, even when
  // another caller fetches the same URL with identical network settings.
  const cacheScope = options?.sandboxed
    ? sha256Hex(JSON.stringify([options.agentSessionKey ?? randomUUID(), options.sandboxRoot]))
    : options?.spillOwner
      ? sha256Hex(JSON.stringify([options.spillOwner.agentId, options.spillOwner.sessionKey]))
      : undefined;
  const tool: AnyAgentTool = {
    label: "Web Fetch",
    name: "web_fetch",
    resultContentSource: "network",
    description:
      "Fetch URL; extract readable markdown/text, or an API's JSON/raw body. Lightweight; no browser automation.",
    parameters: WebFetchSchema,
    outputSchema: WebFetchOutputSchema,
    execute: async (_toolCallId, args, signal, onUpdate) => {
      const {
        config,
        providerSelectionId,
        runtimeMetadata: runtimeWebFetch,
      } = resolveWebToolRuntimeContext({
        kind: "fetch",
        config: options?.config,
        lateBindRuntimeConfig: options?.lateBindRuntimeConfig,
        runtimeMetadata: options?.runtimeWebFetch,
      });
      const executionFetch = resolveFetchConfig(config);
      if (executionFetch?.enabled === false) {
        throw new Error("web_fetch is disabled.");
      }
      if (providerSelectionId) {
        assertSecretOwnerAvailable(
          "capability",
          runtimeWebSecretOwnerId("fetch", providerSelectionId),
        );
      }
      const providerCacheKey =
        normalizeOptionalLowercaseString(runtimeWebFetch?.selectedProvider) ??
        normalizeOptionalLowercaseString(runtimeWebFetch?.providerConfigured) ??
        normalizeOptionalLowercaseString(executionFetch?.provider);
      const readabilityEnabled = executionFetch?.readability !== false;
      const userAgent =
        (typeof executionFetch?.userAgent === "string" && executionFetch.userAgent) ||
        DEFAULT_FETCH_USER_AGENT;
      const maxResponseBytes = resolveIntegerOption(
        asPositiveFiniteNumber(executionFetch?.maxResponseBytes),
        DEFAULT_FETCH_MAX_RESPONSE_BYTES,
        { min: FETCH_MAX_RESPONSE_BYTES_MIN, max: FETCH_MAX_RESPONSE_BYTES_MAX },
      );
      const resolveProviderFallback = createLazyPromise(async () => {
        const { resolveWebFetchDefinition } = await loadWebFetchRuntime();
        return resolveWebFetchDefinition({
          config,
          sandboxed: options?.sandboxed,
          runtimeWebFetch,
        });
      });
      const params = args as Record<string, unknown>;
      const url = sanitizeWebFetchUrl(
        readToolStringParam(params, "url", { required: true, trim: false }),
      );
      const extractMode = readExtractMode(readToolStringParam(params, "extractMode"));
      const dataMode = isDataExtractMode(extractMode) ? extractMode : undefined;
      const pageExtractMode: ExtractMode = extractMode === "text" ? "text" : "markdown";
      const maxChars = readPositiveIntegerParam(params, "maxChars");
      const maxCharsCap = resolveIntegerOption(
        executionFetch?.maxCharsCap,
        DEFAULT_FETCH_MAX_CHARS,
        { min: 100 },
      );
      const hostnameAllowlist = options?.hostnameAllowlistRef?.value;
      // The progress line is emitted only if the fetch is still pending after
      // the threshold; fast cache/network hits clear the timer before it fires.
      const clearProgressTimer = scheduleToolProgress(
        onUpdate,
        { text: WEB_FETCH_PROGRESS_TEXT, id: "web_fetch:fetching" },
        WEB_FETCH_PROGRESS_THRESHOLD_MS,
        { signal },
      );
      try {
        const fetchMaxChars = resolveIntegerOption(
          maxChars ?? executionFetch?.maxChars,
          DEFAULT_FETCH_MAX_CHARS,
          { min: 100, max: maxCharsCap },
        );
        const maxRedirects = resolveIntegerOption(
          executionFetch?.maxRedirects,
          DEFAULT_FETCH_MAX_REDIRECTS,
          { min: 0 },
        );
        const timeoutSeconds = resolveTimeoutSeconds(
          executionFetch?.timeoutSeconds,
          DEFAULT_TIMEOUT_SECONDS,
        );
        const cacheTtlMs = resolveCacheTtlMs(
          executionFetch?.cacheTtlMinutes,
          DEFAULT_CACHE_TTL_MINUTES,
        );
        const headers = resolveFetchHeaders(executionFetch);
        const useTrustedEnvProxy = executionFetch?.useTrustedEnvProxy === true;
        const ssrfPolicy = hostnameAllowlist
          ? { ...executionFetch?.ssrfPolicy, hostnameAllowlist }
          : executionFetch?.ssrfPolicy;
        const lookupFn = options?.lookupFn;
        const fetchOutput: PrivateTempFileOptions = {
          ...(options?.sandboxed
            ? { sandbox: { root: options.sandboxRoot, bridge: options.sandboxFsBridge } }
            : { owner: options?.spillOwner }),
          signal,
        };
        const fetchWebPayload = async (): Promise<Record<string, unknown>> => {
          const start = Date.now();
          async function fetchProviderPayload(
            urlToFetch: string,
          ): Promise<Record<string, unknown> | null> {
            // Fetch providers return extracted page text; an API body has no stand-in there.
            // Providers follow redirects outside the guard, where a host policy cannot see each hop.
            if (dataMode || ssrfPolicy?.blockedHostnames?.length || hostnameAllowlist?.length) {
              return null;
            }
            const tookMs = Date.now() - start;
            const providerFallback = await resolveProviderFallback();
            throwIfFetchAborted(signal);
            if (!providerFallback) {
              return null;
            }
            let rawPayload: unknown;
            try {
              rawPayload = await providerFallback.definition.execute(
                { url: urlToFetch, extractMode: pageExtractMode, maxChars: fetchMaxChars },
                { signal },
              );
            } catch (error) {
              // Cancellation wins over a provider failure arriving after the caller abandoned it.
              throwIfFetchAborted(signal);
              throw error;
            }
            throwIfFetchAborted(signal);
            const reportedFinalUrl = URL.parse(
              normalizeProviderFinalUrl(isRecord(rawPayload) ? rawPayload.finalUrl : undefined) ??
                "",
            );
            if (reportedFinalUrl) {
              assertHostnameAllowedWithPolicy(
                reportedFinalUrl.hostname,
                resolveSsrFPolicyForUrl(reportedFinalUrl, ssrfPolicy),
              );
            }
            return await buildWebFetchPayload({
              providerId: providerFallback.provider.id,
              payload: rawPayload,
              requestedUrl: url,
              extractMode,
              maxChars: fetchMaxChars,
              tookMs,
              output: fetchOutput,
            });
          }

          let directFetch: GuardedFetchResult;
          let finalUrl = url;
          try {
            const { fetchWithWebToolsNetworkGuard } = await loadWebGuardedFetch();
            directFetch = await fetchWithWebToolsNetworkGuard({
              url,
              maxRedirects,
              timeoutSeconds,
              signal,
              lookupFn,
              useEnvProxy: useTrustedEnvProxy,
              policy: ssrfPolicy,
              capture: headers ? { sensitiveRequestHeaderNames: Object.keys(headers) } : undefined,
              init: {
                // Preserve casing and order on the wire; operator headers are already collision-free.
                headers: {
                  Accept:
                    dataMode === "json"
                      ? "application/json, */*;q=0.1"
                      : dataMode === "raw"
                        ? "*/*"
                        : "text/markdown, text/html;q=0.9, */*;q=0.1",
                  "User-Agent": userAgent,
                  "Accept-Language": "en-US,en;q=0.9",
                  ...headers,
                },
              },
            });
            finalUrl = directFetch.finalUrl;
          } catch (error) {
            if (error instanceof SsrFBlockedError || signal?.aborted) {
              throw error;
            }
            const payload = await fetchProviderPayload(finalUrl);
            if (payload) {
              return payload;
            }
            const proxyStatus = proxyTunnelStatus(error);
            throw proxyStatus === undefined ? error : webFetchProxyError(proxyStatus);
          }

          const { response: res, release, signal: extractionSignal = signal } = directFetch;
          try {
            if (!res.ok) {
              throwIfFetchAborted(signal);
              const payload = await fetchProviderPayload(url);
              if (payload) {
                return payload;
              }
              const rawDetailResult = await readResponseText(res, {
                maxBytes: DEFAULT_ERROR_MAX_BYTES,
              });
              throwIfFetchAborted(signal);
              let detail = rawDetailResult.text;
              const contentType = res.headers.get("content-type");
              if (detail) {
                let errorText = detail;
                const contentTypeLower = normalizeOptionalLowercaseString(contentType);
                if (contentTypeLower?.includes("text/html") || looksLikeHtml(detail)) {
                  const rendered = htmlToMarkdown(detail, { extractMode: "text" });
                  errorText = rendered.title
                    ? `${rendered.title}\n${rendered.text}`
                    : rendered.text;
                }
                detail = truncateWebFetchText(errorText.trim(), DEFAULT_ERROR_MAX_CHARS).text;
              }
              const wrappedDetail = wrapWebFetchContent(
                detail || res.statusText,
                SITE_REFUSAL_STATUSES.has(res.status)
                  ? REFUSAL_DETAIL_MAX_CHARS
                  : DEFAULT_ERROR_MAX_CHARS,
              );
              throw webFetchHttpError(res.status, wrappedDetail.text);
            }

            const contentType = normalizeContentType(res.headers.get("content-type"));
            const extension =
              !contentType || contentType === "application/octet-stream"
                ? getFileExtension(finalUrl)
                : extensionForMime(contentType);
            if (extension && DOCUMENT_EXTENSIONS.has(extension)) {
              const payload = await fetchProviderPayload(url);
              if (payload) {
                return payload;
              }
              throw new Error(
                "Web fetch can't read this document without a service that extracts its text. " +
                  "Learn more: https://docs.openclaw.ai/tools/web-fetch#firecrawl-fallback",
              );
            }

            const bodyResult = await readResponseText(res, { maxBytes: maxResponseBytes });
            throwIfFetchAborted(signal);
            const body = bodyResult.text;
            const normalizedContentType =
              contentType ?? (looksLikeHtml(body) ? "text/html" : "application/octet-stream");
            if (dataMode) {
              return buildWebFetchDataPayload({
                mode: dataMode,
                requestedUrl: url,
                finalUrl,
                status: res.status,
                contentType: normalizedContentType,
                body,
                bodyTruncated: bodyResult.truncated,
                bytesRead: bodyResult.bytesRead,
                maxResponseBytes,
                tookMs: Date.now() - start,
              });
            }
            const responseTruncatedWarning = bodyResult.truncated
              ? `Response body incomplete after ${bodyResult.bytesRead} bytes.`
              : undefined;

            let title: string | undefined;
            let extractor = "raw";
            let text = body;
            if (normalizedContentType === "text/markdown") {
              extractor = "cf-markdown";
              if (pageExtractMode === "text") {
                text = markdownToText(body);
              }
            } else if (["text/html", "application/xhtml+xml"].includes(normalizedContentType)) {
              if (!readabilityEnabled) {
                const payload = await fetchProviderPayload(finalUrl);
                if (payload) {
                  return payload;
                }
                throw new Error(
                  "Web fetch extraction failed: Readability disabled and no fetch provider is available.",
                );
              }
              let extracted = await extractReadableContent({
                html: body,
                url: finalUrl,
                extractMode: pageExtractMode,
                config,
                signal: extractionSignal,
              });
              if (!extracted?.text) {
                let payload: Record<string, unknown> | null = null;
                try {
                  payload = await fetchProviderPayload(finalUrl);
                } catch {
                  throwIfFetchAborted(signal);
                }
                if (payload) {
                  return payload;
                }
                const basic = await extractBasicHtmlContent({
                  html: body,
                  extractMode: pageExtractMode,
                });
                if (!basic?.text) {
                  const providerLabel =
                    (await resolveProviderFallback())?.provider.label ?? "provider fallback";
                  throw new Error(
                    `Web fetch extraction failed: Readability, ${providerLabel}, and basic HTML cleanup returned no content.`,
                  );
                }
                extracted = { ...basic, extractor: "raw-html" };
              }
              ({ text, title, extractor } = extracted);
            } else if (
              normalizedContentType === "application/json" ||
              normalizedContentType.endsWith("+json")
            ) {
              // Structured +json subtypes are single JSON documents; sequence formats are not.
              try {
                // Keep pretty-printing without rounding or normalizing numeric source tokens.
                // Numeric reviver calls always include source context on supported runtimes.
                text = JSON.stringify(
                  JSON.parse(body, (_key, value: unknown, context?: { source: string }) =>
                    typeof value === "number" ? JSON.rawJSON(context!.source) : value,
                  ),
                  null,
                  2,
                );
                extractor = "json";
              } catch {
                text = body;
                extractor = "raw";
              }
            }

            return await buildWebFetchPayload({
              payload: {
                finalUrl,
                status: res.status,
                contentType: normalizedContentType,
                title,
                extractor,
                text,
                warning: responseTruncatedWarning,
                truncated: bodyResult.truncated,
              },
              requestedUrl: url,
              extractMode,
              maxChars: fetchMaxChars,
              tookMs: Date.now() - start,
              output: fetchOutput,
            });
          } finally {
            if (!res.bodyUsed) {
              // Fallbacks and provider failures can abandon the upstream stream. Cancel
              // without awaiting so a stalled cancellation cannot block guard release.
              void res.body?.cancel().catch(() => undefined);
            }
            await release();
          }
        };
        const runWebFetch = async (): Promise<Record<string, unknown>> => {
          throwIfFetchAborted(signal);
          const parsedUrl = URL.parse(url);
          if (!parsedUrl || !["http:", "https:"].includes(parsedUrl.protocol)) {
            throw new Error("Invalid URL: must be http or https");
          }
          if (dataMode) {
            // API answers go stale fast, and whole parsed bodies would pin up to
            // maxResponseBytes per entry in the shared cache.
            const payload = await fetchWebPayload();
            throwIfFetchAborted(signal);
            return payload;
          }
          // Routing headers partition the process-wide cache without retaining their secrets.
          const headersCacheKey = headers
            ? sha256Hex(JSON.stringify(Object.entries(headers)))
            : undefined;
          // Append the operator header set after the existing cache discriminators so
          // requests without custom headers keep their current cache key.
          const cacheDiscriminators = [
            cacheScope ? `sandbox:${cacheScope}` : "",
            `user-agent:${sha256Hex(userAgent)}`,
            providerCacheKey ? `provider:${providerCacheKey}` : "",
            ssrfPolicy ? `ssrf-policy:${sha256Hex(JSON.stringify(ssrfPolicy))}` : "",
            useTrustedEnvProxy ? "trusted-env-proxy" : "",
            headersCacheKey ? `headers:${headersCacheKey}` : "",
          ].filter(Boolean);
          const cacheKey = normalizeCacheKey(
            [
              `fetch:${parsedUrl.href}:${extractMode}:${fetchMaxChars}:${maxResponseBytes}`,
              ...cacheDiscriminators,
            ].join(":"),
          );
          const cached = readCache(FETCH_CACHE, cacheKey, cacheTtlMs);
          if (cached) {
            const spill = cached.value.spill;
            const sandbox = fetchOutput.sandbox;
            const available =
              !sandbox ||
              !isRecord(spill) ||
              typeof spill.path !== "string" ||
              (
                await sandbox.bridge?.stat({
                  filePath: spill.path,
                  cwd: sandbox.root,
                  expectedPolicyPath: spill.path,
                  signal,
                })
              )?.type === "file";
            throwIfFetchAborted(signal);
            if (available) {
              return { ...cached.value, cached: true };
            }
          }

          // Preserve the direct fetch's rejection; replacing it with signal.reason would
          // discard the transport's own error detail.
          const payload = await fetchWebPayload();
          // Publish only after guard release: cancellation or cleanup failure must not
          // leave a successful cache entry for a call that never returned its content.
          throwIfFetchAborted(signal);
          // Retry a failed sandbox save on the next call; never cache an unavailable spill.
          if (!fetchOutput.sandbox || !payload.truncated || payload.spill) {
            writeCache(FETCH_CACHE, cacheKey, payload, cacheTtlMs);
          }
          return payload;
        };
        const result = await runWebFetch();
        return dataMode
          ? await buildWebFetchDataResult(result, fetchMaxChars, fetchOutput)
          : jsonResult(result);
      } finally {
        clearProgressTimer();
      }
    },
  };
  return setToolTerminalPresentation(tool, (_params, result) =>
    formatWebFetchTerminalPresentation(result),
  );
}
