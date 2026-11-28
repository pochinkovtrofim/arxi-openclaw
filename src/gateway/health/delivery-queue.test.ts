import { afterAll, beforeEach, expect, it, vi } from "vitest";
import * as ingressHealth from "../../channels/message/ingress-queue-health.js";
import * as deliveryQueueState from "../../infra/delivery-queue-sqlite.js";
import { buildDeliveryQueueHealthSummary } from "./delivery-queue.js";
import { createTelegramIngressPressure } from "./delivery-queue.test-support.js";

const countOutbound = vi.fn();
const inspectOutbound = vi.fn();
const countIngress = vi.fn();

vi.spyOn(deliveryQueueState, "countFailedDeliveryQueueEntries").mockImplementation(() =>
  countOutbound(),
);
vi.spyOn(deliveryQueueState, "inspectPendingDeliveryQueueDeferrals").mockImplementation(() =>
  inspectOutbound(),
);
vi.spyOn(ingressHealth, "countChannelIngressQueueHealth").mockImplementation(() => countIngress());
afterAll(() => vi.restoreAllMocks());
const outboundFailed = [{ queueName: "outbound", count: 2, oldestFailedAt: 1_000 }];
const ingressFailed = [
  { channelId: "telegram", accountId: "ops", count: 1, oldestFailedAt: 2_000 },
];
const ingressPressure = createTelegramIngressPressure();
const outboundInventory = { complete: true, pendingCount: 0, futureDeferredCount: 0 } as const;

beforeEach(() => {
  countOutbound.mockReset().mockResolvedValue([]);
  inspectOutbound.mockReset().mockResolvedValue({ pendingCount: 0, futureDeferredCount: 0 });
  countIngress.mockReset().mockResolvedValue({ failed: [], pressure: [] });
});

it("reads ingress health without waiting for outbound storage", async () => {
  const outbound = Promise.withResolvers<typeof outboundFailed>();
  countOutbound.mockReturnValueOnce(outbound.promise);
  countIngress.mockResolvedValueOnce({ failed: ingressFailed, pressure: [] });
  const summary = buildDeliveryQueueHealthSummary();
  try {
    expect(countIngress).toHaveBeenCalledTimes(1);
  } finally {
    outbound.resolve(outboundFailed);
    await summary;
  }
  expect(await summary).toEqual({
    failed: outboundFailed,
    outbound: outboundInventory,
    ingressFailed,
  });
});

it.each([
  [
    "outbound failures on ingress rejection",
    outboundFailed,
    new Error("ingress unavailable"),
    { failed: outboundFailed, outbound: outboundInventory },
  ],
  [
    "ingress failures on outbound rejection",
    new Error("outbound unavailable"),
    { failed: ingressFailed, pressure: [] },
    { failed: [], outbound: outboundInventory, ingressFailed },
  ],
  [
    "dead letters on pressure failure",
    [],
    { failed: ingressFailed, pressure: [], errors: { pressure: "unavailable" } },
    { failed: [], outbound: outboundInventory, ingressFailed },
  ],
  [
    "pressure on dead-letter failure",
    [],
    { failed: [], pressure: ingressPressure, errors: { failed: "unavailable" } },
    { failed: [], outbound: outboundInventory, ingressPressure },
  ],
])("preserves %s", async (_name, outbound, ingress, expected) => {
  for (const [mock, value] of [
    [countOutbound, outbound],
    [countIngress, ingress],
  ] as const) {
    if (value instanceof Error) {
      mock.mockRejectedValue(value);
    } else {
      mock.mockResolvedValue(value);
    }
  }
  expect(await buildDeliveryQueueHealthSummary()).toEqual(expected);
});

it("reports a content-free rollback inventory with the earliest future deadline", async () => {
  inspectOutbound.mockResolvedValue({
    pendingCount: 3,
    futureDeferredCount: 2,
    earliestDeferredUntilMs: 25_000,
  });

  expect(await buildDeliveryQueueHealthSummary()).toEqual({
    failed: [],
    outbound: {
      complete: true,
      pendingCount: 3,
      futureDeferredCount: 2,
      earliestDeferredUntilMs: 25_000,
    },
  });
});

it("fails the rollback inventory closed without suppressing other health", async () => {
  inspectOutbound.mockRejectedValue(new Error("worker unavailable"));

  expect(await buildDeliveryQueueHealthSummary()).toEqual({
    failed: [],
    outbound: { complete: false },
  });
});
