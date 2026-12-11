import { describe, expect, it } from "vitest";
import {
  consumeMcpCodeModeGuestResult,
  projectMcpCallToolResult,
  setMcpCodeModeGuestResultFromAgentResult,
} from "./mcp-content.js";
import { markToolExecutionRefused } from "./tool-effect-receipt.js";

function nestedStructuredContent(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = { leaf: true };
  for (let index = 0; index < depth; index += 1) {
    value = { child: value };
  }
  return value;
}

it.each([
  { label: "gated host refusal", kind: "gated", isError: true },
  { label: "blocked host refusal", kind: "blocked", isError: true },
  { label: "untrusted gated detail", kind: undefined, isError: false },
] as const)("projects a $label into the MCP guest error contract", ({ kind, isError }) => {
  const reason = "This tool is unavailable for this turn.";
  const result = {
    content: [{ type: "text" as const, text: reason }],
    details: { gated: true },
  };
  if (kind) {
    markToolExecutionRefused(result, { kind, reason });
  }
  setMcpCodeModeGuestResultFromAgentResult(result);
  expect(consumeMcpCodeModeGuestResult(result)).toEqual({
    content: [{ type: "text", text: reason }],
    isError,
  });
});

describe("projectMcpCallToolResult", () => {
  it.each([
    { label: "pretty", text: JSON.stringify({ zeta: 2, alpha: "<a>&" }, null, 2) },
    { label: "compact", text: '{"zeta":2,"alpha":"<a>&"}' },
    { label: "reordered and escaped", text: ' {"alpha":"\\u003ca\\u003e\\u0026","zeta":2}\n' },
  ])("deduplicates the $label mirror only for the model", ({ text }) => {
    const structuredContent = { zeta: 2, alpha: "<a>&" };
    const content = [{ type: "text", text }];
    const result = projectMcpCallToolResult({ content, structuredContent });
    // Upstream projects compact, key-sorted JSON (619bd4a3d4a).
    expect(result.content).toEqual([
      { type: "text", text: 'structuredContent:\n{"alpha":"<a>&","zeta":2}' },
    ]);
    expect(result.details).toEqual({ structuredContent });
    expect(consumeMcpCodeModeGuestResult(result)).toEqual({ content, structuredContent });
  });

  it("preserves recovery text, partial or different JSON, and other content in order", () => {
    const content = [
      { type: "text", text: 'Retry after login: {"items":[1,2],"retryable":true}' },
      { type: "text", text: '{"retryable":true}' },
      { type: "text", text: '{"items":[2,1],"retryable":true}' },
      { type: "text", text: '{"items":[1,2],"retryable":true,"extra":null}' },
      { type: "text", text: '{"items":' },
      { type: "text", text: "[".repeat(20_000) + "0" + "]".repeat(20_000) },
      { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
    ];
    const structuredContent = { items: [1, 2], retryable: true };
    const result = projectMcpCallToolResult({ content, structuredContent, isError: true });
    expect(result.content.slice(1)).toEqual(content);
    expect(result.details).toEqual({ structuredContent, status: "error" });
    expect(consumeMcpCodeModeGuestResult(result)).toEqual({
      content,
      structuredContent,
      isError: true,
    });
  });

  it.each(["9007199254740993", "0.1234567890123456789", "1e-400", "-0", "1.0"])(
    "preserves numeric text %s when parsing changes its spelling",
    (number) => {
      const text = `{"value":${number}}`;
      const result = projectMcpCallToolResult({
        content: [{ type: "text", text }],
        structuredContent: { value: Number(number) },
      });
      expect(result.content).toHaveLength(2);
      expect(result.content[1]).toEqual({ type: "text", text });
    },
  );

  it.each([
    { label: "ordinary", deep: false, isError: undefined },
    { label: "server error", deep: false, isError: true },
    { label: "unprojectable", deep: true, isError: false },
  ])("projects $label structured content for model and guest callers", ({ deep, isError }) => {
    const result = projectMcpCallToolResult({
      content: deep ? [{ type: "text", text: "recovery guidance" }] : [],
      structuredContent: deep ? nestedStructuredContent(100_000) : { answer: 42 },
      isError,
    });
    if (deep) {
      const content = [
        {
          type: "text",
          text: "structuredContent was too deeply nested to project. Ask the MCP server for a flatter result or query a specific field.",
        },
        { type: "text", text: "recovery guidance" },
      ];
      expect(result.content).toEqual(content);
      expect(result.details).toEqual({ status: "error" });
      // Recursive downstream digests must not receive the unprojectable value.
      expect(result.details).not.toHaveProperty("structuredContent");
      expect(consumeMcpCodeModeGuestResult(result)).toEqual({ content, isError: true });
    } else {
      expect(result.content).toEqual([{ type: "text", text: 'structuredContent:\n{"answer":42}' }]);
      expect(result.details).toEqual({
        structuredContent: { answer: 42 },
        ...(isError ? { status: "error" } : {}),
      });
    }
  });

  it.each([
    [{ answer: 42, items: [1, 2] }, JSON.stringify({ answer: 42, items: [1, 2] }, null, 2)],
    [{ answer: 42, items: [1, 2] }, JSON.stringify({ answer: 42, items: [1, 2] })],
    [{ answer: 42, items: [1, 2] }, '{"items":[1,2],"answer":42}'],
    // Servers wrap non-object values under one key and send the bare value as text.
    [{ items: [{ id: "C1", name: "a" }] }, '[\n {\n  "name": "a",\n  "id": "C1"\n }\n]'],
    [{ result: [1, 2] }, "[1,2]"],
    [{ result: 42 }, "42"],
    [{ result: "ok" }, '"ok"'],
    [{ result: "ok" }, "ok"],
  ])("drops a mirror of %j: %s", (structuredContent, text) => {
    const result = projectMcpCallToolResult({
      content: [{ type: "text", text }],
      structuredContent,
    });
    expect(result.content).toEqual([
      { type: "text", text: `structuredContent:\n${JSON.stringify(structuredContent)}` },
    ]);
  });

  it("keeps text that is not a JSON mirror of structured content", () => {
    const result = projectMcpCallToolResult({
      content: [
        { type: "text", text: '{"answer":41}' },
        { type: "text", text: '{"answer":42' },
        { type: "text", text: "answer: 42; retry with a narrower query" },
      ],
      structuredContent: { answer: 42 },
    });
    expect(result.content).toEqual([
      { type: "text", text: 'structuredContent:\n{"answer":42}' },
      { type: "text", text: '{"answer":41}' },
      { type: "text", text: '{"answer":42' },
      { type: "text", text: "answer: 42; retry with a narrower query" },
    ]);
  });

  it.each([
    ["the value of a multi-key result", { items: [1, 2], next: null }, "[1,2]"],
    ["text too deeply nested to compare", { items: [] }, `${"[".repeat(1e5)}${"]".repeat(1e5)}`],
  ])("keeps %s", (_label, structuredContent, text) => {
    const result = projectMcpCallToolResult({
      content: [{ type: "text", text }],
      structuredContent,
    });
    expect(result.content).toEqual([
      { type: "text", text: `structuredContent:\n${JSON.stringify(structuredContent)}` },
      { type: "text", text },
    ]);
  });
});
