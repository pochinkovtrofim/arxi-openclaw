import fs from "node:fs/promises";
import path from "node:path";
import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import { embeddedAgentLog, isToolResultError } from "openclaw/plugin-sdk/agent-harness-runtime";
import { sanitizeInlineImageDataUrl } from "openclaw/plugin-sdk/inline-image-data-url-runtime";
import type { ImageContent, TextContent } from "openclaw/plugin-sdk/llm";
import {
  getImageMetadata,
  IMAGE_REDUCE_QUALITY_STEPS,
  resizeToJpeg,
} from "openclaw/plugin-sdk/media-runtime";
import { asOptionalRecord, readStringField } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  resolveToolResultBudget,
  toolResultFitsBudget,
  type ToolResultBudget,
} from "openclaw/plugin-sdk/text-utility-runtime";
import { failedToolResult } from "./dynamic-tool-response-state.js";
import { invalidInlineImageText } from "./image-payload-sanitizer.js";
import type { CodexDynamicToolCallOutputContentItem } from "./protocol.js";

/**
 * Skill Library pins live in the Gateway state directory, which a remote app-server's
 * own file tools cannot open; copies already delivered under its workspace root stay.
 */
export function resolveGatewayOnlySkillDirs(
  skills: readonly { name: string; source: string; filePath: string }[],
  remoteWorkspaceRoot: string | undefined,
): Map<string, string> {
  const root = `${remoteWorkspaceRoot?.replace(/\/+$/u, "")}/`;
  const remote = skills.filter(
    (skill) =>
      remoteWorkspaceRoot &&
      skill.source === "openclaw-library" &&
      !skill.filePath.startsWith(root),
  );
  return new Map(remote.map((skill) => [skill.name, path.dirname(skill.filePath)]));
}

/** One bridge's weighted output budget and its skill-result presentation. */
export function createCodexToolResultPresentation(
  context:
    | {
        contextWindowTokens?: number;
        gatewayOnlySkillDirs?: ReadonlyMap<string, string>;
      }
    | undefined,
) {
  const contextWindowTokens = context?.contextWindowTokens;
  // The same budget the result bound applies, so a skill that passes here is never cut later.
  const budget = resolveToolResultBudget(contextWindowTokens) ?? {
    maxChars: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
    maxContextChars: Infinity,
  };
  const presentSkillResult = async (toolName: string, result: AgentToolResult<unknown>) =>
    enforceWholeSkillResult(
      toolName,
      await withoutGatewayOnlySkillLocation(toolName, result, context?.gatewayOnlySkillDirs),
      budget,
      result,
    );
  // Codex reads files with its own native tools under its own sandbox policy, which cannot
  // open a Gateway temp file: same head and tail, size-only notice.
  const resultBound = { contextWindowTokens, spill: false as const };
  return { presentSkillResult, resultBound };
}

/** Results for Gateway-only skills name no path that the remote reader would try to open. */
async function withoutGatewayOnlySkillLocation(
  toolName: string,
  result: AgentToolResult<unknown>,
  gatewayOnly: ReadonlyMap<string, string> | undefined,
): Promise<AgentToolResult<unknown>> {
  const details = asOptionalRecord(result.details);
  if (!gatewayOnly?.size || !details || isToolResultError(result)) {
    return result;
  }
  // Only the recorded Gateway copy: a same-named skill the remote machine can open keeps its path.
  const gatewayOnlyLocation = (entry: Record<string, unknown> | undefined) => {
    const location = readStringField(entry, "location");
    const dir = gatewayOnly.get(readStringField(entry, "name") ?? "");
    return location && dir && path.dirname(location) === dir ? location : undefined;
  };
  if (toolName === "skills_search" && Array.isArray(details.skills)) {
    const skills = details.skills.map((hit: unknown) => {
      const entry = asOptionalRecord(hit);
      return gatewayOnlyLocation(entry) ? { ...entry, location: undefined } : hit;
    });
    return { ...result, content: [{ type: "text", text: JSON.stringify({ ...details, skills }) }] };
  }
  const location = gatewayOnlyLocation(details);
  const header = `Skill location: ${location}\nResolve relative resource paths from the directory containing this SKILL.md.\n`;
  const [item] = result.content;
  if (
    toolName !== "skills_read" ||
    !location ||
    item?.type !== "text" ||
    !item.text.startsWith(header)
  ) {
    return result;
  }
  const rest = item.text.slice(header.length);
  const files = await fs.readdir(path.dirname(location)).catch(() => []);
  const text = files.some((file) => file !== "SKILL.md")
    ? `Its supporting files are stored on the Gateway and cannot be opened from this machine.\n${rest}`
    : rest.replace(/^\n/u, "");
  return { ...result, content: [{ type: "text", text }] };
}

