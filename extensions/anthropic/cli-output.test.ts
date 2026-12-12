import { expect, it } from "vitest";
import { buildAnthropicCliBackend } from "./cli-backend.js";

const invoke = '<invoke name="Bash">';
const parameter = '<parameter name="command">pwd</parameter>';
const MOCK_RAW_TOOL_OUTPUT = [invoke, parameter, "</invoke>"].join("\n");

const backend = buildAnthropicCliBackend();
const context = { backendId: backend.id, backend: backend.config };
const rawToolError = {
  kind: "result",
  errorText: expect.stringContaining("raw tool protocol appeared as assistant text"),
};
const parseFrame = (event: Record<string, unknown>) =>
  backend.parseJsonlEvent?.(JSON.stringify(event), context);
function parseResult(...lines: string[]) {
  return parseFrame({ type: "result", subtype: "success", result: lines.join("\n") });
}

it("names Claude Code's own lost sign-in, and nothing broader, as signed out", () => {
  for (const message of [
    "Not logged in · Please run /login",
    "OAuth token revoked · Please run /login",
    "Session expired. Please run /login to sign in again.",
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
    "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs",
    "Failed to authenticate: your claude.ai login expired. Claude Code tried Console instead, but it doesn't have enough credit.",
    "Failed to authenticate. API Error: 401 Invalid authentication credentials",
    'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}',
  ]) {
    expect(backend.classifyErrorCode?.(message)).toBe("claude_cli_signed_out");
  }
  for (const message of [
    "API Error: 403 permission_error: this model is not available on your plan",
    "The session token in the page has expired",
    "Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. Retry, or sign in again",
    // An exit with no error record classifies the raw stream: a tool result
    // quoting the program's words is not the program's own message.
    [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({
        type: "user",
        message: {
          content: [{ type: "tool_result", content: "Not logged in · Please run /login" }],
        },
      }),
    ].join("\n"),
    JSON.stringify({ type: "tool_result", content: "Not logged in · Please run /login" }),
    JSON.stringify({
      type: "tool_result",
      content: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
    }),
    "The page says: if you see Not logged in · Please run /login\nthen sign in again",
  ]) {
    expect(backend.classifyErrorCode?.(message)).not.toBe("claude_cli_signed_out");
  }
});

it("classifies the native Claude refresh-lock diagnostic as contention", () => {
  const message =
    "Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. This is usually transient; retry in a minute, and if it persists close other Claude Code processes or sign in again";

  expect(backend.classifyErrorCode?.(message)).toBe("refresh_contention");
});

it.each([
  "Failed to authenticate: OAuth session expired and could not be refreshed",
  "OAuth refresh token is no longer valid; run /login to re-authenticate",
  "Failed to refresh OAuth token: request failed",
])("does not classify an authentication or transport failure as contention: %s", (message) => {
  expect(backend.classifyErrorCode?.(message)).not.toBe("refresh_contention");
});

const statusEvent = (fields: Record<string, unknown>) => ({
  type: "system",
  subtype: "status",
  ...fields,
});
const end = { kind: "compaction", phase: "end" };
const lifecycleCases = [
  [statusEvent({ status: "compacting" }), { kind: "compaction", phase: "start" }],
  [statusEvent({ status: null, compact_result: "failed" }), { ...end, completed: false }],
  [statusEvent({ status: null, compact_result: "success" }), null],
  [
    {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "manual", pre_tokens: 33_905, post_tokens: 6_173 },
    },
    { ...end, completed: true, trigger: "manual", tokensBefore: 33_905, tokensAfter: 6_173 },
  ],
  [
    {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "other", pre_tokens: "1", post_tokens: -1 },
    },
    { ...end, completed: true },
  ],
];
it("ends a native compaction at its boundary with the reported sizes", () => {
  for (const [event, expected] of lifecycleCases) {
    expect(backend.parseJsonlLifecycleEvent?.(JSON.stringify(event), context)).toEqual(expected);
  }
});

it("rejects the escaped JSON form reported by upstream Claude Code", () => {
  const line = JSON.stringify({ type: "result", result: MOCK_RAW_TOOL_OUTPUT }).replaceAll(
    "<",
    "\\u003C",
  );
  expect(backend.parseJsonlEvent?.(line, context)).toEqual(rawToolError);
});

it("does not let inline close prose before the parameter mask an observed truncated leak", () => {
  expect(
    parseResult(
      "call",
      invoke,
      "Documentation may mention </invoke> inline.",
      '<parameter name="command">pwd',
    ),
  ).toEqual(rawToolError);
});

it("continues to a valid parameter after a non-evidentiary parameter-like tag", () => {
  expect(
    parseResult(
      invoke,
      '<parameter data-name="example">ignored</parameter>',
      parameter,
      "</invoke>",
    ),
  ).toEqual(rawToolError);
});

it.each([
  [
    "unterminated fenced protocol example",
    ["Example:", "~~~xml", invoke, parameter, "</invoke>"].join("\n"),
  ],
  ["standalone invoke without parameters", '<invoke name="Bash">no parameter block</invoke>'],
  [
    "later lowercase invocation after a truncated parameterless invocation",
    [
      "call",
      invoke,
      '<invoke name="transform">',
      '<parameter name="input">text</parameter>',
      "</invoke>",
    ].join("\n"),
  ],
])("preserves %s", (_name, text) => {
  expect(parseResult(text)).toBeNull();
});

it("ignores malformed and non-terminal JSONL frames", () => {
  expect(backend.parseJsonlEvent?.("not json <invoke <parameter", context)).toBeNull();
  expect(parseFrame({ type: "assistant", result: MOCK_RAW_TOOL_OUTPUT })).toBeNull();
});
