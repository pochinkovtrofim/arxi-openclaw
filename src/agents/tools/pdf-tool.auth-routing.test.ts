import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getInternalToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as llmStream from "../../llm/stream.js";
import * as pdfExtract from "../../media/pdf-extract.js";
import * as webMedia from "../../media/web-media.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import type { ProviderPlugin } from "../../plugins/types.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { createOAuthRefreshCredential } from "../auth-profiles/credential-fixtures.test-support.js";
import { persistAuthProfileBatch } from "../auth-profiles/upsert-with-lock.js";
import { createEmptyPreparedModelRuntimeFixture } from "../embedded-agent-runner/model.fixture.test-support.js";
import { AuthStorage } from "../sessions/auth-storage.js";
import { ModelRegistry } from "../sessions/model-registry.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import * as pdfNative from "./pdf-native-providers.js";
import { createPdfTool } from "./pdf-tool.js";
import type { PdfToolActiveModel } from "./pdf-tool.model-config.js";
import {
  FAKE_PDF_MEDIA,
  resetPdfToolAuthEnv,
  withTempPdfAgentDir,
} from "./pdf-tool.test-support.js";

afterEach(restoreMocksAndEnvs);

async function preparePdfTool(
  agentDir: string,
  config: OpenClawConfig,
  pluginId: "openai" | "anthropic",
  authMode: "api_key" | "token" = "api_key",
  extra: { activeModel?: PdfToolActiveModel } = {},
) {
  const provider =
    pluginId === "openai"
      ? (
          await loadBundledPluginFacade<{ buildOpenAIProvider: () => ProviderPlugin }>({
            pluginId: "openai",
            artifactBasename: "api.js",
          })
        ).buildOpenAIProvider()
      : (
          await loadBundledPluginFacade<{ buildAnthropicProvider: () => ProviderPlugin }>({
            pluginId: "anthropic",
            artifactBasename: "api.js",
          })
        ).buildAnthropicProvider();
  const pluginRegistry = createEmptyPluginRegistry();
  pluginRegistry.providers.push({
    pluginId,
    source: path.resolve(`extensions/${pluginId}/index.ts`),
    provider,
  });
  const preparedModelRuntime = {
    ...createEmptyPreparedModelRuntimeFixture({
      agentDir,
      config,
      metadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: [{ id: pluginId, providers: [pluginId], enabledByDefault: true }],
      }),
      createStores: () => {
        const authStorage = AuthStorage.inMemory(
          pluginId === "openai" ? { openai: { type: "api_key", key: "platform-key" } } : {},
        );
        return { authStorage, modelRegistry: ModelRegistry.inMemory(authStorage) };
      },
    }),
    workspaceDir: agentDir,
    authModes: { [pluginId]: authMode },
    pluginRegistry,
  };
  vi.spyOn(webMedia, "loadWebMediaRaw").mockResolvedValue(FAKE_PDF_MEDIA);
  return (
    createPdfTool({ config, agentDir, preparedModelRuntime, ...extra }) ??
    expect.fail("Missing PDF tool")
  );
}

it.each(["API key", "OAuth"])("routes %s PDF auth with Codex chat", async (mode) => {
  const oauth = mode === "OAuth";
  resetPdfToolAuthEnv();
  vi.stubEnv("CODEX_API_KEY", "");
  vi.stubEnv("OPENAI_API_KEY", "platform-key");
  await withTempPdfAgentDir(async (agentDir) => {
    if (oauth) {
      await persistAuthProfileBatch({
        agentDir,
        profiles: [
          {
            profileId: "openai:pdf-fixture",
            credential: createOAuthRefreshCredential({ expires: Date.now() + 3_600_000 }),
          },
        ],
      });
    }
    const modelId = "gpt-5.6-luna";
    const model = { primary: `openai/${modelId}` };
    const config: OpenClawConfig = {
      plugins: { entries: { openai: { enabled: true }, codex: { enabled: true } } },
      agents: { defaults: { model, pdfModel: model } },
    };
    const tool = await preparePdfTool(agentDir, config, "openai");
    vi.spyOn(pdfExtract, "extractPdfContent").mockResolvedValue({ text: "PDF", images: [] });
    const complete = vi.spyOn(llmStream, "completeSimple").mockResolvedValue(
      makeAgentAssistantMessage({
        content: [{ type: "text", text: "PDF answer" }],
      }),
    );
    const result = await tool.execute("pdf-auth", { pdf: "/tmp/doc.pdf", pages: "21" });
    expect(result.content).toEqual([{ type: "text", text: "PDF answer" }]);
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        id: modelId,
        api: oauth ? expect.stringContaining("openai-chatgpt-responses") : "openai-responses",
        baseUrl: oauth ? "https://chatgpt.com/backend-api/codex" : "https://api.openai.com/v1",
      }),
      expect.anything(),
      expect.objectContaining({
        apiKey: oauth ? "access-token" : "platform-key",
      }),
      expect.any(Function),
    );
  });
});

