// Request rewriting for guarded-fetch redirects: method, body and authorization carry-over.
import { normalizeRequestInitHeadersForFetch } from "../fetch-headers.js";
import {
  dropBodyHeaders,
  retainSafeHeadersForCrossOriginRedirect as retainSafeRedirectHeaders,
} from "./redirect-headers.js";
import { matchesHostnameAllowlist } from "./ssrf.js";

export function retainSafeHeadersForCrossOriginRedirect(
  init?: RequestInit,
): RequestInit | undefined {
  if (!init?.headers) {
    return init;
  }
  return { ...init, headers: retainSafeRedirectHeaders(init.headers) };
}

export function resolveRetainedAuthorizationForRedirect(params: {
  init?: RequestInit;
  nextUrl: URL;
  hostnameAllowlist?: string[];
}): string | undefined {
  const init = params.init;
  if (!init?.headers || !params.hostnameAllowlist?.length) {
    return undefined;
  }
  if (params.nextUrl.protocol !== "https:") {
    return undefined;
  }
  if (
    !params.hostnameAllowlist.includes("*") &&
    !matchesHostnameAllowlist(params.nextUrl.hostname, params.hostnameAllowlist)
  ) {
    return undefined;
  }
  const normalizedInit = normalizeRequestInitHeadersForFetch(init);
  if (!normalizedInit?.headers) {
    return undefined;
  }
  return new Headers(normalizedInit.headers).get("authorization") ?? undefined;
}

export function rewriteRedirectInit(params: {
  init?: RequestInit;
  status: number;
  crossOrigin: boolean;
  allowUnsafeReplay: boolean;
}): RequestInit | undefined {
  const { init, status } = params;
  if (!init) {
    return init;
  }

  const currentMethod = init.method?.toUpperCase() ?? "GET";
  const shouldForceGet =
    status === 303
      ? currentMethod !== "GET" && currentMethod !== "HEAD"
      : (status === 301 || status === 302) && currentMethod === "POST";

  const shouldDropUnsafeBody =
    params.crossOrigin &&
    !params.allowUnsafeReplay &&
    currentMethod !== "GET" &&
    currentMethod !== "HEAD";
  if (!shouldForceGet && !shouldDropUnsafeBody) {
    return init;
  }

  return {
    ...init,
    ...(shouldForceGet ? { method: "GET" } : {}),
    body: undefined,
    headers: dropBodyHeaders(init.headers),
  };
}

export { restoreRedirectAuthorization } from "./redirect-headers.js";
