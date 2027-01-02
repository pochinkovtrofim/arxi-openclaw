import { expect, test, vi } from "vitest";
import { createDiagnosticsOtelService } from "../runtime-api.js";

const loaded = vi.hoisted(() => vi.fn());
vi.mock("@opentelemetry/sdk-trace", async (importOriginal) => {
  loaded();
  return importOriginal<typeof import("@opentelemetry/sdk-trace")>();
});

test("registration and disabled starts leave the OpenTelemetry SDK unloaded", async () => {
  await import("../index.js");
  const service = createDiagnosticsOtelService();
  const ctx = {
    config: { diagnostics: { enabled: true, otel: { enabled: false } } },
    stateDir: ".",
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
  await service.start(ctx);
  ctx.config.diagnostics = { enabled: false, otel: { enabled: true } };
  await service.start(ctx);
  await service.stop?.(ctx);
  expect(loaded).not.toHaveBeenCalled();
  ctx.config.diagnostics.enabled = true;
  try {
    await service.start(ctx);
    expect(loaded).toHaveBeenCalledOnce();
  } finally {
    await service.stop?.(ctx);
  }
});
