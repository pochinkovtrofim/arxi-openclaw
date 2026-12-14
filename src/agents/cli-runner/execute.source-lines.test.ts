import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { CliBackendExecute } from "../../plugins/cli-backend.types.js";
import {
  closePluginTestAdmissions,
  createExecution,
  SUCCESS_RESULT,
} from "./execute-plugin.test-support.js";
import { executePreparedCliRun } from "./execute.js";

afterEach(() => {
  vi.restoreAllMocks();
  closePluginTestAdmissions();
});

it("reads a backend's records with their own stdout lines, without another JSON round trip", async () => {
  const { context } = await createExecution();
  const records: Record<string, unknown>[] = [
    { type: "system", subtype: "init", session_id: "sdk-session" },
    { type: "user", message: { role: "user", content: [{ type: "text", text: "Привет 🙂" }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Да" }] } },
  ];
  // Wire spacing that serializing a record again would lose.
  const lines = records.map((record) => JSON.stringify(record).replace('{"type"', '{ "type"'));
  const unlisted = { ...SUCCESS_RESULT, result: "Да" };
  const execute: CliBackendExecute = async function* (execution) {
    for (const [index, record] of records.entries()) {
      execution.noteRecordLine?.(record, lines[index]!);
      yield record;
    }
    yield unlisted;
  };
  context.executionTarget = { kind: "plugin", execute };
  const stringify = vi.spyOn(JSON, "stringify");
  const parse = vi.spyOn(JSON, "parse");

  const output = await executePreparedCliRun(context);

  const serialized = new Set(stringify.mock.calls.map(([value]) => value as unknown));
  const decoded = new Set(parse.mock.calls.map(([text]) => text.trim()));
  vi.restoreAllMocks();
  expect(output.text).toBe("Да");
  expect(output.sessionId).toBe("sdk-session");
  expect(records.filter((record) => serialized.has(record))).toEqual([]);
  expect(lines.filter((line) => decoded.has(line))).toEqual([]);
  // A record the backend made itself has no line, so the host still writes one for it.
  const stdout = [...lines, JSON.stringify(unlisted), ""].join("\n");
  expect(output.diagnostics?.process).toMatchObject({
    stdoutBytes: Buffer.byteLength(stdout),
    stdoutHash: createHash("sha256").update(stdout).digest("hex").slice(0, 12),
  });
});
