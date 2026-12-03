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
  estimateToolResultTextChars,
  resolveLiveToolResultMaxChars,
  sliceToolResultTextToBudget,
} from "openclaw/plugin-sdk/text-utility-runtime";
import { failedToolResult } from "./dynamic-tool-response-state.js";
import { invalidInlineImageText } from "./image-payload-sanitizer.js";
import type { CodexDynamicToolCallOutputContentItem } from "./protocol.js";

/** One bridge's weighted output budget and its skill-result presentation. */
export function createCodexToolResultPresentation(
  context:
    | { contextWindowTokens?: number; gatewayOnlySkillDirs?: ReadonlyMap<string, string> }
    | undefined,
) {
  const contextWindowTokens = context?.contextWindowTokens;
  const maxChars =
    contextWindowTokens !== undefined && contextWindowTokens > 0
      ? Math.max(1, resolveLiveToolResultMaxChars({ contextWindowTokens }))
      : DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS;
  const presentSkillResult = async (toolName: string, result: AgentToolResult<unknown>) =>
    enforceWholeSkillResult(
      toolName,
      await withoutGatewayOnlySkillLocation(toolName, result, context?.gatewayOnlySkillDirs),
      maxChars,
    );
  return { maxChars, presentSkillResult };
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
  maxChars: number,
): AgentToolResult<unknown> {
  if (toolName !== "skills_read" || isToolResultError(result)) {
    return result;
  }
  const budget = result.content.reduce(
    (total, item) => total + (item.type === "text" ? estimateToolResultTextChars(item.text) : 0),
    0,
  );
  return budget <= maxChars
    ? result
    : failedToolResult(
        `This Codex turn cannot deliver the whole skill within its ${maxChars}-character weighted output budget. No instructions were returned; use a harness with a larger instruction budget.`,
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

export function convertToolContents(
  rawContent: Array<TextContent | ImageContent>,
  maxChars: number,
): CodexDynamicToolCallOutputContentItem[] {
  const content = rawContent;
  const totalTextChars = content.reduce(
    (total, item) => total + (item.type === "text" ? item.text.length : 0),
    0,
  );
  const totalTextBudget = content.reduce(
    (total, item) => total + (item.type === "text" ? estimateToolResultTextChars(item.text) : 0),
    0,
  );
  if (totalTextBudget <= maxChars) {
    return content.map(convertToolContent);
  }
  const noticeText = `...(OpenClaw truncated dynamic tool result: original ${totalTextChars} chars, weighted budget ${maxChars}; rerun with narrower args.)`;
  const notice = `\n${noticeText}`;
  const noticeChars = estimateToolResultTextChars(notice);
  const textBudget = Math.max(0, maxChars - noticeChars);
  let remainingTextBudget = textBudget;
  let appendedNotice = false;
  const output: CodexDynamicToolCallOutputContentItem[] = [];
  for (const item of content) {
    if (item.type !== "text") {
      output.push(convertToolContent(item));
      continue;
    }
    if (appendedNotice) {
      continue;
    }
    if (noticeChars >= maxChars) {
      output.push({ type: "inputText", text: sliceToolResultTextToBudget(noticeText, maxChars) });
      appendedNotice = true;
      continue;
    }
    const text = sliceToolResultTextToBudget(item.text, remainingTextBudget);
    remainingTextBudget -= estimateToolResultTextChars(text);
    const shouldAppendNotice = remainingTextBudget <= 0 || text.length < item.text.length;
    if (shouldAppendNotice) {
      // The notice budget is reserved before slicing text, so the combined
      // result is already bounded without another boundary-sensitive cut.
      output.push({ type: "inputText", text: `${text.trimEnd()}${notice}` });
      appendedNotice = true;
    } else if (text.length > 0) {
      output.push({ type: "inputText", text });
    }
  }
  if (!appendedNotice) {
    output.push({ type: "inputText", text: sliceToolResultTextToBudget(noticeText, maxChars) });
  }
  return output;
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
