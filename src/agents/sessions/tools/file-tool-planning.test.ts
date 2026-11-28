import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { WorkerTaskPool } from "../../../infra/worker-task-pool.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { createAgentToolExecutionBudget } from "../../agent-tool-source-execution-guard.js";
import { isTrustedToolInputError } from "../../tool-input-error.js";
import { createEditTool } from "./edit.js";
import { prepareFileWriteDiff } from "./file-diff.js";
import { prepareFileWriteDiff } from "./file-diff.js";
import * as planning from "./file-tool-planning.js";
import { createWriteTool } from "./write.js";

afterEach(() => vi.restoreAllMocks());
const fileError = new Error("Synthetic storage unavailable");
const path = "example.txt";

function storage(initial = "before\n", failed = false) {
  let text = initial;
  const operations = {
    resolveQueueKey: (target: string) => target,
    mkdir: vi.fn(async () => {}),
    access: () => (failed ? Promise.reject(fileError) : Promise.resolve()),
    readFile: async () => Buffer.from(text),
    writeFile: vi.fn(async (_path: string, value: string) => {
      text = value;
    }),
    statFile: async () => ({ type: "file" as const, size: Buffer.byteLength(text), mtimeMs: 1 }),
  };
  return { operations, content: () => text };
}
it.each([false, true])("classifies edit failures (storage error: %s)", async (storageError) => {
  const content = "target\ntarget\n";
  const { operations } = storage(content, storageError);
  const tool = createEditTool("/workspace", { operations });
  const edits = [{ oldText: "absent", newText: "replacement" }];
  const error = await tool.execute("edit", { path, edits }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  expect(isTrustedToolInputError(error)).toBe(!storageError);
  if (storageError) {
    expect(error).toHaveProperty("cause", fileError);
  } else {
    expect(error).toMatchObject({
      message: expect.stringContaining(content),
      cause: { message: expect.not.stringContaining(content) },
    });
  }
  expect(operations.writeFile).not.toHaveBeenCalled();
});

it.each(
  (["edit", "write"] as const).flatMap((kind) =>
    (["active", "revoked", "aborted"] as const).map((authority) => ({ kind, authority })),
  ),
)("$kind honors $authority after planning", async ({ kind, authority }) => {
  const prepared = createDeferredCore();
  const release = createDeferredCore();
  const hold = async <T>(pending: Promise<T>): Promise<T> => {
    const result = await pending;
    prepared.resolve();
    await release.promise;
    return result;
  };
  if (kind === "edit") {
    const plan = planning.planFileEdit;
    vi.spyOn(planning, "planFileEdit").mockImplementation((...args) => hold(plan(...args)));
  } else {
    const plan = planning.planFileWriteDiff;
    vi.spyOn(planning, "planFileWriteDiff").mockImplementation((...args) => hold(plan(...args)));
  }

  const { operations, content } = storage();
  const { mkdir, writeFile } = operations;
  const state = () => ({ dirs: mkdir.mock.calls, writes: writeFile.mock.calls, text: content() });
  const controller = new AbortController();
  let current = true;
  const budget = createAgentToolExecutionBudget({
    signal: controller.signal,
    abort: (error) => controller.abort(error),
    isCurrent: () => current,
  });
  const editArgs = { path, edits: [{ oldText: "before", newText: "after" }] };
  const writeArgs = { path, content: "after\n" };
  const signal = controller.signal;
  const pending = budget.run(() =>
    kind === "edit"
      ? createEditTool("/workspace", { operations }).execute("planning", editArgs, signal)
      : createWriteTool("/workspace", { operations }).execute("planning", writeArgs, signal),
  );
  void pending.catch(prepared.reject);
  onTestFinished(async () => {
    release.resolve();
    await pending.catch(() => undefined);
  });
  await prepared.promise;
  expect(state()).toEqual({ dirs: [], writes: [], text: "before\n" });
  if (authority === "revoked") {
    current = false;
  } else if (authority === "aborted") {
    controller.abort(new Error("Planning cancelled"));
  }
  release.resolve();
  if (authority === "active") {
    await expect(pending).resolves.toMatchObject({ details: { changed: true } });
    expect(state()).toMatchObject({ writes: [expect.any(Array)], text: "after\n" });
  } else {
    const abortedMessage = kind === "write" ? "Operation aborted" : "Planning cancelled";
    await expect(pending).rejects.toThrow(
      authority === "aborted" ? abortedMessage : "execution scope is no longer active",
    );
    expect(state()).toEqual({ dirs: [], writes: [], text: "before\n" });
  }
});

it("plans small writes and edits inline and larger ones in the planning worker", async () => {
  const run = vi.spyOn(WorkerTaskPool.prototype, "run");
  const small = "alpha\nbeta\n";
  await expect(
    planning.planFileEdit({
      path: "small.txt",
      content: small,
      edits: [{ oldText: "beta", newText: "gamma" }],
    }),
  ).resolves.toMatchObject({ changed: true, content: "alpha\ngamma\n" });
  await expect(
    planning.planFileWriteDiff({ path: "small.txt", content: "alpha\n", beforeText: small }),
  ).resolves.toMatchObject({ firstChangedLine: 2 });
  expect(run).not.toHaveBeenCalled();

  // Either bound alone (2,000 lines or 64 KiB) moves planning off the main thread.
  const manyLines = "x\n".repeat(2_000);
  const wide = `${"y".repeat(64 * 1024)}\nend\n`;
  for (const content of [manyLines, wide]) {
    const inlineReceipt = prepareFileWriteDiff({ path: "big.txt", content, beforeText: small });
    await expect(
      planning.planFileWriteDiff({ path: "big.txt", content, beforeText: small }),
    ).resolves.toEqual(inlineReceipt);
  }
  expect(run).toHaveBeenCalledTimes(2);
});

it("rejects an already aborted inline plan without mutating", async () => {
  const controller = new AbortController();
  controller.abort(new Error("Planning cancelled"));
  await expect(
    planning.planFileEdit(
      { path: "small.txt", content: "a\n", edits: [{ oldText: "a", newText: "b" }] },
      controller.signal,
    ),
  ).rejects.toThrow("Planning cancelled");
});
