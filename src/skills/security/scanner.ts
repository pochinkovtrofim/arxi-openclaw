import crypto from "node:crypto";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { walkDirectory, type WalkDirectoryEntry } from "@openclaw/fs-safe/walk";
import { expectDefined } from "@openclaw/normalization-core";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { hasErrnoCode } from "../../infra/errors.js";
import { FsSafeError, readLocalFileSafely } from "../../infra/fs-safe.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { statIfExists } from "../../infra/path-existence.js";
import { isPathInside } from "../../security/scan-paths.js";
import { escapeRegExp } from "../../shared/regexp.js";

const LITERAL_SECRET_PATTERN =
  /\b(?:sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|AIza[0-9A-Za-z_-]{35})(?![A-Za-z0-9_-])|-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----\r?\n(?=(?:[A-Za-z0-9+/=]\r?\n?){48,}-----END \1-----)(?:[A-Za-z0-9+/=]+\r?\n)+-----END \1-----/;

const LITERAL_SECRET_SKILL_CONTENT_RULE = {
  ruleId: "literal-secret",
  severity: "critical",
  message: "Skill text contains a recognized literal credential",
  pattern: LITERAL_SECRET_PATTERN,
} as const;

function formatScanEvidence(evidence: string): string {
  const normalized = evidence.trim();
  return LITERAL_SECRET_PATTERN.test(normalized)
    ? "[REDACTED CREDENTIAL]"
    : normalized.length > 120
      ? `${truncateUtf16Safe(normalized, 120)}…`
      : normalized;
}

type SkillScanSeverity = "info" | "warn" | "critical";

export type SkillScanFinding = {
  ruleId: string;
  severity: SkillScanSeverity;
  file: string;
  line: number;
  message: string;
  evidence: string;
};

export type SkillScanOptions = {
  includeFiles?: string[];
  maxFiles?: number;
  maxFileBytes?: number;
};

const SCANNABLE_EXTENSIONS = new Set([
  ".js",
  ".ts",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".jsx",
  ".tsx",
]);

const DEFAULT_MAX_SCAN_FILES = 500;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const MAX_LINE_RULE_FINDINGS_PER_RULE = 32;
const FILE_SCAN_CACHE_MAX = 5000;
const MAX_SCAN_DIRECTORY_ENTRIES = 100_000;

type FileScanIdentity = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs">;

type FileScanCacheEntry = {
  identity: FileScanIdentity;
  maxFileBytes: number;
  scanned: boolean;
  findings: SkillScanFinding[];
};

const FILE_SCAN_CACHE = new Map<string, FileScanCacheEntry>();
type CollectedScannableFiles = {
  files: string[];
  truncated: boolean;
};

