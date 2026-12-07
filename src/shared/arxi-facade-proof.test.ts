import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { arxiFacadeProofHeaders } from "./arxi-facade-proof.js";
import { isRecoverableOAuthRefreshFailure } from "./oauth-refresh-outcome.js";

describe("arxiFacadeProofHeaders", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
  });

  async function admission(answer: (body: string) => { status: number; body: string }) {
    const dir = await mkdtemp(join(tmpdir(), "arxi-admission-"));
    const socketPath = join(dir, "admission.sock");
    const asked: Array<{ path?: string; body: string }> = [];
    const server = http.createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) {
        body += String(chunk);
      }
      asked.push({ path: request.url, body });
      const reply = answer(body);
      response.writeHead(reply.status, { "content-type": "application/json" }).end(reply.body);
    });
    server.listen(socketPath);
    await once(server, "listening");
    cleanups.push(async () => {
      server.close();
      await rm(dir, { recursive: true, force: true });
    });
    return { socketPath, asked };
  }

  it("asks arxi-guest for a proof bound to the route and exact body", async () => {
    const { socketPath, asked } = await admission(() => ({
      status: 200,
      body: '{"facadeProof":"claims.sig"}',
    }));
    const body = "grant_type=refresh_token&refresh_token=arxi-host-refresh-v1";
    const url = "http://127.0.0.1:18080/openai/oauth/token";
    const headers = await arxiFacadeProofHeaders(url, body, { socketPath });
    expect(headers).toEqual({ "x-arxi-facade-proof": "claims.sig" });
    expect(asked).toEqual([
      {
        path: "/v1/facade-call",
        body: JSON.stringify({
          path: "/openai/oauth/token",
          digest: createHash("sha256").update(body).digest("hex"),
        }),
      },
    ]);
  });

  it("sends the request bare from an Owner build that does not declare facade proofs", async () => {
    const { socketPath } = await admission(() => ({ status: 403, body: "request denied" }));
    const markerPath = join(tmpdir(), "arxi-facade-proof-marker-missing.json");
    await expect(
      arxiFacadeProofHeaders("http://127.0.0.1:18080/anthropic/oauth/token", "{}", {
        socketPath,
        markerPath,
      }),
    ).resolves.toEqual({});
    await expect(
      arxiFacadeProofHeaders("http://127.0.0.1:18080/anthropic/oauth/token", "{}", {
        socketPath: join(tmpdir(), "arxi-admission-missing.sock"),
        markerPath,
      }),
    ).resolves.toEqual({});
  });

  it("keeps the login for a later try when a declaring build cannot get a proof", async () => {
    const { socketPath, asked } = await admission(() => ({
      status: 503,
      body: "unavailable",
    }));
    const dir = await mkdtemp(join(tmpdir(), "arxi-marker-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const markerPath = join(dir, "facade-proof-v1.json");
    await writeFile(markerPath, "{}");
    for (const options of [
      { socketPath, markerPath },
      { socketPath: join(dir, "missing.sock"), markerPath },
    ]) {
      const error: unknown = await arxiFacadeProofHeaders(
        "http://127.0.0.1:18080/openai/oauth/token",
        "grant_type=refresh_token",
        options,
      ).catch((cause: unknown) => cause);
      expect(error).toMatchObject({
        oauthRefreshOutcome: { phase: "before-dispatch", outcome: "not-attempted" },
      });
      expect(isRecoverableOAuthRefreshFailure(error)).toBe(true);
    }
    expect(asked).toHaveLength(2);
  });
});
