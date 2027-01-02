export const CHARS_PER_TOKEN_ESTIMATE = 4;

export type StringCharBudgetOptions = { minimumRawWeight?: number };
const DEFAULT_BUDGET_OPTIONS: StringCharBudgetOptions = {};
const TOKEN_CHAR_DIGIT = 1;
const TOKEN_CHAR_LETTER = 2;
const TOKEN_CHAR_RUN_PUNCT = 4;
const TOKEN_CHAR_RUN = TOKEN_CHAR_DIGIT | TOKEN_CHAR_LETTER | TOKEN_CHAR_RUN_PUNCT;
const TOKEN_CHAR_WORD = 8;
const TOKEN_CHAR_JSON_PUNCT = 16;

const TOKEN_CHAR_CLASS: Uint8Array = /* @__PURE__ */ (() => {
  const table = new Uint8Array(128);
  for (let code = 48; code <= 57; code += 1) {
    table[code] = TOKEN_CHAR_DIGIT | TOKEN_CHAR_WORD;
  }
  for (let code = 65; code <= 90; code += 1) {
    table[code] = TOKEN_CHAR_LETTER | TOKEN_CHAR_WORD;
  }
  for (let code = 97; code <= 122; code += 1) {
    table[code] = TOKEN_CHAR_LETTER | TOKEN_CHAR_WORD;
  }
  table[95] = TOKEN_CHAR_RUN_PUNCT | TOKEN_CHAR_WORD; // _
  table[43] = TOKEN_CHAR_RUN_PUNCT; // +
  table[47] = TOKEN_CHAR_RUN_PUNCT; // /
  table[61] = TOKEN_CHAR_RUN_PUNCT; // =
  table[45] = TOKEN_CHAR_RUN_PUNCT; // -
  table[123] = TOKEN_CHAR_JSON_PUNCT; // {
  table[125] = TOKEN_CHAR_JSON_PUNCT; // }
  table[91] = TOKEN_CHAR_JSON_PUNCT; // [
  table[93] = TOKEN_CHAR_JSON_PUNCT; // ]
  table[58] = TOKEN_CHAR_JSON_PUNCT; // :
  table[44] = TOKEN_CHAR_JSON_PUNCT; // ,
  return table;
})();

const ASCII_RUN_OR_NON_ASCII_CODE_POINT_RE = /[\p{ASCII}]+|[^\p{ASCII}]/gu;

const WEIGHTED_CJK_RANGES = [
  [
    [0x00b7, 0x00b7],
    [0x3000, 0x319f],
    [0x4e00, 0x9fa5],
    [0xac00, 0xd7af],
    [0xff01, 0xff60],
  ],
  [
    [0x1100, 0x11ff],
    [0x2e80, 0x2fff],
    [0x31a0, 0x4dff],
    [0x9fa6, 0x9fff],
    [0xa000, 0xa4ff],
    [0xa700, 0xa707],
    [0xa960, 0xa97f],
    [0xd7b0, 0xd7ff],
    [0xf900, 0xfaff],
  ],
  [
    [0x02c7, 0x02c7],
    [0x02c9, 0x02cb],
    [0x02d9, 0x02d9],
    [0x02ea, 0x02eb],
    [0x0305, 0x0305],
    [0x0323, 0x0323],
    [0xfe10, 0xfe4f],
    [0xff61, 0xffdc],
    [0xffe0, 0xffe6],
  ],
  [[0x1d360, 0x1d371]],
  [
    [0x16fe0, 0x16fff],
    [0x17000, 0x18d0f],
    [0x1aff0, 0x1afff],
    [0x1b000, 0x1b2ff],
    [0x1f200, 0x1f2ff],
    [0x20000, 0x2fa1f],
    [0x30000, 0x3347f],
  ],
] as const;

