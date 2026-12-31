import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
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

function installMediaAdapter(
  sendMedia: NonNullable<ChannelOutboundAdapter["sendMedia"]>,
  sendText: NonNullable<ChannelOutboundAdapter["sendText"]> = async () => ({
    channel: "matrix",
    messageId: "t",
  }),
): void {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "matrix",
        source: "test",
        plugin: createOutboundTestPlugin({
          id: "matrix",
          outbound: {
            deliveryMode: "direct",
            sendText,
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
  const bytes = createSolidPngBuffer(4096, 16, { r: 40, g: 90, b: 180 });
  const send = (payloads: ReplyPayload[], skipQueue = false) =>
    deliverOutboundPayloads({
      cfg: {},
      channel: "matrix",
      to,
      payloads,
      forceDocument: true,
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
    source = path.join(sourceDir, "generated.png");
    await fs.writeFile(source, bytes);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("replays the original MEDIA image as a document after the source is deleted", async () => {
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

    await fs.rm(source, { force: true });
    await expect(fs.readFile(source)).rejects.toThrow();

    const recovered: { mediaUrl: string; bytes: Buffer; forceDocument?: boolean }[] = [];
    installMediaAdapter(async (ctx) => {
      const mediaUrl = ctx.mediaUrl ?? "";
      recovered.push({
        mediaUrl,
        bytes: await fs.readFile(mediaUrl),
        forceDocument: ctx.forceDocument,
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

    expect(recovered).toEqual([{ mediaUrl: spoolPaths[0], bytes, forceDocument: true }]);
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

  it("keeps the same reminder through repeated recovery deferrals without consuming attempts", async () => {
    const { deliverOutboundPayloadsInternal } = await import("./deliver.js");
    const delivered: Buffer[] = [];
    let quiet = true;
    let retryAtMs = Date.now() + 60_000;
    let visits = 0;
    installMediaAdapter(async (ctx) => {
      visits++;
      expect(ctx.nativeDeliveryPurpose).toBe("exact_reminder");
      expect(ctx.forceDocument).toBe(true);
      if (quiet) {
        return { outcome: "deferred", channel: "matrix", messageId: "", retryAtMs };
      }
      await ctx.onPlatformSendDispatch?.();
      delivered.push(await fs.readFile(ctx.mediaUrl ?? ""));
      return { channel: "matrix", messageId: "once" };
    });
    await deliverOutboundPayloadsInternal({
      cfg: {},
      channel: "matrix",
      to,
      payloads: [{ text: `reminder\nMEDIA:${source}` }],
      nativeDeliveryPurpose: "exact_reminder",
      forceDocument: true,
      queuePolicy: "required",
      mediaAccess: { localRoots: [sourceDir] },
    });
    await fs.rm(source);
    const [first] = await loadPendingDeliveries(tmpDir);
    const id = expectDefined(first, "queued reminder").id;
    const drain = () =>
      drainPendingDeliveriesCore({
        drainKey: "repeated-deferral",
        logLabel: "repeat deferral",
        cfg: {},
        log: createRecoveryLog(),
        stateDir: tmpDir,
        deliver: deliverOutboundPayloadsInternal,
        selectEntry: () => ({ match: true, bypassBackoff: false }),
      });
    const makeDue = () =>
      setQueuedEntryState(tmpDir, id, {
        retryCount: 0,
        availableAt: Date.now() - 1,
        deferredUntilMs: Date.now() - 1,
      });
    // More extensions than the normal failure budget. Only move persisted
    // deadlines, since the SQLite worker has its own clock.
    for (let i = 0; i < 7; i++) {
      makeDue();
      retryAtMs += 60_000;
      await drain();
      expect(await loadPendingDeliveries(tmpDir)).toMatchObject([
        {
          id,
          retryCount: 0,
          attemptCount: 0,
          availableAt: retryAtMs,
          deferredUntilMs: retryAtMs,
          preparedBatch: first?.preparedBatch,
        },
      ]);
      await drain();
      expect(visits).toBe(i + 2);
      expect(delivered).toEqual([]);
    }
    quiet = false;
    makeDue();
    await drain();
    await drain();
    expect(delivered).toEqual([bytes]);
    expect(await loadPendingDeliveries(tmpDir)).toEqual([]);
  });

  it("rechecks quiet hours on text recovery and rejects a deferral after dispatch", async () => {
    const { deliverOutboundPayloadsInternal } = await import("./deliver.js");
    let retryAtMs = Date.now() + 60_000;
    let dispatches = 0;
    let dispatch = false;
    installMediaAdapter(
      async () => {
        throw new Error("unexpected media");
      },
      async (ctx) => {
        expect(ctx.nativeDeliveryPurpose).toBe("cron_failure_alert");
        if (dispatch) {
          await ctx.onPlatformSendDispatch?.();
          dispatches++;
        }
        return { outcome: "deferred", channel: "matrix", messageId: "", retryAtMs };
      },
    );
    await deliverOutboundPayloadsInternal({
      cfg: {},
      channel: "matrix",
      to,
      payloads: [{ text: "task failed" }],
      nativeDeliveryPurpose: "cron_failure_alert",
      queuePolicy: "required",
    });
    const [first] = await loadPendingDeliveries(tmpDir);
    const id = expectDefined(first, "queued alert").id;
    const log = createRecoveryLog();
    const retry = async () => {
      setQueuedEntryState(tmpDir, id, {
        retryCount: 0,
        availableAt: Date.now() - 1,
        deferredUntilMs: Date.now() - 1,
      });
      retryAtMs += 60_000;
      await drainPendingDeliveriesCore({
        drainKey: "text-deferral",
        logLabel: "text deferral",
        cfg: {},
        log,
        stateDir: tmpDir,
        deliver: deliverOutboundPayloadsInternal,
        selectEntry: () => ({ match: true, bypassBackoff: false }),
      });
    };
    await retry();
    expect(await loadPendingDeliveries(tmpDir)).toMatchObject([
      { id, attemptCount: 0, retryCount: 0, deferredUntilMs: retryAtMs },
    ]);
    expect(log.warn).not.toHaveBeenCalled();
    dispatch = true;
    await retry();
    expect(dispatches).toBe(1);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("after platform dispatch began"));
    const [after] = await loadPendingDeliveries(tmpDir);
    expect(after).not.toHaveProperty("deferredUntilMs");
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
