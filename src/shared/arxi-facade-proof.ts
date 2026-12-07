import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import http from "node:http";
import { createOAuthRefreshError } from "./oauth-refresh-outcome.js";

const ARXI_ADMISSION_SOCKET = "/run/arxi/google-admission/google-admission.sock";
const ARXI_FACADE_PROOF_MARKER = "/opt/arxi/arxi-channel/capabilities/facade-proof-v1.json";
const ARXI_FACADE_PROOF_HEADER = "x-arxi-facade-proof";
const ATTEMPTS = 2;

/**
 * Arxi's host facade answers a gateway-only route (such as a subscription token
 * refresh) only with a short-lived proof that arxi-guest issues to the Gateway
 * process itself, bound to the route and the exact body. A shell the agent
 * starts cannot get one. An Owner build that declares facade proofs makes the
 * host require them from wake, so there a missing proof stops the request
 * before it is sent and the refresh is retried later with the login kept; an
 * older build without the declaration sends the request bare.
 */
export async function arxiFacadeProofHeaders(
  url: string,
  body: string,
  options: { signal?: AbortSignal; socketPath?: string; markerPath?: string } = {},
): Promise<Record<string, string>> {
  const payload = JSON.stringify({
    path: new URL(url).pathname,
    digest: createHash("sha256").update(body).digest("hex"),
  });
  for (let attempt = 0; attempt < ATTEMPTS && !options.signal?.aborted; attempt += 1) {
    const proof = await requestProof(payload, options);
    if (proof) {
      return { [ARXI_FACADE_PROOF_HEADER]: proof };
    }
  }
  if (!existsSync(options.markerPath ?? ARXI_FACADE_PROOF_MARKER)) {
    return {};
  }
  throw createOAuthRefreshError("Arxi facade proof unavailable; the refresh is retried later.", {
    version: 1,
    phase: "before-dispatch",
    outcome: "not-attempted",
    recovery: { kind: "later", evidence: "dispatch-not-started" },
  });
}

function requestProof(
  payload: string,
  options: { signal?: AbortSignal; socketPath?: string },
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const request = http.request(
      {
        socketPath: options.socketPath ?? ARXI_ADMISSION_SOCKET,
        path: "/v1/facade-call",
        method: "POST",
        signal: options.signal,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 8192) {
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", () => resolve(undefined));
        response.on("close", () => resolve(undefined));
        response.on("end", () => {
          try {
            const answer = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              facadeProof?: unknown;
            };
            const proof = answer.facadeProof;
            resolve(response.statusCode === 200 && typeof proof === "string" ? proof : undefined);
          } catch {
            resolve(undefined);
          }
        });
      },
    );
    request.setTimeout(5_000, () => request.destroy());
    request.on("error", () => resolve(undefined));
    request.end(payload);
  });
}