it.each(["setup token", "provider-default setup token", "API key"] as const)(
  "routes an Anthropic %s profile through the PDF tool to Messages",
  async (mode) => {
    resetPdfToolAuthEnv();
    await withTempPdfAgentDir(async (agentDir) => {
      const modelId = "claude-opus-4-6";
      const profileId = "anthropic:pdf-fixture";
      const oauth = mode !== "API key";
      await persistAuthProfileBatch({
        agentDir,
        profiles: [
          {
            profileId,
            credential: oauth
              ? { type: "token", provider: "anthropic", token: "sk-ant-oat01-fixture-setup-token" }
              : { type: "api_key", provider: "anthropic", key: "fixture-anthropic-api-key" },
          },
        ],
      });
      const model = { primary: `anthropic/${modelId}` };
      const config: OpenClawConfig = {
        plugins: { entries: { anthropic: { enabled: true } } },
        auth: {
          profiles: { [profileId]: { provider: "anthropic", mode: oauth ? "token" : "api_key" } },
          order: { anthropic: [profileId] },
        },
        models: {
          providers: {
            anthropic: {
              baseUrl: "http://127.0.0.1:12345",
              ...(mode === "provider-default setup token"
                ? { request: { auth: { mode: "provider-default" } } }
                : {}),
              models: [
                {
                  id: modelId,
                  name: modelId,
                  input: ["text"],
                  reasoning: true,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 200_000,
                  maxTokens: 8192,
                },
              ],
            },
          },
        },
        agents: { defaults: { model, pdfModel: model } },
      };
      const tool = await preparePdfTool(agentDir, config, "anthropic", oauth ? "token" : "api_key");
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(Response.json({ content: [{ type: "text", text: "PDF summary" }] }));
      const result = await tool.execute("pdf-auth", {
        pdf: "/tmp/doc.pdf",
        prompt: "Summarize this PDF.",
      });
      expect(result.content).toEqual([{ type: "text", text: "PDF summary" }]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] ?? expect.fail("Expected a PDF request");
      expect(url).toBe("http://127.0.0.1:12345/v1/messages");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(
        oauth ? "Bearer sk-ant-oat01-fixture-setup-token" : null,
      );
      expect(headers.get("x-api-key")).toBe(oauth ? null : "fixture-anthropic-api-key");
      expect(headers.get("anthropic-beta")?.split(",")).toEqual(
        oauth
          ? expect.arrayContaining(["pdfs-2024-09-25", "claude-code-20250219", "oauth-2025-04-20"])
          : ["pdfs-2024-09-25"],
      );
      if (oauth) {
        expect(headers.get("user-agent")).toMatch(/^claude-cli\/\d+\.\d+\.\d+$/);
        expect(headers.get("x-app")).toBe("cli");
      }
      const requestBody = init?.body;
      if (typeof requestBody !== "string") {
        expect.fail("Expected a serialized PDF request body");
      }
      const body = JSON.parse(requestBody);
      expect(body.system).toEqual(
        oauth
          ? [
              {
                type: "text",
                text: expect.stringMatching(
                  /^x-anthropic-billing-header: cc_version=\d+\.\d+\.\d+; cc_entrypoint=sdk-cli;$/,
                ),
              },
              { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
            ]
          : undefined,
      );
      expect(body.model).toBe(modelId);
      expect(body.messages[0].content[0].source.data).toBe(
        FAKE_PDF_MEDIA.buffer.toString("base64"),
      );
      expect(body.messages[0].content[1].text).toBe("Summarize this PDF.");
    });
  },
);

const ONE_BY_ONE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

it("falls back to local PDF extraction for the active model when Anthropic has no HTTP API key", async () => {
  resetPdfToolAuthEnv();
  await withTempPdfAgentDir(async (agentDir) => {
    const model = { primary: "anthropic/claude-opus-4-6" };
    const config: OpenClawConfig = {
      plugins: { entries: { anthropic: { enabled: true } } },
      models: {
        providers: {
          anthropic: {
            baseUrl: "https://api.anthropic.com",
            models: [
              {
                id: "claude-opus-4-6",
                name: "claude-opus-4-6",
                input: ["text", "image"],
                reasoning: true,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 200_000,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
      agents: { defaults: { model, pdfModel: model } },
    };
    const activeModel: PdfToolActiveModel = {
      provider: "claude-cli",
      model: "opus",
      supportsImages: true,
    };
    const extractSpy = vi.spyOn(pdfExtract, "extractPdfContent").mockResolvedValue({
      text: "Extracted OAuth fallback PDF text",
      images: [{ type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" }],
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const localTool = await preparePdfTool(agentDir, config, "anthropic", "api_key", {
      activeModel,
    });
    const localResult = await localTool.execute("pdf-oauth-local", {
      pdf: "/tmp/doc.pdf",
      prompt: "Inspect this PDF.",
    });

    expect(extractSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(localResult.details).toMatchObject({
      transport: "native",
      native: false,
      provider: "claude-cli",
      model: "opus",
      media: { outbound: false },
    });
    expect(localResult.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("Extracted OAuth fallback PDF text"),
    });
    expect(localResult.content[1]).toMatchObject({
      type: "image",
      mimeType: "image/png",
    });
    expect(getInternalToolResultContentSource(localResult)).toBeUndefined();

    const remoteResult = await localTool.execute("pdf-oauth-remote", {
      pdf: "https://example.com/report.pdf",
      prompt: "Inspect remote PDF.",
    });
    expect(getInternalToolResultContentSource(remoteResult)).toBe("network");
    expect(remoteResult.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("EXTERNAL_UNTRUSTED_CONTENT"),
    });

    const unbackedTool = await preparePdfTool(agentDir, config, "anthropic", "api_key");
    await expect(
      unbackedTool.execute("pdf-no-active-model", { pdf: "/tmp/doc.pdf" }),
    ).rejects.toThrow(/no api key/i);
  });
});

it("falls back to local extraction when native Anthropic PDF call rejects 401 with an active model", async () => {
  resetPdfToolAuthEnv();
  await withTempPdfAgentDir(async (agentDir) => {
    const profileId = "anthropic:stale-key";
    await persistAuthProfileBatch({
      agentDir,
      profiles: [
        { profileId, credential: { type: "api_key", provider: "anthropic", key: "bad-key" } },
      ],
    });
    const model = { primary: "anthropic/claude-opus-4-6" };
    const config: OpenClawConfig = {
      plugins: { entries: { anthropic: { enabled: true } } },
      auth: {
        profiles: { [profileId]: { provider: "anthropic", mode: "api_key" } },
        order: { anthropic: [profileId] },
      },
      models: {
        providers: {
          anthropic: {
            baseUrl: "https://api.anthropic.com",
            models: [
              {
                id: "claude-opus-4-6",
                name: "claude-opus-4-6",
                input: ["text"],
                reasoning: true,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 200_000,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
      agents: { defaults: { model, pdfModel: model } },
    };
    const analyzeSpy = vi
      .spyOn(pdfNative, "anthropicAnalyzePdf")
      .mockRejectedValue(new Error("Anthropic PDF request failed (401): authentication_error"));
    vi.spyOn(pdfExtract, "extractPdfContent").mockResolvedValue({
      text: "Recovered text after 401",
      images: [],
    });

    const tool = await preparePdfTool(agentDir, config, "anthropic", "api_key", {
      activeModel: { provider: "claude-cli", model: "opus", supportsImages: false },
    });
    const result = await tool.execute("pdf-401-fallback", { pdf: "/tmp/doc.pdf" });
    expect(analyzeSpy).toHaveBeenCalledTimes(1);
    expect(result.content).toEqual([
      { type: "text", text: "[PDF text]\nRecovered text after 401" },
    ]);
    expect(result.details).toMatchObject({ transport: "native", native: false });
  });
});
