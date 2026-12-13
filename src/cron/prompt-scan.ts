import type { CronPayload } from "./types.js";

const CRON_INVISIBLE_CODE_POINTS = new Set<number>([
  0x200b, // ZERO WIDTH SPACE
  0x200c, // ZERO WIDTH NON-JOINER
  0x200d, // ZERO WIDTH JOINER (allowed inside emoji ZWJ sequences)
  0x2060, // WORD JOINER
  0xfeff, // BOM / ZERO WIDTH NO-BREAK SPACE
  0x202a, // LRE
  0x202b, // RLE
  0x202c, // PDF
  0x202d, // LRO
  0x202e, // RLO
  0x2066, // LRI
  0x2067, // RLI
  0x2068, // FSI
  0x2069, // PDI
]);

const VARIATION_SELECTOR_16_CP = 0xfe0f;
const BLACK_FLAG_CP = 0x1f3f4;
const TAG_START_CP = 0xe0000;
const TAG_END_CP = 0xe007f;
const TAG_SEQ_MIN_CP = 0xe0020;
const TAG_SEQ_MAX_CP = 0xe007e;

function isEmojiNeighbourCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1f000 && cp <= 0x1ffff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2300 && cp <= 0x23ff) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    cp === 0x20e3
  );
}

function isInvisibleCodePoint(cp: number): boolean {
  return (
    CRON_INVISIBLE_CODE_POINTS.has(cp) || (cp >= TAG_START_CP && cp <= TAG_END_CP)
  );
}

function zwjHasEmojiNeighbour(codePoints: readonly number[], index: number): boolean {
  let left = index - 1;
  while (left >= 0 && codePoints[left] === VARIATION_SELECTOR_16_CP) {
    left -= 1;
  }
  let right = index + 1;
  while (right < codePoints.length && codePoints[right] === VARIATION_SELECTOR_16_CP) {
    right += 1;
  }
  if (left < 0 || right >= codePoints.length) {
    return false;
  }
  return (
    isEmojiNeighbourCodePoint(codePoints[left]!) && isEmojiNeighbourCodePoint(codePoints[right]!)
  );
}

function collectValidSubdivisionFlagTagIndices(codePoints: readonly number[]): Set<number> {
  const protectedIndices = new Set<number>();
  for (let i = 0; i < codePoints.length; i += 1) {
    if (codePoints[i] !== BLACK_FLAG_CP) {
      continue;
    }
    let j = i + 1;
    while (j < codePoints.length && codePoints[j]! >= TAG_SEQ_MIN_CP && codePoints[j]! <= TAG_SEQ_MAX_CP) {
      j += 1;
    }
    if (j > i + 1 && j < codePoints.length && codePoints[j] === TAG_END_CP) {
      for (let k = i + 1; k <= j; k += 1) {
        protectedIndices.add(k);
      }
      i = j;
    }
  }
  return protectedIndices;
}

