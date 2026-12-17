/**
 * System prompt report builder.
 *
 * Session metadata uses this report to account for prompt size, bootstrap file
 * injection, skills, and tool schema footprint without storing raw prompt text.
 */
import {
  splitSystemPromptCacheBoundary,
  SYSTEM_PROMPT_CACHE_BOUNDARY,
} from "@openclaw/ai/internal/shared";
import { getPublishedRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type { SessionSystemPromptReport } from "../config/sessions/types.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { classifyAgentToolSource } from "../plugins/tool-metadata.js";
import { indexFirstByKey } from "../shared/dedupe-by-key.js";
import type { BootstrapInjectionStat } from "./bootstrap-budget.types.js";
import { compactCatalogForSkillRead } from "./system-prompt-skills.js";
import { TOOLING_SECTION_OPENING } from "./system-prompt-tool-list.js";
import type { ToolSearchCatalogEntry } from "./tool-search-types.js";
type PromptReportTool = { name: string; parameters: unknown; description?: string; label?: string };

type ToolReportEntry = SessionSystemPromptReport["tools"]["entries"][number];

// Finalization rebuilds tool objects, while Code Mode updates retained descriptions.
// Cache only the summary digest, with bounded key size and entry count.
const toolSummaryHashCache = new Map<string, string>();
const MAX_TOOL_SUMMARY_HASHES = 512;
const MAX_CACHED_TOOL_SUMMARY_CHARS = 4_096;
const toolSchemaStatsCache = new WeakMap<
  object,
  Pick<ToolReportEntry, "propertiesCount" | "schemaChars" | "schemaHash">
>();

function parseSkillBlocks(skillsPrompt: string): Array<{ name: string; blockChars: number }> {
  // Compact catalogs (`skills_read` sessions) render one `- "<JSON name>"[: description]` line per
  // skill, with decoded descriptions that may quote XML. XML catalogs keep descriptions escaped on
  // their tag line, so no XML line starts with `- "`: the line shape selects the parser.
  const compactEntries = Array.from(
    skillsPrompt.matchAll(/^- ("(?:[^"\\\n]|\\.)*").*$/gmu),
    ([line, quoted = '""']) => {
      const name = String(JSON.parse(quoted)) || "(unknown)";
      return { name: ` ${name}`.slice(1), blockChars: line.length };
    },
  );
  if (compactEntries.length > 0) {
    return compactEntries;
  }
  return Array.from(skillsPrompt.matchAll(/<skill>[\s\S]*?<\/skill>/gi), (match) => {
    const block = match[0];
    const nameStart = block.search(/<name>\s*[^<]+?\s*<\/name>/i);
    const name =
      nameStart < 0
        ? "(unknown)"
        : block.slice(nameStart + 6, block.indexOf("<", nameStart + 6)).trim() || "(unknown)";
    // Flatten a name-sized string before slicing so captures cannot retain the whole catalog.
    return { name: ` ${name}`.slice(1), blockChars: block.length };
  });
}

function buildToolSchemaStats(
  parameters: unknown,
): Pick<ToolReportEntry, "propertiesCount" | "schemaChars" | "schemaHash"> {
  if (!parameters || typeof parameters !== "object") {
    return { schemaChars: 0, schemaHash: sha256Hex(""), propertiesCount: null };
  }
  const cached = toolSchemaStatsCache.get(parameters);
  if (cached) {
    return cached;
  }
  let schemaJson;
  try {
    schemaJson = JSON.stringify(parameters);
  } catch {
    schemaJson = "";
  }
  const properties = (parameters as Record<string, unknown>).properties;
  const stats = {
    schemaChars: schemaJson.length,
    schemaHash: sha256Hex(schemaJson),
    propertiesCount:
      properties && typeof properties === "object" ? Object.keys(properties).length : null,
  };
  // Tool parameter objects are reused across runs; cache their stable size/hash
  // so report generation stays cheap during frequent prompt rebuilds.
  toolSchemaStatsCache.set(parameters, stats);
  return stats;
}

function resolveSummaryHash(summary: string): string {
  if (summary.length > MAX_CACHED_TOOL_SUMMARY_CHARS) {
    return sha256Hex(summary);
  }
  const cached = toolSummaryHashCache.get(summary);
  if (cached !== undefined) {
    return cached;
  }
  const hash = sha256Hex(summary);
  toolSummaryHashCache.set(summary, hash);
  pruneMapToMaxSize(toolSummaryHashCache, MAX_TOOL_SUMMARY_HASHES);
  return hash;
}

function buildToolsEntries(
  tools: PromptReportTool[],
  catalogEntries?: readonly ToolSearchCatalogEntry[],
): SessionSystemPromptReport["tools"]["entries"] {
  const visibleEntries = catalogEntries
    ? indexFirstByKey(
        catalogEntries.filter((entry) => entry.directVisible),
        (entry) => entry.name,
      )
    : undefined;
  return tools.map((tool) => {
    const name = tool.name;
    const summary = tool.description?.trim() || tool.label?.trim() || "";
    const summaryChars = summary.length;
    const schemaStats = buildToolSchemaStats(tool.parameters);
    const catalogEntry = visibleEntries?.get(name);
    const provenance = catalogEntry ?? classifyAgentToolSource(tool);
    return {
      name,
      summaryChars,
      summaryHash: resolveSummaryHash(summary),
      ...schemaStats,
      source: provenance.source,
      sourceName: provenance.sourceName,
      serverName: provenance.mcp?.serverName,
    };
  });
}

const PROJECT_CONTEXT_START = "\n# Project Context\n";
const MUTABLE_PROJECT_CONTEXT_START = "\n# User and Memory Context\n";
const RUNTIME_SECTION_START = "\n## Runtime\n";
const WATCHED_SESSIONS_START = "\n## Watched Sessions\n";

// Arxi renders static workspace files at the head of the suffix below the cache
// boundary (system-prompt.ts) before Tooling, and mutable USER.md/MEMORY.md
// context after static policy/tooling/skills sections before Runtime.
function renderedProjectContextEnd(prompt: string, start: number): number {
  const tooling = prompt.lastIndexOf(`\n${TOOLING_SECTION_OPENING.join("\n")}\n`);
  return tooling > start ? tooling : -1;
}

function renderedTrailingContextEnd(prompt: string, start: number): number {
  const watched = prompt.lastIndexOf(WATCHED_SESSIONS_START);
  const runtime = prompt.lastIndexOf(RUNTIME_SECTION_START);
  const validWatched = watched >= start ? watched : -1;
  const validRuntime = runtime >= start ? runtime : -1;
  if (validWatched !== -1 && (validRuntime === -1 || validWatched < validRuntime)) {
    return validWatched;
  }
  return validRuntime;
}

function buildDeferredToolsReport(
  catalogEntries: readonly ToolSearchCatalogEntry[],
): NonNullable<SessionSystemPromptReport["tools"]["deferred"]> {
  const entries = catalogEntries
    .filter((entry) => !entry.directVisible)
    .map((entry) => {
      // Remote/client schemas may be lazy hostile objects. Only their owner's
      // detached JSON publication can supply a size without traversing them.
      const published = getPublishedRuntimeToolInputSchema(entry.parameters);
      const schemaChars =
        published?.json.length ??
        (entry.source === "openclaw" ? buildToolSchemaStats(entry.parameters).schemaChars : null);
      return {
        name: entry.name,
        source: entry.source,
        sourceName: entry.sourceName,
        serverName: entry.mcp?.serverName,
        schemaChars,
      };
    });
  return {
    entries,
    schemaChars: entries.reduce((sum, entry) => sum + (entry.schemaChars ?? 0), 0),
  };
}

function measureRenderedProjectContextChars(systemPrompt: string): number {
  let total = 0;
  // Project Context ends before the run-scoped capability and catalog instructions
  // (or before Runtime/Watched Sessions when only mutable context files are present).
  const start = systemPrompt.indexOf(PROJECT_CONTEXT_START);
  if (start !== -1) {
    const boundary = systemPrompt.indexOf(
      SYSTEM_PROMPT_CACHE_BOUNDARY,
      start + PROJECT_CONTEXT_START.length,
    );
    const end =
      boundary !== -1
        ? boundary
        : renderedProjectContextEnd(systemPrompt, start) !== -1
          ? renderedProjectContextEnd(systemPrompt, start)
          : renderedTrailingContextEnd(systemPrompt, start + PROJECT_CONTEXT_START.length);
    total += (end === -1 ? systemPrompt.length : end) - start;
  }
  const mutableStart = systemPrompt.lastIndexOf(MUTABLE_PROJECT_CONTEXT_START);
  if (mutableStart !== -1) {
    const mutableEnd = renderedTrailingContextEnd(
      systemPrompt,
      mutableStart + MUTABLE_PROJECT_CONTEXT_START.length,
    );
    total += (mutableEnd === -1 ? systemPrompt.length : mutableEnd) - mutableStart;
  }
  return total;
}

function resolveRenderedSkillsPrompt(systemPrompt: string, skillsPrompt: string): string {
  const input = skillsPrompt.trim();
  if (!input) {
    return "";
  }
  // The renderer places the catalog after this boundary. Workspace examples and
  // provider headings in the stable prefix are not the rendered Skills section.
  const suffix = splitSystemPromptCacheBoundary(systemPrompt)?.dynamicSuffix ?? systemPrompt;
  // Skip static project context files that stand before Tooling/Skills, while keeping
  // Skills searchable when only mutable context files exist after Skills.
  const files = suffix.indexOf(PROJECT_CONTEXT_START);
  const tooling = suffix.lastIndexOf(`\n${TOOLING_SECTION_OPENING.join("\n")}\n`);
  const filesEnd =
    files === -1 || (tooling !== -1 && files > tooling)
      ? 0
      : renderedProjectContextEnd(suffix, files);
  if (filesEnd === -1) {
    return "";
  }
  const prompt = suffix.slice(filesEnd);
  // Callers may pass the stored XML catalog; `skills_read` sessions render a compact form,
  // names only when `skills_search` is usable.
  for (const catalog of new Set([
    input,
    compactCatalogForSkillRead(input, false),
    compactCatalogForSkillRead(input, true),
  ])) {
    for (const heading of prompt.matchAll(/(?:^|\n)## Skills\n/g)) {
      const sectionStart = heading.index + heading[0].length;
      const catalogStart = prompt.indexOf(catalog, sectionStart);
      const nextSection = prompt.indexOf("\n#", sectionStart);
      // Match the whole known catalog, allowing headings inside its descriptions,
      // only when it starts in the rendered Skills section.
      if (catalogStart >= 0 && (nextSection < 0 || catalogStart < nextSection)) {
        return catalog;
      }
    }
  }
  return "";
}

/** Builds the stored report for a rendered system prompt and its inputs. */
export function buildSystemPromptReport(params: {
  source: SessionSystemPromptReport["source"];
  generatedAt: number;
  sessionId?: string;
  sessionKey?: string;
  provider?: string;
  model?: string;
  workspaceDir?: string;
  bootstrapMaxChars: number;
  bootstrapTotalMaxChars?: number;
  bootstrapTruncation?: SessionSystemPromptReport["bootstrapTruncation"];
  sandbox?: SessionSystemPromptReport["sandbox"];
  systemPrompt: string;
  injectedWorkspaceFiles: BootstrapInjectionStat[];
  skillsPrompt: string;
  tools: PromptReportTool[];
  catalogEntries?: readonly ToolSearchCatalogEntry[];
  currentTurn?: SessionSystemPromptReport["currentTurn"];
}): SessionSystemPromptReport {
  const systemPromptChars = params.systemPrompt.length;
  const projectContextChars = measureRenderedProjectContextChars(params.systemPrompt);
  const toolsEntries = buildToolsEntries(params.tools, params.catalogEntries);
  const toolsSchemaChars = toolsEntries.reduce((sum, t) => sum + (t.schemaChars ?? 0), 0);
  const skillsPrompt = resolveRenderedSkillsPrompt(params.systemPrompt, params.skillsPrompt);
  const skillsEntries = parseSkillBlocks(skillsPrompt);

  return {
    source: params.source,
    generatedAt: params.generatedAt,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    provider: params.provider,
    model: params.model,
    workspaceDir: params.workspaceDir,
    bootstrapMaxChars: params.bootstrapMaxChars,
    bootstrapTotalMaxChars: params.bootstrapTotalMaxChars,
    ...(params.bootstrapTruncation ? { bootstrapTruncation: params.bootstrapTruncation } : {}),
    sandbox: params.sandbox,
    systemPrompt: {
      chars: systemPromptChars,
      hash: sha256Hex(params.systemPrompt),
      projectContextChars,
      nonProjectContextChars: Math.max(0, systemPromptChars - projectContextChars),
    },
    ...(params.currentTurn ? { currentTurn: params.currentTurn } : {}),
    injectedWorkspaceFiles: params.injectedWorkspaceFiles,
    skills: {
      promptChars: skillsPrompt.length,
      hash: sha256Hex(skillsPrompt),
      entries: skillsEntries,
    },
    tools: {
      listChars: 0,
      schemaChars: toolsSchemaChars,
      entries: toolsEntries,
      ...(params.catalogEntries
        ? { deferred: buildDeferredToolsReport(params.catalogEntries) }
        : {}),
    },
  };
}
