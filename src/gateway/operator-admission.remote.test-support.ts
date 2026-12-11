import { randomUUID } from "node:crypto";
import { assert, expect } from "vitest";
import { buildDeviceAuthPayloadV3 } from "../../packages/gateway-client/src/device-auth.js";
import type { ConnectParams } from "../../packages/gateway-protocol/src/schema/frames.js";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import {
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
  type DeviceIdentity,
} from "../infra/device-identity.js";
import type { GatewayControlUiIngressV2 } from "../plugins/gateway-ingress.types.js";
import { WRITER, type LiveAdmissionProducer } from "./operator-admission.contracts.test-support.js";
import { prepareAdmissionOperator } from "./operator-admission.credentials.test-support.js";
import type { AdmissionFixture } from "./operator-admission.table.test-support.js";
import { getGatewayControlUiIngressHost } from "./remote-control-ui-ingress-host.js";

const CLIENT = {
  id: "openclaw-control-ui",
  version: "dev",
  platform: "browser",
  mode: "webchat",
} as const;
let connectionSequence = 0;

type IngressFrame = {
  type: string;
  id?: string;
  event?: string;
  ok?: boolean;
  payload?: {
    nonce?: string;
    auth?: { method: string; role: string; scopes: string[]; deviceToken?: string };
  };
  error?: { code: string; message: string };
};

type Peer = {
  send(frame: unknown): Promise<void>;
  read(): Promise<IngressFrame>;
  close(): Promise<void>;
};

type ConnectOptions = {
  identity?: DeviceIdentity;
  auth?: { token?: string; password?: string; deviceToken?: string; bootstrapToken?: string };
  role?: string;
  scopes?: string[];
  owner?: boolean;
  profileId?: string;
  caps?: string[];
  tamperSignature?: boolean;
};

async function request(peer: Peer, method: string, params: unknown): Promise<IngressFrame> {
  await peer.send({ type: "req", id: method, method, params });
  for (;;) {
    const frame = await peer.read();
    if (frame.type === "res" && frame.id === method) {
      return frame;
    }
  }
}

async function connect(peer: Peer, options: ConnectOptions): Promise<IngressFrame> {
  const challenge = await peer.read();
  expect(challenge.event).toBe("connect.challenge");
  const nonce = challenge.payload?.nonce;
  if (!nonce) {
    throw new Error("Missing device challenge nonce");
  }
  const client = {
    ...(options.owner ? { ...CLIENT, id: "cli", mode: "cli" } : CLIENT),
    instanceId: `ingress-browser-${++connectionSequence}`,
  };
  const role = options.role ?? "operator";
  const signedAt = Date.now();
  const identity = options.identity;
  let device: ConnectParams["device"];
  if (identity) {
    const payload = buildDeviceAuthPayloadV3({
      deviceId: identity.deviceId,
      clientId: client.id,
      clientMode: client.mode,
      platform: client.platform,
      role,
      scopes: options.scopes ?? [],
      signedAtMs: signedAt,
      token:
        options.auth?.deviceToken ?? options.auth?.bootstrapToken ?? options.auth?.token ?? null,
      nonce,
    });
    device = {
      id: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      signature: signDevicePayload(
        identity.privateKeyPem,
        options.tamperSignature ? `${payload}-tampered` : payload,
      ),
      signedAt,
      nonce,
    };
  }
  const hello = await request(peer, "connect", {
    minProtocol: PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    client,
    role,
    scopes: options.scopes,
    auth: options.auth,
    caps: options.caps,
    ...(device ? { device } : {}),
  });
  if (hello.ok && !options.owner) {
    expect(hello).toHaveProperty(
      "payload.snapshot.presence",
      expect.arrayContaining([
        expect.objectContaining({
          instanceId: client.instanceId,
          user: expect.objectContaining({ id: options.profileId ?? "gateway-owner" }),
        }),
      ]),
    );
  }
  return hello;
}

function expectHello(frame: IngressFrame, method: string, scopes: readonly string[]): void {
  expect(frame).toMatchObject({
    ok: true,
    payload: { type: "hello-ok", auth: { method, role: "operator", scopes } },
  });
  expect(frame.payload?.auth).not.toHaveProperty("deviceToken");
  expect(frame.payload?.auth).not.toHaveProperty("bootstrapToken");
}

export async function prepareRemoteIngressProducer(
  fixture: AdmissionFixture,
): Promise<LiveAdmissionProducer> {
  const c = fixture.current;
  assert(c && fixture.kernel);
  assert(fixture.config.gateway?.auth?.mode === "token", "Remote rotation uses the token pool");
  // Same host-issued owner consent as direct ingress, but exercise the real remote WS adapter.
  const binding = await prepareAdmissionOperator(fixture, c, {
    credential: "principal",
    scopes: WRITER,
  });
  assert("openControlUi" in binding);
  const host = getGatewayControlUiIngressHost(fixture.kernel.resolvePluginGatewayContext);
  assert(host);
  let ingress: GatewayControlUiIngressV2 | undefined;
  let peer: Peer | undefined;
  const release = () =>
    runQaGatewayFixture(
      async () => {
        await peer?.close();
      },
      () => ingress?.close(),
      () => binding.close(),
    );
  try {
    const publicOrigin = "https://remote-admission.example.test";
    ingress = await binding.openControlUi({
      publicOrigin,
      sandboxOrigin: "https://sandbox.remote-admission.example.test",
      frameAncestors: ["https://host.example.test"],
    });
    const { socket } = await ingress.openWebSocket({
      pathAndQuery: host.controlUiBasePath || "/",
      origin: publicOrigin,
      protocols: [],
      signal: c.service.signal,
    });
    const messages = socket.messages[Symbol.asyncIterator]();
    const operator: Peer = {
      send: (frame) => socket.send({ kind: "text", text: JSON.stringify(frame) }),
      read: async () => {
        const frame = await c.wait(messages.next());
        assert(!frame.done && frame.value.kind === "text", "Expected a Gateway JSON frame");
        return JSON.parse(frame.value.text) as IngressFrame;
      },
      close: async () => {
        socket.close();
        await socket.closed;
        await messages.return?.();
      },
    };
    peer = operator;
    expectHello(
      await c.wait(connect(operator, { identity: c.identity, scopes: WRITER })),
      "remote-ingress",
      WRITER,
    );
    const rpc = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      const response = await c.wait(request(operator, method, params));
      assert(response.ok, response.error?.message ?? `Remote ${method} failed`);
      return response.payload as T;
    };
    const self = await rpc<{ profile: { id: string } }>("users.self", {});
    await fixture.setSessionOwner(self.profile.id);
    return {
      send: (params) => rpc<{ runId: string }>("chat.send", params),
      revoke: async () => {
        // Rotate exactly the shared credential owner. Consent, profile and device
        // still authorize this remote-ingress connection and its accepted input.
        const rotated = structuredClone(fixture.config);
        assert(rotated.gateway?.auth?.mode === "token");
        rotated.gateway.auth.token = randomUUID();
        await fixture.publish(rotated, c.signal);
      },
      release,
    };
  } catch (error) {
    return await runQaGatewayFixture(async (): Promise<never> => {
      throw error;
    }, release);
  }
}