function enforceWholeSkillResult(
  toolName: string,
  result: AgentToolResult<unknown>,
  budget: ToolResultBudget,
  originalResult: AgentToolResult<unknown>,
): AgentToolResult<unknown> {
  if (toolName !== "skills_read" || isToolResultError(result)) {
    return result;
  }
  const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("");
  const details = asOptionalRecord(originalResult.details);
  const instructions = readStringField(details, "content");
  const [item] = originalResult.content;
  // Generic skill reads can paginate; compare the original body before location redaction.
  // Already-delivered notices have no named instruction record.
  const incomplete =
    readStringField(details, "name") !== undefined &&
    readStringField(details, "location") !== undefined &&
    instructions !== undefined &&
    (item?.type !== "text" || !item.text.endsWith(instructions));
  return !incomplete && toolResultFitsBudget(text, budget)
    ? result
    : failedToolResult(
        `This Codex turn cannot deliver the whole skill within its ${budget.maxChars}-character weighted output budget. No instructions were returned; use a harness with a larger instruction budget.`,
      );
}

/**
 * What one tool-result image may add to the native Codex thread. Codex keeps every
 * image inline and compacts by tokens, so full PNG screenshots (about 0.9 MiB each)
 * filled the inference relay's 32 MiB request limit after 34 of them, with the
 * thread at about 180k tokens. As JPEG under this budget, roughly 190 screenshots
 * fit, so token compaction comes first.
 */
export const CODEX_TOOL_IMAGE_MAX_BYTES = 128 * 1024;

/** Re-encodes oversized images as JPEG at the same pixel size, so coordinates read off them hold. */
export async function compactToolResultImages(
  result: AgentToolResult<unknown>,
): Promise<AgentToolResult<unknown>> {
  if (!result.content.some((item) => item.type === "image" && oversized(item))) {
    return result;
  }
  const content = await Promise.all(
    result.content.map(async (item) =>
      item.type === "image" && oversized(item) ? await compactImage(item) : item,
    ),
  );
  return { ...result, content };
}

// Base64 carries 3 bytes in 4 characters.
const oversized = (image: ImageContent) =>
  Math.floor((image.data.length * 3) / 4) > CODEX_TOOL_IMAGE_MAX_BYTES;

async function compactImage(image: ImageContent): Promise<ImageContent> {
  try {
    const buffer = Buffer.from(image.data, "base64");
    const meta = await getImageMetadata(buffer);
    if (!meta) {
      return image;
    }
    let smallest: Buffer | undefined;
    for (const quality of IMAGE_REDUCE_QUALITY_STEPS) {
      const jpeg = await resizeToJpeg({
        buffer,
        maxSide: Math.max(meta.width, meta.height),
        quality,
        withoutEnlargement: true,
      });
      if (!smallest || jpeg.byteLength < smallest.byteLength) {
        smallest = jpeg;
      }
      if (jpeg.byteLength <= CODEX_TOOL_IMAGE_MAX_BYTES) {
        break;
      }
    }
    return smallest && smallest.byteLength < buffer.byteLength
      ? { type: "image", data: smallest.toString("base64"), mimeType: "image/jpeg" }
      : image;
  } catch (error) {
    // Without an image backend, or for bytes it cannot decode, the image goes as it came.
    embeddedAgentLog.warn("codex tool image kept at its original size", {
      error: error instanceof Error ? error.name : typeof error,
    });
    return image;
  }
}

/** The shared tool-result bound already ran in the invocation owner; this only converts. */
export function convertToolContents(
  content: Array<TextContent | ImageContent>,
): CodexDynamicToolCallOutputContentItem[] {
  return content.map(convertToolContent);
}

function convertToolContent(
  content: TextContent | ImageContent,
): CodexDynamicToolCallOutputContentItem {
  if (content.type === "text") {
    return { type: "inputText", text: content.text };
  }
  const imageUrl = sanitizeInlineImageDataUrl(`data:${content.mimeType};base64,${content.data}`);
  return imageUrl
    ? { type: "inputImage", imageUrl }
    : { type: "inputText", text: invalidInlineImageText("codex dynamic tool") };
}