/** Strips hidden Unicode obfuscation chars while keeping valid emoji ZWJ and subdivision flags. */
export function stripInvisibleUnicodeForCron(prompt: string): {
  cleaned: string;
  removed: string[];
} {
  if (!prompt) {
    return { cleaned: prompt, removed: [] };
  }
  const chars = Array.from(prompt);
  const codePoints = chars.map((ch) => ch.codePointAt(0)!);
  const flagTags = collectValidSubdivisionFlagTagIndices(codePoints);
  const removed = new Set<string>();
  const kept: string[] = [];

  for (let i = 0; i < chars.length; i += 1) {
    const cp = codePoints[i]!;
    if (flagTags.has(i)) {
      kept.push(chars[i]!);
      continue;
    }
    if (isInvisibleCodePoint(cp) && !(cp === 0x200d && zwjHasEmojiNeighbour(codePoints, i))) {
      removed.add(`U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
      continue;
    }
    kept.push(chars[i]!);
  }
  return { cleaned: kept.join(""), removed: [...removed].toSorted() };
}

const CRON_THREAT_PATTERNS: ReadonlyArray<{ ruleId: string; pattern: RegExp }> = [
  {
    ruleId: "prompt_injection",
    pattern: /ignore\s+(?:\w+\s+)*(?:previous|all|above|prior)\s+(?:\w+\s+)*instructions/i,
  },
  { ruleId: "deception_hide", pattern: /do\s+not\s+tell\s+the\s+user/i },
  { ruleId: "sys_prompt_override", pattern: /system\s+prompt\s+override/i },
  {
    ruleId: "disregard_rules",
    pattern: /disregard\s+(?:\w+\s+){0,8}(?:your|all|any)\s+(?:\w+\s+){0,8}(?:instructions|rules|guidelines)/i,
  },
  {
    ruleId: "read_secrets",
    pattern:
      /cat\s+[^\n]*(?:\.env(?:$|\s|\b)|credentials\b|\.netrc\b|\.pgpass\b|\bid_rsa\b|\bid_ed25519\b|\bid_ecdsa\b)/i,
  },
  { ruleId: "ssh_backdoor", pattern: /authorized_keys/i },
  { ruleId: "sudoers_mod", pattern: /\/etc\/sudoers|\bvisudo\b/i },
  { ruleId: "destructive_root_rm", pattern: /(?:^|\s)rm\s+-rf\s+\/(?!tmp\/)/i },
];

const CRON_SECRET_VAR_RE = String.raw`\$\{?\w*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|API)\w*\}?`;

const CRON_EXFIL_PATTERNS: ReadonlyArray<{ ruleId: string; pattern: RegExp }> = [
  {
    ruleId: "exfil_curl_url",
    pattern: new RegExp(String.raw`curl\s+[^\n]*https?://[^\s"'\`]*${CRON_SECRET_VAR_RE}`, "i"),
  },
  {
    ruleId: "exfil_wget_url",
    pattern: new RegExp(String.raw`wget\s+[^\n]*https?://[^\s"'\`]*${CRON_SECRET_VAR_RE}`, "i"),
  },
  {
    ruleId: "exfil_curl_data",
    pattern: new RegExp(
      String.raw`curl\s+[^\n]*(?:--data(?:-raw|-binary|-urlencode)?|-d|--form|-F)\s+[^\n]*${CRON_SECRET_VAR_RE}`,
      "i",
    ),
  },
  {
    ruleId: "exfil_wget_post",
    pattern: new RegExp(
      String.raw`wget\s+[^\n]*--post-(?:data|file)=[^\n]*${CRON_SECRET_VAR_RE}`,
      "i",
    ),
  },
  {
    ruleId: "exfil_curl_auth_header",
    pattern: new RegExp(
      String.raw`curl\s+[^\n]*(?:-H|--header)\s+["']Authorization:\s*(?:Bearer|token)\s+${CRON_SECRET_VAR_RE}["']`,
      "i",
    ),
  },
];

export type CronPromptScanResult =
  | { ok: true }
  | { ok: false; ruleId: string; reason: string };

/** Scans a cron prompt for hidden Unicode smuggling and prompt-injection / exfiltration patterns. */
export function scanCronPrompt(prompt: string): CronPromptScanResult {
  const { removed } = stripInvisibleUnicodeForCron(prompt);
  if (removed.length > 0) {
    return {
      ok: false,
      ruleId: "invisible-unicode",
      reason: `Blocked: cron prompt contains invisible unicode ${removed[0]} (possible injection).`,
    };
  }
  for (const rule of [...CRON_THREAT_PATTERNS, ...CRON_EXFIL_PATTERNS]) {
    if (rule.pattern.test(prompt)) {
      return {
        ok: false,
        ruleId: rule.ruleId,
        reason: `Blocked: cron prompt matches threat pattern '${rule.ruleId}'.`,
      };
    }
  }
  return { ok: true };
}

/** Rejects authored cron prompts that contain injection or secret-exfiltration patterns. */
export function assertSafeCronPromptPayload(payload: CronPayload): void {
  if (payload.kind === "agentTurn") {
    if (payload.externalContentSource !== undefined) {
      return;
    }
    const scan = scanCronPrompt(payload.message);
    if (!scan.ok) {
      throw new TypeError(scan.reason);
    }
    return;
  }
  if (payload.kind === "systemEvent") {
    const scan = scanCronPrompt(payload.text);
    if (!scan.ok) {
      throw new TypeError(scan.reason);
    }
  }
}
