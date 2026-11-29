import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.adapters.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { PlatformMessageNotDispatchedError } from "./deliver-types.js";
import { collectEntrySpoolPaths } from "./delivery-queue-media-spool.js";
import { drainPendingDeliveriesCore } from "./delivery-queue-recovery.js";
import {
  loadPendingDeliveries,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
  setQueuedEntryState,
} from "./delivery-queue.test-helpers.js";
import { acceptedPreparedOutboundEntries } from "./prepared-batch.js";

let deliverOutboundPayloads: typeof import("./deliver.js").deliverOutboundPayloads;

function installMediaAdapter(sendMedia: NonNullable<ChannelOutboundAdapter["sendMedia"]>): void {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "matrix",
        source: "test",
        plugin: createOutboundTestPlugin({
          id: "matrix",
          outbound: {
            deliveryMode: "direct",
            sendText: async () => ({ channel: "matrix", messageId: "t" }),
            sendMedia,
          },
        }),
      },
    ]),
  );
}

describe("delivery-queue MEDIA-directive durability (end-to-end)", () => {
  const fixtures = installDeliveryQueueTmpDirHooks();
  let tmpDir: string;
  let sourceDir: string;
  let source: string;
  let spoolRoot: string;
  const to = "!room:example";
  const bytes = Buffer.from("durable media directive proof payload\n", "utf8");
  const send = (payloads: ReplyPayload[], skipQueue = false) =>
    deliverOutboundPayloads({
      cfg: {},
      channel: "matrix",
      to,
      payloads,
      ...(skipQueue ? { skipQueue: true } : { queuePolicy: "required" }),
      mediaAccess: { localRoots: [sourceDir] },
    });
  async function expectNoSpool() {
    expect(await loadPendingDeliveries(tmpDir)).toHaveLength(0);
    await expect(fs.readdir(spoolRoot)).rejects.toThrow();
  }

  beforeAll(async () => {
    ({ deliverOutboundPayloads } = await import("./deliver.js"));
  });

  beforeEach(async () => {
    tmpDir = fixtures.tmpDir();
    process.env.OPENCLAW_STATE_DIR = tmpDir;
    spoolRoot = path.join(tmpDir, "delivery-queue-media");
    sourceDir = await fs.realpath(await fs.mkdtemp(path.join(tmpDir, "src-")));
    source = path.join(sourceDir, "generated.txt");
    await fs.writeFile(source, bytes);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("replays MEDIA-directive local media from a queue-owned copy after the source is deleted", async () => {
    const payloads: ReplyPayload[] = [{ text: `caption\nMEDIA:${source}` }];
    const inputSnapshot = structuredClone(payloads);

    const liveMediaPaths: string[] = [];
    installMediaAdapter(async (ctx) => {
      liveMediaPaths.push(ctx.mediaUrl ?? "");
      throw new PlatformMessageNotDispatchedError("forced not-dispatched (test)", {
        cause: new Error("test"),
      });
    });

    await expect(send(payloads)).rejects.toThrow("forced not-dispatched");
    expect(liveMediaPaths).toEqual([source]);
    expect(payloads).toEqual(inputSnapshot);

    const [entry] = await loadPendingDeliveries(tmpDir);
    expect(entry).toBeDefined();
    const queuedPayloads = entry
      ? acceptedPreparedOutboundEntries(entry.preparedBatch).map((prepared) => prepared.payload)
      : [];
    const spoolPaths = [...new Set(collectEntrySpoolPaths(queuedPayloads, tmpDir))];
    expect(spoolPaths).toHaveLength(1);
    expect(path.dirname(spoolPaths[0] ?? "")).toBe(spoolRoot);
    expect(queuedPayloads[0]?.text).toBe("caption");
    expect(await fs.readFile(spoolPaths[0] ?? "")).toEqual(bytes);

    await fs.rm(source, { force: true });
    await expect(fs.readFile(source)).rejects.toThrow();

    const recovered: { mediaUrl: string; bytes: string }[] = [];
    installMediaAdapter(async (ctx) => {
      const mediaUrl = ctx.mediaUrl ?? "";
      recovered.push({
        mediaUrl,
        bytes: (await fs.readFile(mediaUrl)).toString("hex"),
      });
      return { channel: "matrix", messageId: "recovered" };
    });
    await drainPendingDeliveriesCore({
      drainKey: "media-directive-test",
      logLabel: "media-directive drain",
      cfg: {},
      log: createRecoveryLog(),
      stateDir: tmpDir,
      deliver: deliverOutboundPayloads,
      selectEntry: (e) => ({ match: e.channel === "matrix", bypassBackoff: true }),
    });

    expect(recovered).toEqual([{ mediaUrl: spoolPaths[0], bytes: bytes.toString("hex") }]);
    expect(await loadPendingDeliveries(tmpDir)).toHaveLength(0);
  });

  it("retains deferred media through restart and sends the same spool after its deadline", async () => {
    // Producer leases run in a SQLite worker with real time. Move persisted
    // deadlines across that clock instead of faking time in only this realm.
    const retryAtMs = Date.now() + 60_000;
    installMediaAdapter(async () => ({
      outcome: "deferred",
      channel: "matrix",
      messageId: "",
      retryAtMs,
    }));

    await expect(send([{ text: `quiet caption\nMEDIA:${source}` }])).resolves.toEqual([]);

    const [deferred] = await loadPendingDeliveries(tmpDir);
    expect(deferred).toMatchObject({
      retryCount: 0,
      attemptCount: 0,
      availableAt: retryAtMs,
      deferredUntilMs: retryAtMs,
    });
    const queuedPayloads = deferred
      ? acceptedPreparedOutboundEntries(deferred.preparedBatch).map((entry) => entry.payload)
      : [];
    const [spoolPath] = [...new Set(collectEntrySpoolPaths(queuedPayloads, tmpDir))];
    expect(await fs.readFile(spoolPath ?? "")).toEqual(bytes);
    await fs.rm(source, { force: true });

    const recovered: { mediaUrl: string; fromSpool: boolean; bytes: string }[] = [];
    installMediaAdapter(async (ctx) => {
      const mediaUrl = ctx.mediaUrl ?? "";
      recovered.push({
        mediaUrl,
        fromSpool: path.dirname(mediaUrl) === spoolRoot,
        bytes: (await fs.readFile(mediaUrl)).toString("hex"),
      });
      if (recovered.length <= 1) {
        throw new PlatformMessageNotDispatchedError("post-deferral retry failed before dispatch", {
          cause: new Error("test"),
        });
      }
      return { channel: "matrix", messageId: "recovered" };
    });
    const deliver = vi.fn(deliverOutboundPayloads);
    const drain = () =>
      drainPendingDeliveriesCore({
        drainKey: "deferred-media-test",
        logLabel: "deferred media drain",
        cfg: {},
        log: createRecoveryLog(),
        stateDir: tmpDir,
        deliver,
        selectEntry: () => ({ match: true, bypassBackoff: false }),
      });

    await drain();
    expect(recovered).toEqual([]);
    expect(await fs.readFile(spoolPath ?? "")).toEqual(bytes);

    setQueuedEntryState(tmpDir, expectDefined(deferred, "deferred delivery").id, {
      retryCount: 0,
      availableAt: Date.now() - 1,
      deferredUntilMs: Date.now() - 1,
    });
    await drain();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ fromSpool: true, bytes: bytes.toString("hex") });
    const [failedAfterDue] = await loadPendingDeliveries(tmpDir);
    expect(failedAfterDue).not.toHaveProperty("deferredUntilMs");
    expect(failedAfterDue).not.toHaveProperty("availableAt");
    expect(await fs.readFile(spoolPath ?? "")).toEqual(bytes);

    await drain();
    expect(recovered).toHaveLength(1);
    setQueuedEntryState(tmpDir, expectDefined(failedAfterDue, "retryable delivery").id, {
      retryCount: 1,
      lastAttemptAt: Date.now() - 5_001,
    });
    await drain();
    expect(recovered).toHaveLength(2);
    expect(recovered[1]).toMatchObject({ fromSpool: true, bytes: bytes.toString("hex") });
    expect(await loadPendingDeliveries(tmpDir)).toEqual([]);
    await expect(fs.readFile(spoolPath ?? "")).rejects.toThrow();
  });

  it("fails a required send closed for sensitive directive media (no row, no spool)", async () => {
    installMediaAdapter(async () => {
      throw new PlatformMessageNotDispatchedError("forced not-dispatched (test)", {
        cause: new Error("test"),
      });
    });
    await expect(send([{ text: `MEDIA:${source}`, sensitiveMedia: true }])).rejects.toThrow(
      /cannot be persisted|unsupported/i,
    );

    await expectNoSpool();
  });

  it("does not spool directive media when the queue is skipped", async () => {
    const liveMediaPaths: string[] = [];
    installMediaAdapter(async (ctx) => {
      liveMediaPaths.push(ctx.mediaUrl ?? "");
      return { channel: "matrix", messageId: "sent" };
    });

    await send([{ text: `MEDIA:${source}` }], true);
    expect(liveMediaPaths).toEqual([source]);
    await expectNoSpool();
  });
});
