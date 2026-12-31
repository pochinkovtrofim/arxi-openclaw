import { afterEach, expect, it } from "vitest";
import { resolveToolErrorDiagnostic } from "./agent-tools.before-tool-call.diagnostics.js";
import { applyCodeModeCatalog, buildCodeModeCatalogPrompt } from "./code-mode.js";
import { createCodeModeHarness, resetCodeModeTestState } from "./code-mode.test-support.js";
import { createReadTool } from "./sessions/tools/read.js";
import type { ToolSearchCatalogRef } from "./tool-search-types.js";
import {
  applyToolSchemaDirectoryCatalog,
  applyToolSearchCatalog,
  buildToolSchemaDirectoryPrompt,
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
} from "./tool-search.js";
import { createComputerTool } from "./tools/computer-tool.js";
import { createGitHubPublishTool } from "./tools/github-publish-tool.js";

const refs: ToolSearchCatalogRef[] = [];
afterEach(async () => {
  refs.splice(0).forEach((catalogRef) => clearToolSearchCatalog({ catalogRef }));
  await resetCodeModeTestState();
});
const targets = (computerMode: "on-demand" | "direct-only" = "on-demand") => [
  createReadTool("/tmp/od"),
  { ...createComputerTool(), catalogMode: computerMode },
  { ...createGitHubPublishTool(), catalogMode: "on-demand" as const },
];
type Mode = "tools" | "directory" | "code-mode";

function surface(mode: Mode, pinned?: string[], computerMode?: "on-demand" | "direct-only") {
  const catalogRef = createToolSearchCatalogRef();
  refs.push(catalogRef);
  if (pinned) {
    catalogRef.sessionPinnedToolNames = new Set(pinned);
  }
  const ctx = { config: { tools: { toolSearch: { mode: mode as "tools" } } }, catalogRef };
  const harness = mode === "code-mode" ? createCodeModeHarness({ catalogRef }) : undefined;
  const { tools } = harness
    ? applyCodeModeCatalog({ ...harness.ctx, tools: [...harness.tools, ...targets(computerMode)] })
    : (mode === "tools" ? applyToolSearchCatalog : applyToolSchemaDirectoryCatalog)({
        ...ctx,
        tools: [...createToolSearchTools(ctx), ...targets(computerMode)],
      });
  const catalog = catalogRef.current?.entries.map((entry) => entry.name) ?? [];
  return { catalogRef, tools, sent: tools.map((tool) => tool.name), catalog };
}

const heavy = (names: string[]) => ["computer", "github_publish"].filter((n) => names.includes(n));

it.each(["tools", "directory", "code-mode"] as const)(
  "%s: defers both tools and retains an existing direct pin",
  (mode) => {
    const fresh = surface(mode);
    expect([heavy(fresh.sent), heavy(fresh.catalog)]).toEqual([[], ["computer", "github_publish"]]);
    const restored = surface(mode, ["computer"]);
    expect(heavy(restored.sent)).toEqual(["computer"]);
    expect(heavy(restored.catalog)).toEqual(["computer", "github_publish"]);
  },
);

it("includes legacy on-demand tools in a headless catalog", () => {
  const catalogRef = createToolSearchCatalogRef();
  refs.push(catalogRef);
  registerHeadlessToolSearchCatalog({ catalogRef, tools: targets() });
  expect(catalogRef.current?.entries.map((entry) => entry.name)).toEqual([
    "computer",
    "github_publish",
    "read",
  ]);
});

it("describes deferred tools without loading them or changing the tool list", async () => {
  const tools = surface("tools");
  const loaded: string[] = [];
  tools.catalogRef.loadOnDemandTool = (name) => loaded.push(name);
  const control = (name: string) => tools.tools.find((tool) => tool.name === name)!;
  const search = await control("tool_search").execute("search", { query: "computer desktop" });
  expect(JSON.stringify(search.content)).toContain("computer");
  await control("tool_describe").execute("describe", { id: "computer" });
  expect(loaded).toEqual([]);
  expect(heavy(tools.tools.map((tool) => tool.name))).toEqual([]);
  for (const mode of ["tools", "directory"] as const) {
    const prompt = buildToolSchemaDirectoryPrompt({
      config: { tools: { toolSearch: { mode } } },
      catalogRef: surface(mode).catalogRef,
    });
    expect(prompt).toContain("computer");
    expect(prompt).toContain(
      mode === "tools" ? "Call dispatch_action" : "Call a unique name directly",
    );
    expect(prompt).not.toContain("[loads on lookup]");
  }
  const { catalogRef } = surface("code-mode");
  const prompt = buildCodeModeCatalogPrompt({ catalogRef }, catalogRef.current!.entries);
  expect(prompt).toContain("computer");
  expect(prompt).not.toContain("top-level call only");
});

it("names the refused tool and the reason in diagnostics, never what the model wrote", async () => {
  const { tools, catalog, sent } = surface("tools", undefined, "direct-only");
  expect(sent).toContain("computer");
  expect(catalog).not.toContain("computer");
  const dispatch = tools.find((tool) => tool.name === "dispatch_action")!;
  const refused = async (id: string, args: Record<string, unknown>) => {
    const error = await dispatch.execute("call", { id, args }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(Error);
    return resolveToolErrorDiagnostic(error);
  };
  expect(await refused("computer", { action: "screenshot" })).toEqual({
    errorCategory: "direct_call_only",
    errorCode: "400",
    targetTool: "computer",
    terminalReason: "failed",
  });
  expect(await refused("read", { path: { private: "words" } })).toEqual({
    errorCategory: "input_contract",
    errorCode: "400",
    targetTool: "read",
    terminalReason: "failed",
  });
  expect(await refused("private words of the model", {})).toEqual({
    errorCategory: "unknown_tool",
    errorCode: "400",
    terminalReason: "failed",
  });
});