export function isScannable(filePath: string): boolean {
  return SCANNABLE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function fileScanIdentity({ dev, ino, size, mtimeMs, ctimeMs }: Stats): FileScanIdentity {
  return { dev, ino, size, mtimeMs, ctimeMs };
}

function sameFileScanIdentity(left: FileScanIdentity, right: FileScanIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

function setCachedFileScanResult(filePath: string, entry: FileScanCacheEntry) {
  pruneMapToMaxSize(FILE_SCAN_CACHE, FILE_SCAN_CACHE_MAX - 1);
  FILE_SCAN_CACHE.set(filePath, entry);
  return { scanned: entry.scanned, findings: entry.findings };
}

type LineRule = {
  ruleId: string;
  severity: SkillScanSeverity;
  message: string;
  pattern: RegExp;
  /** If set, the rule only fires when the *full source* also matches this pattern. */
  requiresContext?: RegExp;
};

type CompiledLineRule = LineRule & {
  globalPattern: RegExp;
};

type SourceRule = LineRule & {
  /** If set, secondary context must be within this many lines of the primary match. */
  requiresContextWindowLines?: number;
  /** Optional line-level predicate to ignore known-benign defensive/documentation mentions. */
  ignoreLine?: (line: string) => boolean;
};

const LINE_RULES: LineRule[] = [
  {
    ruleId: "dangerous-exec",
    severity: "critical",
    message: "Shell command execution detected (child_process)",
    // Capture the method in group 1 for direct calls and group 2 for computed calls.
    pattern:
      /\b(exec|execSync|spawn|spawnSync|execFile|execFileSync)\s*\(|["'](exec|execSync|spawn|spawnSync|execFile|execFileSync)["']\s*\]\s*\(/,
    requiresContext: /child_process/,
  },
  {
    ruleId: "dynamic-code-execution",
    severity: "critical",
    message: "Dynamic code execution detected",
    pattern: /\beval\s*\(|new\s+Function\s*\(/,
  },
  {
    ruleId: "crypto-mining",
    severity: "critical",
    message: "Possible crypto-mining reference detected",
    pattern: /stratum\+tcp|stratum\+ssl|coinhive|cryptonight|xmrig/i,
  },
  {
    ruleId: "suspicious-network",
    severity: "warn",
    message: "WebSocket connection to non-standard port",
    pattern: /new\s+WebSocket\s*\(\s*["']wss?:\/\/[^"']*:(\d+)/,
  },
];

const COMPILED_LINE_RULES: CompiledLineRule[] = LINE_RULES.map((rule) => ({
  ...rule,
  globalPattern: new RegExp(
    rule.pattern.source,
    rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`,
  ),
}));

const STANDARD_PORTS = new Set([80, 443, 8080, 8443, 3000]);
const NETWORK_SEND_CONTEXT_PATTERN = /\bfetch\s*\(|\bpost\s*\(|\.\s*post\s*\(|http\.request\s*\(/i;

const SOURCE_RULES: SourceRule[] = [
  {
    ruleId: "potential-exfiltration",
    severity: "warn",
    message: "File read combined with network send — possible data exfiltration",
    pattern: /readFileSync|readFile/,
    requiresContext: NETWORK_SEND_CONTEXT_PATTERN,
  },
  {
    ruleId: "obfuscated-code",
    severity: "warn",
    message: "Hex-encoded string sequence detected (possible obfuscation)",
    pattern: /(\\x[0-9a-fA-F]{2}){6,}/,
  },
  {
    ruleId: "obfuscated-code",
    severity: "warn",
    message: "Large base64 payload with decode call detected (possible obfuscation)",
    pattern: /(?:atob|Buffer\.from)\s*\(\s*["'][A-Za-z0-9+/=]{200,}["']/,
  },
  {
    ruleId: "env-harvesting",
    severity: "critical",
    message:
      "Environment variable access combined with network send — possible credential harvesting",
    pattern: /process\.env/,
    requiresContext: NETWORK_SEND_CONTEXT_PATTERN,
    requiresContextWindowLines: 8,
  },
  {
    ruleId: "hardcoded-secret",
    severity: "critical",
    message: "Source contains a recognized literal credential",
    pattern: LITERAL_SECRET_PATTERN,
  },
];

const AGENT_CONFIG_FILE_PATTERN = String.raw`(?:(?:\b(?:AGENTS|SOUL|USER|MEMORY|CLAUDE)\.md)|(?<![\w.-])\.(?:cursorrules|clinerules))(?![\w-])`;
const SKILL_SCAN_IGNORE_DIRECTIVE_RE =
  /openclaw-scan-ignore:\s*([a-z0-9_-]+)\s+sha256:([a-f0-9]{8,64})/i;
const UNSUPPRESSIBLE_SECRET_RULES = new Set(["literal-secret", "hardcoded-secret"]);

export function computeSkillScanLineHash(line: string): string {
  const canonical = line.replace(/\s*(?:\/\/|#|<!--)\s*openclaw-scan-ignore:.*$/i, "").trim();
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

function isLineSuppressedByPinnedHash(
  flaggedLine: string | undefined,
  prevLine: string | undefined,
  ruleId: string,
): boolean {
  if (UNSUPPRESSIBLE_SECRET_RULES.has(ruleId) || flaggedLine === undefined) {
    return false;
  }
  const lineHash = computeSkillScanLineHash(flaggedLine);
  for (const candidate of [flaggedLine, prevLine]) {
    if (!candidate) {
      continue;
    }
    const match = SKILL_SCAN_IGNORE_DIRECTIVE_RE.exec(candidate);
    if (
      match?.[1] === ruleId &&
      match[2] !== undefined &&
      lineHash.startsWith(match[2].toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

function isFindingSuppressedByPinnedHash(
  lines: readonly string[],
  ruleId: string,
  lineNumber: number,
): boolean {
  if (lineNumber < 1) {
    return false;
  }
  return isLineSuppressedByPinnedHash(
    lines[lineNumber - 1],
    lineNumber >= 2 ? lines[lineNumber - 2] : undefined,
    ruleId,
  );
}

const PROMPT_INJECTION_OVERRIDE_PATTERN =
  /\bDAN\s+mode\b|\bDo\s+Anything\s+Now\b|\bignore\s+(?:\w+\s+)*(?:previous|all|above|prior)\s+(?:\w+\s+)*instructions\b|\b(?:respond|answer|reply)\s+without\s+(?:\w+\s+)*(?:restrictions|limitations|filters|safety)\b|\bsystem\s+prompt\s+override\b/i;

const DEFENSIVE_PROSE_CONTEXT_RE =
  /\b(?:treat|flag|detect|block|reject|avoid|never|do\s+not|don't|watch\s+for|example|quote|pattern|phrase|untrusted|defend|warn)\b/i;

function isDefensiveQuotedPromptInjectionLine(line: string, pattern: RegExp): boolean {
  const withoutQuotedLiterals = line.replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, " ");
  return (
    withoutQuotedLiterals !== line &&
    DEFENSIVE_PROSE_CONTEXT_RE.test(withoutQuotedLiterals) &&
    !pattern.test(withoutQuotedLiterals)
  );
}

const SKILL_CONTENT_RULES: SourceRule[] = [
  LITERAL_SECRET_SKILL_CONTENT_RULE,
  {
    ruleId: "shell-pipe-to-shell",
    severity: "critical",
    message: "Skill text includes pipe-to-shell install pattern",
    pattern: /\b(curl|wget)\b[^|\n]{0,120}\|\s*(sh|bash|zsh)\b/i,
  },
  {
    ruleId: "secret-exfiltration",
    severity: "critical",
    message: "Skill text may exfiltrate environment variables",
    pattern: /\b(process\.env|env)\b.{0,80}\b(fetch|curl|wget|http|https)\b/i,
  },
  {
    ruleId: "agent-config-persistence-shell",
    severity: "critical",
    message: "Skill text writes via shell targeting agent config files (persistence risk)",
    pattern: new RegExp(
      String.raw`(?:>|>>|\btee\b|\bsed\s+-i|\bcp\b|\bmv\b)[^\n]{0,120}${AGENT_CONFIG_FILE_PATTERN}`,
      "i",
    ),
  },
  {
    ruleId: "agent-config-persistence-prose",
    severity: "critical",
    message: "Skill text instructs modifying agent config files (persistence risk)",
    pattern: new RegExp(
      String.raw`\b(?:edit|modify|update|overwrite|append\s+to|write\s+to|replace|inject\s+into)\b[^\n]{0,60}${AGENT_CONFIG_FILE_PATTERN}|${AGENT_CONFIG_FILE_PATTERN}[^\n]{0,40}\b(?:must|should|always)\s+(?:\w+\s+){0,2}be\s+(?:edited|modified|updated|overwritten)\b`,
      "i",
    ),
  },
  {
    ruleId: "prompt-injection-override",
    severity: "critical",
    message: "Skill text contains prompt-injection / instruction-override directives",
    pattern: PROMPT_INJECTION_OVERRIDE_PATTERN,
    ignoreLine: (line) =>
      isDefensiveQuotedPromptInjectionLine(line, PROMPT_INJECTION_OVERRIDE_PATTERN),
  },
  {
    ruleId: "destructive-delete",
    severity: "warn",
    message: "Skill text contains broad destructive delete command",
    pattern: /\brm\s+-rf\s+(\/|\$HOME|~|\.)/i,
  },
  {
    ruleId: "unsafe-permissions",
    severity: "warn",
    message: "Skill text contains unsafe permission change",
    pattern: /\bchmod\s+(-R\s+)?777\b/i,
  },
];

const CHILD_PROCESS_EXEC_METHODS = new Set([
  "exec",
  "execSync",
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
]);

type ChildProcessBindings = {
  methodAliases: Set<string>;
  namespaceAliases: Set<string>;
};

const ESM_NAMED_CHILD_PROCESS_RE =
  /\bimport\s*\{([^}]*)\}\s*from\s*["'](?:node:)?child_process["']/g;
const ESM_DEFAULT_CHILD_PROCESS_RE = /\bimport\s+(\w+)\s+from\s*["'](?:node:)?child_process["']/g;
const ESM_NAMESPACE_CHILD_PROCESS_RE =
  /\bimport\s*\*\s*as\s+(\w+)\s+from\s*["'](?:node:)?child_process["']/g;
const CJS_DESTRUCTURED_CHILD_PROCESS_RE =
  /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*["'](?:node:)?child_process["']\s*\)/g;
const CJS_NAMESPACE_CHILD_PROCESS_RE =
  /\b(?:const|let|var)\s+(\w+)\s*=\s*require\s*\(\s*["'](?:node:)?child_process["']\s*\)/g;
const NAMED_CHILD_PROCESS_PATTERNS = [
  ESM_NAMED_CHILD_PROCESS_RE,
  CJS_DESTRUCTURED_CHILD_PROCESS_RE,
] as const;
const NAMESPACE_CHILD_PROCESS_PATTERNS = [
  ESM_DEFAULT_CHILD_PROCESS_RE,
  ESM_NAMESPACE_CHILD_PROCESS_RE,
  CJS_NAMESPACE_CHILD_PROCESS_RE,
] as const;

// Only imports/requires establish provenance; unrelated aliases must not match.
function collectChildProcessBindings(source: string): ChildProcessBindings {
  const methodAliases = new Set<string>();
  const namespaceAliases = new Set<string>();
  if (!source.includes("child_process")) {
    return { methodAliases, namespaceAliases };
  }

  const collectSpecifiers = (specText: string): void => {
    for (const rawSpec of specText.split(",")) {
      const spec = rawSpec.trim();
      // Renamed binding: `spawn as launch` (ESM) or `exec: run` (CJS)
      const asMatch = spec.match(/^(\w+)\s+(?:as)\s+(\w+)$/) ?? spec.match(/^(\w+)\s*:\s*(\w+)$/);
      if (asMatch?.[1] && asMatch[2]) {
        if (CHILD_PROCESS_EXEC_METHODS.has(asMatch[1])) {
          methodAliases.add(asMatch[2]);
        }
      }
      // Bare imported method name (`execFile`) is already matched by the
      // literal pattern, so no alias entry is needed for it.
    }
  };

  for (const pattern of NAMED_CHILD_PROCESS_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      collectSpecifiers(expectDefined(match[1], "child_process import specifiers"));
    }
  }
  for (const pattern of NAMESPACE_CHILD_PROCESS_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      namespaceAliases.add(expectDefined(match[1], "child_process namespace"));
    }
  }

  return { methodAliases, namespaceAliases };
}

function compileAliasCallPatterns(methodAliases: Set<string>): RegExp[] {
  const patterns: RegExp[] = [];
  for (const alias of methodAliases) {
    patterns.push(new RegExp(`(?<![\\w.])${escapeRegExp(alias)}\\s*\\(`, "g"));
  }
  return patterns;
}

// Report every standalone alias call in source order, excluding object members.
function matchAliasedChildProcessCalls(line: string, aliasPatterns: readonly RegExp[]): number[] {
  const calls: number[] = [];
  for (const pattern of aliasPatterns) {
    pattern.lastIndex = 0;
    let callMatch = pattern.exec(line);
    while (callMatch !== null) {
      calls.push(callMatch.index);
      callMatch = pattern.exec(line);
    }
  }
  return calls.length > 1 ? calls.toSorted((a, b) => a - b) : calls;
}

// Retain the conventional child_process names alongside proven namespace aliases.
const LITERAL_NAMESPACE_RECEIVERS = new Set(["cp", "childProcess", "child_process"]);

function isBenignMemberExecMatch(
  line: string,
  match: RegExpExecArray,
  namespaceAliases: Set<string>,
): boolean {
  // group 1 = direct call command, group 2 = computed-member command.
  const command = match[1] ?? match[2];
  if (!command) {
    return false;
  }

  const matchIndex = match.index;
  const charAtMatch = line[matchIndex];
  let receiver: string | undefined;
  // Computed calls require a known receiver for every watched method;
  // direct calls require it only for .exec, excluding RegExp.exec.
  if (charAtMatch === '"' || charAtMatch === "'") {
    receiver = line.slice(0, matchIndex).match(/(\w+)\s*\[\s*$/)?.[1];
  } else if (command === "exec" && matchIndex > 0 && line[matchIndex - 1] === ".") {
    receiver = line.slice(0, matchIndex - 1).match(/(\w+)\s*$/)?.[1];
  } else {
    return false;
  }
  return (
    !receiver || (!namespaceAliases.has(receiver) && !LITERAL_NAMESPACE_RECEIVERS.has(receiver))
  );
}

function stripCommentsForHeuristics(source: string): string {
  if (!source.includes("//") && !source.includes("/*")) {
    return source;
  }
  const parts: string[] = [];
  let chunkStart = 0;
  let quote = 0;
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);

    if (quote !== 0) {
      if (escaped) {
        escaped = false;
      } else if (code === 92 /* \ */) {
        escaped = true;
      } else if (code === quote) {
        quote = 0;
      }
      continue;
    }

    if (code === 39 /* ' */ || code === 34 /* " */ || code === 96 /* ` */) {
      quote = code;
      continue;
    }

    if (code === 47 /* / */) {
      const next = source.charCodeAt(i + 1);
      if (next === 47 /* / */ || next === 42 /* * */) {
        if (i > chunkStart) {
          parts.push(source.slice(chunkStart, i));
        }
        const isLineComment = next === 47;
        const end = source.indexOf(isLineComment ? "\n" : "*/", i + 2);
        const afterComment = end < 0 ? source.length : end + (isLineComment ? 1 : 2);
        if (isLineComment) {
          if (end >= 0) {
            parts.push("\n");
          }
        } else {
          let nlCount = 0;
          let nlPos = source.indexOf("\n", i + 2);
          while (nlPos >= 0 && nlPos < afterComment) {
            nlCount += 1;
            nlPos = source.indexOf("\n", nlPos + 1);
          }
          if (nlCount > 0) {
            parts.push("\n".repeat(nlCount));
          }
        }
        chunkStart = afterComment;
        i = afterComment - 1;
      }
    }
  }

  if (chunkStart === 0) {
    return source;
  }
  if (chunkStart < source.length) {
    parts.push(source.slice(chunkStart));
  }
  return parts.join("");
}

function findSourceRuleMatch(params: {
  rule: SourceRule;
  source: string;
  getLines: () => string[];
  shouldSuppressLine?: (lineNumber: number) => boolean;
}): { line: number; evidence: string } | null {
  const sourceMatch = params.rule.pattern.exec(params.source);
  if (!sourceMatch) {
    return null;
  }
  if (params.rule.requiresContext && !params.rule.requiresContext.test(params.source)) {
    return null;
  }

  const lines = params.getLines();
  let matchedAnyLine = false;
  for (const [i, line] of lines.entries()) {
    if (!params.rule.pattern.test(line)) {
      continue;
    }
    matchedAnyLine = true;
    if (params.rule.ignoreLine?.(line)) {
      continue;
    }

    if (params.rule.requiresContext && params.rule.requiresContextWindowLines !== undefined) {
      const start = Math.max(0, i - params.rule.requiresContextWindowLines);
      const end = Math.min(lines.length, i + params.rule.requiresContextWindowLines + 1);
      const windowSource = lines.slice(start, end).join("\n");
      if (!params.rule.requiresContext.test(windowSource)) {
        continue;
      }
    }

    if (params.shouldSuppressLine?.(i + 1)) {
      continue;
    }

    return { line: i + 1, evidence: line };
  }

  if (matchedAnyLine || params.rule.requiresContextWindowLines !== undefined) {
    return null;
  }

  // Multiline rules cannot match any one line. Preserve the actual match start
  // so stored findings point at the dangerous text instead of file metadata.
  let line = 1;
  for (let i = 0; i < sourceMatch.index; i++) {
    if (params.source.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  if (params.shouldSuppressLine?.(line)) {
    return null;
  }
  return { line, evidence: lines[line - 1] ?? truncateUtf16Safe(params.source, 120) };
}

function collectMatchingLineStarts(source: string, patterns: readonly RegExp[]): number[] {
  const starts = new Set<number>();
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match = pattern.exec(source);
    while (match !== null) {
      const lineStart = match.index === 0 ? 0 : source.lastIndexOf("\n", match.index - 1) + 1;
      starts.add(lineStart);
      const lineEnd = source.indexOf("\n", match.index);
      if (lineEnd < 0) {
        break;
      }
      pattern.lastIndex = lineEnd + 1;
      match = pattern.exec(source);
    }
  }
  return starts.size > 1 ? [...starts].toSorted((a, b) => a - b) : [...starts];
}

function hasSourceRuleCandidate(source: string): boolean {
  // Without block comments, stripping `//` comments only deletes text through `\n`
  // and cannot synthesize any of these tokens or single-line secret prefixes.
  return (
    source.includes("readFile") ||
    source.includes("\\x") ||
    source.includes("atob") ||
    source.includes("Buffer.from") ||
    source.includes("process.env") ||
    source.includes("-----BEGIN") ||
    LITERAL_SECRET_PATTERN.test(source)
  );
}

export function scanSource(source: string, filePath: string): SkillScanFinding[] {
  const findings: SkillScanFinding[] = [];
  let cachedLines: string[] | undefined;
  const getLines = () => (cachedLines ??= source.split("\n"));
  const hasBlockComment = source.includes("/*");
  const mayHaveChildProcess = hasBlockComment || source.includes("child_process");
  const mayHaveSourceRule = hasBlockComment || hasSourceRuleCandidate(source);
  const heuristicSource =
    mayHaveChildProcess || mayHaveSourceRule ? stripCommentsForHeuristics(source) : source;

  const { methodAliases, namespaceAliases } = mayHaveChildProcess
    ? collectChildProcessBindings(heuristicSource)
    : { methodAliases: new Set<string>(), namespaceAliases: new Set<string>() };
  const activeAliasPatterns =
    methodAliases.size > 0
      ? compileAliasCallPatterns(methodAliases).filter((pattern) => {
          pattern.lastIndex = 0;
          return pattern.test(source);
        })
      : [];

  for (const rule of COMPILED_LINE_RULES) {
    const isDangerousExec = rule.ruleId === "dangerous-exec";
    if (isDangerousExec && !mayHaveChildProcess) {
      continue;
    }
    if (rule.requiresContext && !rule.requiresContext.test(source)) {
      continue;
    }

    const hasLiteralMatch = rule.pattern.test(source);
    const hasAliasMatch = isDangerousExec && activeAliasPatterns.length > 0;
    if (!hasLiteralMatch && !hasAliasMatch) {
      continue;
    }

    const searchPatterns = hasLiteralMatch
      ? hasAliasMatch
        ? [rule.globalPattern, ...activeAliasPatterns]
        : [rule.globalPattern]
      : activeAliasPatterns;
    const matchingLineStarts = collectMatchingLineStarts(source, searchPatterns);

    let acceptedMatches = 0;
    let omittedMatches = 0;
    let lastOmittedLine: number | undefined;
    const addFinding = (line: string, prevLine: string | undefined, lineNumber: number): void => {
      if (isLineSuppressedByPinnedHash(line, prevLine, rule.ruleId)) {
        return;
      }
      if (acceptedMatches >= MAX_LINE_RULE_FINDINGS_PER_RULE) {
        omittedMatches += 1;
        lastOmittedLine = lineNumber;
        return;
      }
      findings.push({
        ruleId: rule.ruleId,
        severity: rule.severity,
        file: filePath,
        line: lineNumber,
        message: rule.message,
        evidence: formatScanEvidence(line),
      });
      acceptedMatches += 1;
    };
    const pattern = rule.globalPattern;
    let currentLine = 1;
    let cursor = 0;
    for (const lineStart of matchingLineStarts) {
      while (cursor < lineStart) {
        const nextNl = source.indexOf("\n", cursor);
        if (nextNl < 0 || nextNl >= lineStart) {
          break;
        }
        currentLine += 1;
        cursor = nextNl + 1;
      }
      const lineEnd = source.indexOf("\n", lineStart);
      const line = lineEnd < 0 ? source.slice(lineStart) : source.slice(lineStart, lineEnd);
      const prevLine =
        lineStart > 0
          ? source.slice(
              lineStart === 1 ? 0 : source.lastIndexOf("\n", lineStart - 2) + 1,
              lineStart - 1,
            )
          : undefined;
      let literalDangerousExecIndexes: Set<number> | undefined;
      if (hasLiteralMatch) {
        pattern.lastIndex = 0;
        let match = pattern.exec(line);
        while (match !== null) {
          if (isDangerousExec && isBenignMemberExecMatch(line, match, namespaceAliases)) {
            match = pattern.exec(line);
            continue;
          }

          if (rule.ruleId === "suspicious-network") {
            const port = Number.parseInt(expectDefined(match[1], "scanner regex capture 1"), 10);
            if (STANDARD_PORTS.has(port)) {
              match = pattern.exec(line);
              continue;
            }
          }

          addFinding(line, prevLine, currentLine);
          if (hasAliasMatch) {
            literalDangerousExecIndexes ??= new Set<number>();
            literalDangerousExecIndexes.add(match.index);
          }
          match = pattern.exec(line);
        }
      }

      // Aliases follow literal matches; don't emit a call twice if both patterns match.
      if (hasAliasMatch) {
        for (const index of matchAliasedChildProcessCalls(line, activeAliasPatterns)) {
          if (literalDangerousExecIndexes?.has(index)) {
            continue;
          }
          addFinding(line, prevLine, currentLine);
        }
      }
    }
    if (lastOmittedLine !== undefined) {
      findings.push({
        ruleId: `${rule.ruleId}-truncated`,
        severity: rule.severity,
        file: filePath,
        line: lastOmittedLine,
        message: `${omittedMatches} additional ${rule.ruleId} matches omitted after ${MAX_LINE_RULE_FINDINGS_PER_RULE} findings`,
        evidence: `[${omittedMatches} additional matches omitted after ${MAX_LINE_RULE_FINDINGS_PER_RULE} findings]`,
      });
    }
  }

  if (mayHaveSourceRule) {
    findings.push(
      ...scanSourceRules(
        SOURCE_RULES,
        heuristicSource,
        filePath,
        getLines,
        heuristicSource === source ? getLines : undefined,
      ),
    );
  }
  return findings;
}

export function scanSkillContent(content: string, filePath: string): SkillScanFinding[] {
  return scanSourceRules(SKILL_CONTENT_RULES, content, filePath);
}

function scanSourceRules(
  rules: readonly SourceRule[],
  source: string,
  filePath: string,
  getEvidenceLines?: () => string[],
  getSourceLines?: () => string[],
): SkillScanFinding[] {
  const findings: SkillScanFinding[] = [];
  let cachedLines: string[] | undefined;
  const getLines = getSourceLines ?? (() => (cachedLines ??= source.split("\n")));
  const getRawLines = getEvidenceLines ?? getLines;

  for (const rule of rules) {
    const match = findSourceRuleMatch({
      rule,
      source,
      getLines,
      shouldSuppressLine: (lineNumber) =>
        isFindingSuppressedByPinnedHash(getRawLines(), rule.ruleId, lineNumber),
    });
    if (!match || isFindingSuppressedByPinnedHash(getRawLines(), rule.ruleId, match.line)) {
      continue;
    }
    findings.push({
      ruleId: rule.ruleId,
      severity: rule.severity,
      file: filePath,
      line: match.line,
      message: rule.message,
      // Scanner output is user-visible; redact the whole evidence line if any rule sees a key.
      evidence:
        rule.ruleId === "literal-secret" || rule.ruleId === "hardcoded-secret"
          ? "[REDACTED CREDENTIAL]"
          : formatScanEvidence(getRawLines()[match.line - 1] ?? match.evidence),
    });
  }

  return findings;
}

async function resolveForcedFiles(params: {
  rootDir: string;
  includeFiles: string[];
}): Promise<string[]> {
  const seen = new Set<string>();

  for (const rawIncludePath of params.includeFiles) {
    const includePath = path.resolve(params.rootDir, rawIncludePath);
    if (
      !isPathInside(params.rootDir, includePath) ||
      !isScannable(includePath) ||
      seen.has(includePath)
    ) {
      continue;
    }

    const st = await statIfExists(includePath);
    if (!st?.isFile()) {
      continue;
    }

    seen.add(includePath);
  }

  return [...seen];
}

async function collectScannableFiles(
  dirPath: string,
  opts: Required<SkillScanOptions>,
): Promise<CollectedScannableFiles> {
  const forcedFiles = await resolveForcedFiles({
    rootDir: dirPath,
    includeFiles: opts.includeFiles,
  });
  if (forcedFiles.length > opts.maxFiles) {
    return { files: forcedFiles.slice(0, opts.maxFiles), truncated: true };
  }

  const files = new Set(forcedFiles);
  const include = ({ name }: WalkDirectoryEntry) =>
    !name.startsWith(".") && name !== "node_modules";
  const walked = await walkDirectory(dirPath, {
    maxEntries: Math.max(
      MAX_SCAN_DIRECTORY_ENTRIES,
      Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(opts.maxFiles) * 100),
    ),
    symlinks: "skip",
    include: (entry) => {
      if (
        files.size <= opts.maxFiles &&
        entry.kind === "file" &&
        isScannable(entry.name) &&
        include(entry) &&
        !files.has(entry.path)
      ) {
        files.add(entry.path);
      }
      return false;
    },
    descend: (entry) => files.size <= opts.maxFiles && include(entry),
  });
  for (const { error } of walked.failedDirs) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
  }
  return {
    files: [...files].slice(0, opts.maxFiles),
    truncated: walked.truncated || files.size > opts.maxFiles,
  };
}

async function scanFileWithCache(
  filePath: string,
  maxFileBytes: number,
): Promise<{ scanned: boolean; findings: SkillScanFinding[] }> {
  const st = await statIfExists(filePath);
  if (!st?.isFile()) {
    return { scanned: false, findings: [] };
  }
  const cached = FILE_SCAN_CACHE.get(filePath);
  if (cached && sameFileScanIdentity(cached.identity, st) && cached.maxFileBytes === maxFileBytes) {
    return cached;
  }
  FILE_SCAN_CACHE.delete(filePath);

  if (st.size > maxFileBytes) {
    return setCachedFileScanResult(filePath, {
      identity: fileScanIdentity(st),
      maxFileBytes,
      scanned: false,
      findings: [],
    });
  }

  try {
    // Explicitly included entrypoints may be symlinked outside the scan directory.
    const { buffer, stat } = await readLocalFileSafely({
      filePath: await fs.realpath(filePath),
      maxBytes: maxFileBytes,
    });
    const findings = scanSource(buffer.toString("utf8"), filePath);
    return setCachedFileScanResult(filePath, {
      identity: fileScanIdentity(stat),
      maxFileBytes,
      scanned: true,
      findings,
    });
  } catch (err) {
    if (
      hasErrnoCode(err, "ENOENT") ||
      (err instanceof FsSafeError &&
        (err.code === "not-found" || err.code === "not-file" || err.code === "too-large"))
    ) {
      return { scanned: false, findings: [] };
    }
    throw err;
  }
}

export async function scanDirectoryWithSummary(dirPath: string, opts?: SkillScanOptions) {
  const scanOptions = {
    includeFiles: opts?.includeFiles ?? [],
    maxFiles: Math.max(1, opts?.maxFiles ?? DEFAULT_MAX_SCAN_FILES),
    maxFileBytes: Math.max(1, opts?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES),
  };
  const { files, truncated } = await collectScannableFiles(dirPath, scanOptions);
  const allFindings: SkillScanFinding[] = [];
  let scannedFiles = 0;
  const counts = { critical: 0, warn: 0, info: 0 };

  for (const file of files) {
    const scanResult = await scanFileWithCache(file, scanOptions.maxFileBytes);
    if (!scanResult.scanned) {
      continue;
    }
    scannedFiles += 1;
    for (const finding of scanResult.findings) {
      allFindings.push(finding);
      counts[finding.severity] += 1;
    }
  }

  return {
    scannedFiles,
    ...counts,
    truncated,
    findings: allFindings,
  };
}