const WEIGHTED_CJK_RE = /* @__PURE__ */ (() =>
  new RegExp(
    `[${WEIGHTED_CJK_RANGES.flatMap((ranges) =>
      ranges.map(([start, end]) => `\\u{${start.toString(16)}}-\\u{${end.toString(16)}}`),
    ).join("")}]`,
    "u",
  ))();

const CJK_CATEGORY: Readonly<ArrayLike<number>> = /* @__PURE__ */ (() => {
  const maxCodePoint = Math.max(
    ...WEIGHTED_CJK_RANGES.flatMap((ranges) => ranges.map(([, end]) => end)),
  );
  const categories = new Uint8Array(maxCodePoint + 1);
  for (const [bucket, ranges] of WEIGHTED_CJK_RANGES.entries()) {
    for (const [start, end] of ranges) {
      categories.fill(bucket + 1, start, end + 1);
    }
  }
  return categories;
})();

export function estimateStringChars(text: string): number {
  return estimateStringCharsWithMinimumRawWeight(text);
}

export function estimateStringCharsWithMinimumRawWeight(
  text: string,
  options: StringCharBudgetOptions = DEFAULT_BUDGET_OPTIONS,
): number {
  const minimumRawWeight = Math.max(1, options.minimumRawWeight ?? 1);
  if (minimumRawWeight !== 1 && minimumRawWeight !== 2) {
    let chars = 0;
    for (const match of text.matchAll(ASCII_RUN_OR_NON_ASCII_CODE_POINT_RE)) {
      const segment = match[0];
      const minimumChars = Math.ceil(segment.length * minimumRawWeight);
      chars +=
        segment.charCodeAt(0) <= 0x7f
          ? minimumChars
          : Math.max(estimateStringChars(segment), minimumChars);
    }
    return chars;
  }
  const firstWeighted = text.search(WEIGHTED_CJK_RE);
  if (firstWeighted < 0) {
    return text.length * minimumRawWeight;
  }
  let common = 0;
  let rareBmp = 0;
  let twoToken = 0;
  let threeTokenSupplementary = 0;
  let supplementary = 0;
  for (let index = firstWeighted; index < text.length; index += 1) {
    let codePoint = text.charCodeAt(index);
    if (codePoint < 0x80) {
      continue;
    }
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const low = text.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = 0x10000 + (codePoint - 0xd800) * 0x400 + low - 0xdc00;
        index += 1;
      }
    }
    switch (CJK_CATEGORY[codePoint]) {
      case 1:
        common += 1;
        break;
      case 2:
        rareBmp += 1;
        break;
      case 3:
        twoToken += 1;
        break;
      case 4:
        threeTokenSupplementary += 1;
        break;
      case 5:
        supplementary += 1;
        break;
      default:
        break;
    }
  }
  const commonEstimate =
    text.length * minimumRawWeight + common * (CHARS_PER_TOKEN_ESTIMATE - minimumRawWeight);
  return (
    commonEstimate +
    rareBmp * (CHARS_PER_TOKEN_ESTIMATE * 3 - minimumRawWeight) +
    twoToken * (CHARS_PER_TOKEN_ESTIMATE * 2 - minimumRawWeight) +
    threeTokenSupplementary * (CHARS_PER_TOKEN_ESTIMATE * 3 - 2 * minimumRawWeight) +
    supplementary * (CHARS_PER_TOKEN_ESTIMATE * 4 - 2 * minimumRawWeight)
  );
}

export function estimateTokensFromChars(chars: number): number {
  return Math.ceil(Math.max(0, chars) / CHARS_PER_TOKEN_ESTIMATE);
}

export function estimateStringTokenPressure(
  text: string,
  charsPerToken = CHARS_PER_TOKEN_ESTIMATE,
) {
  let tokens = estimateStringChars(text) / charsPerToken;
  const len = text.length;
  const punctDelta = Math.max(0, 1 - 1 / charsPerToken);
  const singlePartTokens = Math.ceil(1 / charsPerToken);
  const digit3Tokens = Math.ceil(3 / charsPerToken);
  let i = 0;
  while (i < len) {
    const code = text.charCodeAt(i);
    const cls = code < 128 ? (TOKEN_CHAR_CLASS[code] ?? 0) : 0;
    if (cls & TOKEN_CHAR_JSON_PUNCT) {
      tokens += punctDelta;
      i += 1;
      continue;
    }
    if ((cls & TOKEN_CHAR_RUN) === 0) {
      i += 1;
      continue;
    }
    let end = i + 1;
    let seen = cls;
    while (end < len) {
      const nextCode = text.charCodeAt(end);
      const nextCls = nextCode < 128 ? (TOKEN_CHAR_CLASS[nextCode] ?? 0) : 0;
      if ((nextCls & TOKEN_CHAR_RUN) === 0) {
        break;
      }
      seen |= nextCls;
      end += 1;
    }
    const runLen = end - i;
    if (runLen >= 16) {
      let denseTokens = 0;
      if ((seen & (TOKEN_CHAR_LETTER | TOKEN_CHAR_RUN_PUNCT)) === 0) {
        denseTokens = Math.ceil(runLen / 3);
      } else if (
        runLen >= 64 ||
        ((seen & TOKEN_CHAR_LETTER) !== 0 && (seen & TOKEN_CHAR_DIGIT) !== 0)
      ) {
        let p = i;
        while (p < end) {
          const pCls = TOKEN_CHAR_CLASS[text.charCodeAt(p)] ?? 0;
          if (pCls & TOKEN_CHAR_LETTER) {
            const pStart = p;
            p += 1;
            while (
              p < end &&
              ((TOKEN_CHAR_CLASS[text.charCodeAt(p)] ?? 0) & TOKEN_CHAR_LETTER) !== 0
            ) {
              p += 1;
            }
            denseTokens += Math.ceil((p - pStart) / charsPerToken);
          } else if (pCls & TOKEN_CHAR_DIGIT) {
            const pStart = p;
            p += 1;
            while (
              p < end &&
              ((TOKEN_CHAR_CLASS[text.charCodeAt(p)] ?? 0) & TOKEN_CHAR_DIGIT) !== 0
            ) {
              p += 1;
            }
            const dLen = p - pStart;
            const fullChunks = (dLen / 3) | 0;
            const rem = dLen - fullChunks * 3;
            denseTokens += fullChunks * digit3Tokens;
            if (rem > 0) {
              denseTokens += Math.ceil(rem / charsPerToken);
            }
          } else {
            denseTokens += singlePartTokens;
            p += 1;
          }
        }
      } else {
        i = end;
        continue;
      }
      tokens += Math.max(0, denseTokens - runLen / charsPerToken);
    } else if ((seen & TOKEN_CHAR_DIGIT) !== 0) {
      let p = i;
      while (p < end) {
        if (((TOKEN_CHAR_CLASS[text.charCodeAt(p)] ?? 0) & TOKEN_CHAR_DIGIT) === 0) {
          p += 1;
          continue;
        }
        const dStart = p;
        p += 1;
        while (p < end && ((TOKEN_CHAR_CLASS[text.charCodeAt(p)] ?? 0) & TOKEN_CHAR_DIGIT) !== 0) {
          p += 1;
        }
        const prevWord =
          dStart > i &&
          ((TOKEN_CHAR_CLASS[text.charCodeAt(dStart - 1)] ?? 0) & TOKEN_CHAR_WORD) !== 0;
        const nextWord =
          p < end && ((TOKEN_CHAR_CLASS[text.charCodeAt(p)] ?? 0) & TOKEN_CHAR_WORD) !== 0;
        if (!prevWord && !nextWord) {
          const dLen = p - dStart;
          tokens += Math.max(0, Math.ceil(dLen / 3) - dLen / charsPerToken);
        }
      }
    }
    i = end;
  }
  return Math.ceil(tokens);
}
