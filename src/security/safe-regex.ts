// Performs lightweight safe-regex checks for user-supplied patterns.
import { expectDefined } from "@openclaw/normalization-core";
import { pruneMapToMaxSize } from "../infra/map-size.js";
type QuantifierRead = {
  consumed: number;
  minRepeat: number;
  maxRepeat: number | null;
};

type CharSet = {
  ascii: [number, number, number, number];
  nonAscii?: Set<number>;
  anyNonAsciiWhitespace?: boolean;
  anyNonAsciiNonWhitespace?: boolean;
};

type EscapeRead = {
  consumed: number;
  charSet: CharSet | null;
  singleCodePoint: number | null;
  isBacktrackingAnchor: boolean;
  isZeroWidth: boolean;
};

type TokenState = {
  containsRepetition: boolean;
  hasAmbiguousAlternation: boolean;
  hasAdjacentOverlappingUnbounded: boolean;
  isUnboundedQuantifier: boolean;
  isBacktrackingAnchor: boolean;
  isZeroWidth: boolean;
  firstChars: CharSet | null;
  allChars: CharSet | null;
  minLength: number;
  maxLength: number;
};

type ParseFrame = {
  lastToken: TokenState | null;
  prevToken: TokenState | null;
  containsRepetition: boolean;
  containsAmbiguousAlternation: boolean;
  hasAlternation: boolean;
  altAmbiguous: boolean;
  altFirstChars: CharSet | null;
  hasAltFirstChars: boolean;
  branchMinLength: number;
  branchMaxLength: number;
  branchFirstChars: CharSet | null;
  hasBranchFirstChars: boolean;
  branchFirstLocked: boolean;
  branchFirstToken: TokenState | null;
  branchAllChars: CharSet | null;
  hasBranchAllChars: boolean;
  altAllChars: CharSet | null;
  hasAltAllChars: boolean;
  altMinLength: number | null;
  altMaxLength: number | null;
  hasAdjacentOverlappingUnbounded: boolean;
  anyBranchHasAdjacentOverlappingUnbounded: boolean;
  isZeroWidth: boolean;
  ignoreCase: boolean;
  dotAll: boolean;
};

const SAFE_REGEX_CACHE_MAX = 256;
const SAFE_REGEX_TEST_WINDOW = 2048;
const MAX_SAFE_AMBIGUOUS_ALTERNATION_REPEAT = 4;
const MAX_NON_ASCII_RANGE_ENUM = 64;
export type SafeRegexRejectReason = "empty" | "unsafe-nested-repetition" | "invalid-regex";

export type SafeRegexCompileResult =
  | {
      regex: RegExp;
      source: string;
      flags: string;
      reason: null;
    }
  | {
      regex: null;
      source: string;
      flags: string;
      reason: SafeRegexRejectReason;
    };

const safeRegexCache = new Map<string, SafeRegexCompileResult>();

function createEmptyCharSet(): CharSet {
  return { ascii: [0, 0, 0, 0] };
}

function addAsciiBit(set: CharSet, code: number): void {
  if (code < 0 || code > 127) {
    return;
  }
  const wordIndex = code >>> 5;
  set.ascii[wordIndex] = ((set.ascii[wordIndex] ?? 0) | (1 << (code & 31))) >>> 0;
}

function addCodePoint(set: CharSet, codePoint: number, ignoreCase: boolean): void {
  if (codePoint <= 127) {
    addAsciiBit(set, codePoint);
    if (ignoreCase) {
      if (codePoint >= 65 && codePoint <= 90) {
        addAsciiBit(set, codePoint + 32);
      } else if (codePoint >= 97 && codePoint <= 122) {
        addAsciiBit(set, codePoint - 32);
      }
    }
    return;
  }
  set.nonAscii ??= new Set<number>();
  set.nonAscii.add(codePoint);
  if (ignoreCase) {
    const ch = String.fromCodePoint(codePoint);
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (lower.length === 1 || Array.from(lower).length === 1) {
      const lowerCp = lower.codePointAt(0);
      if (lowerCp !== undefined) {
        if (lowerCp <= 127) {
          addAsciiBit(set, lowerCp);
        } else {
          set.nonAscii.add(lowerCp);
        }
      }
    }
    if (upper.length === 1 || Array.from(upper).length === 1) {
      const upperCp = upper.codePointAt(0);
      if (upperCp !== undefined) {
        if (upperCp <= 127) {
          addAsciiBit(set, upperCp);
        } else {
          set.nonAscii.add(upperCp);
        }
      }
    }
  }
}

function addAsciiRange(set: CharSet, start: number, end: number, ignoreCase: boolean): void {
  for (let code = start; code <= end; code += 1) {
    addCodePoint(set, code, ignoreCase);
  }
}

function createSingleCharSet(codePoint: number, ignoreCase: boolean): CharSet {
  const set = createEmptyCharSet();
  addCodePoint(set, codePoint, ignoreCase);
  return set;
}

function createDotCharSet(dotAll: boolean): CharSet | null {
  if (dotAll) {
    return null;
  }
  const set = createEmptyCharSet();
  addAsciiBit(set, 10); // \n
  addAsciiBit(set, 13); // \r
  set.ascii = [~set.ascii[0] >>> 0, ~set.ascii[1] >>> 0, ~set.ascii[2] >>> 0, ~set.ascii[3] >>> 0];
  set.anyNonAsciiWhitespace = true;
  set.anyNonAsciiNonWhitespace = true;
  return set;
}

function createShorthandCharSet(code: string): CharSet | null {
  const set = createEmptyCharSet();
  if (code === "d") {
    addAsciiRange(set, 48, 57, false);
    return set;
  }
  if (code === "D") {
    addAsciiRange(set, 48, 57, false);
    set.ascii = [
      ~set.ascii[0] >>> 0,
      ~set.ascii[1] >>> 0,
      ~set.ascii[2] >>> 0,
      ~set.ascii[3] >>> 0,
    ];
    set.anyNonAsciiWhitespace = true;
    set.anyNonAsciiNonWhitespace = true;
    return set;
  }
  if (code === "w") {
    addAsciiRange(set, 48, 57, false);
    addAsciiRange(set, 65, 90, false);
    addAsciiRange(set, 97, 122, false);
    addAsciiBit(set, 95); // _
    return set;
  }
  if (code === "W") {
    addAsciiRange(set, 48, 57, false);
    addAsciiRange(set, 65, 90, false);
    addAsciiRange(set, 97, 122, false);
    addAsciiBit(set, 95);
    set.ascii = [
      ~set.ascii[0] >>> 0,
      ~set.ascii[1] >>> 0,
      ~set.ascii[2] >>> 0,
      ~set.ascii[3] >>> 0,
    ];
    set.anyNonAsciiWhitespace = true;
    set.anyNonAsciiNonWhitespace = true;
    return set;
  }
  if (code === "s") {
    // \t, \n, \v, \f, \r, space
    for (const ws of [9, 10, 11, 12, 13, 32]) {
      addAsciiBit(set, ws);
    }
    set.anyNonAsciiWhitespace = true;
    return set;
  }
  if (code === "S") {
    for (const ws of [9, 10, 11, 12, 13, 32]) {
      addAsciiBit(set, ws);
    }
    set.ascii = [
      ~set.ascii[0] >>> 0,
      ~set.ascii[1] >>> 0,
      ~set.ascii[2] >>> 0,
      ~set.ascii[3] >>> 0,
    ];
    set.anyNonAsciiNonWhitespace = true;
    return set;
  }
  return null;
}

function unionCharSets(left: CharSet | null, right: CharSet | null): CharSet | null {
  if (!left || !right) {
    return null;
  }
  const merged: CharSet = {
    ascii: [
      (left.ascii[0] | right.ascii[0]) >>> 0,
      (left.ascii[1] | right.ascii[1]) >>> 0,
      (left.ascii[2] | right.ascii[2]) >>> 0,
      (left.ascii[3] | right.ascii[3]) >>> 0,
    ],
    ...(left.anyNonAsciiWhitespace || right.anyNonAsciiWhitespace
      ? { anyNonAsciiWhitespace: true }
      : {}),
    ...(left.anyNonAsciiNonWhitespace || right.anyNonAsciiNonWhitespace
      ? { anyNonAsciiNonWhitespace: true }
      : {}),
  };
  if (left.nonAscii || right.nonAscii) {
    const nonAscii = new Set<number>();
    if (left.nonAscii) {
      for (const cp of left.nonAscii) {
        nonAscii.add(cp);
      }
    }
    if (right.nonAscii) {
      for (const cp of right.nonAscii) {
        nonAscii.add(cp);
      }
    }
    if (nonAscii.size > 0) {
      merged.nonAscii = nonAscii;
    }
  }
  return merged;
}

function charSetsOverlap(left: CharSet | null, right: CharSet | null): boolean {
  if (!left || !right) {
    return true;
  }
  if (
    (left.ascii[0] & right.ascii[0]) !== 0 ||
    (left.ascii[1] & right.ascii[1]) !== 0 ||
    (left.ascii[2] & right.ascii[2]) !== 0 ||
    (left.ascii[3] & right.ascii[3]) !== 0
  ) {
    return true;
  }
  if (left.anyNonAsciiWhitespace && right.anyNonAsciiWhitespace) {
    return true;
  }
  if (left.anyNonAsciiNonWhitespace && right.anyNonAsciiNonWhitespace) {
    return true;
  }
  if (
    (left.anyNonAsciiWhitespace || left.anyNonAsciiNonWhitespace) &&
    right.nonAscii &&
    right.nonAscii.size > 0
  ) {
    return true;
  }
  if (
    (right.anyNonAsciiWhitespace || right.anyNonAsciiNonWhitespace) &&
    left.nonAscii &&
    left.nonAscii.size > 0
  ) {
    return true;
  }
  if (left.nonAscii && right.nonAscii) {
    for (const cp of left.nonAscii) {
      if (right.nonAscii.has(cp)) {
        return true;
      }
    }
  }
  return false;
}

function parseHexDigits(source: string, start: number, count: number): number | null {
  if (start + count > source.length) {
    return null;
  }
  const slice = source.slice(start, start + count);
  if (!/^[0-9a-fA-F]+$/.test(slice)) {
    return null;
  }
  return Number.parseInt(slice, 16);
}

function readEscape(
  source: string,
  index: number,
  ignoreCase: boolean,
  inCharClass: boolean,
): EscapeRead {
  const next = source[index + 1];
  if (next === undefined) {
    return {
      consumed: 1,
      charSet: null,
      singleCodePoint: null,
      isBacktrackingAnchor: false,
      isZeroWidth: false,
    };
  }
  if (!inCharClass && (next === "b" || next === "B")) {
    return {
      consumed: 2,
      charSet: null,
      singleCodePoint: null,
      isBacktrackingAnchor: true,
      isZeroWidth: true,
    };
  }
  const shorthand = createShorthandCharSet(next);
  if (shorthand) {
    return {
      consumed: 2,
      charSet: shorthand,
      singleCodePoint: null,
      isBacktrackingAnchor: false,
      isZeroWidth: false,
    };
  }
  const simpleEscapes: Record<string, number> = {
    n: 10,
    r: 13,
    t: 9,
    f: 12,
    v: 11,
    b: 8, // inside char class, \b is backspace
    "0": 0,
  };
  if (Object.hasOwn(simpleEscapes, next)) {
    const cp = simpleEscapes[next]!;
    return {
      consumed: 2,
      charSet: createSingleCharSet(cp, ignoreCase),
      singleCodePoint: cp,
      isBacktrackingAnchor: false,
      isZeroWidth: false,
    };
  }
  if (next === "x") {
    const cp = parseHexDigits(source, index + 2, 2);
    if (cp !== null) {
      return {
        consumed: 4,
        charSet: createSingleCharSet(cp, ignoreCase),
        singleCodePoint: cp,
        isBacktrackingAnchor: false,
        isZeroWidth: false,
      };
    }
  }
  if (next === "u") {
    if (source[index + 2] === "{") {
      const closeIndex = source.indexOf("}", index + 3);
      if (closeIndex > index + 3) {
        const hex = source.slice(index + 3, closeIndex);
        if (/^[0-9a-fA-F]+$/.test(hex)) {
          const cp = Number.parseInt(hex, 16);
          if (cp <= 0x10ffff) {
            return {
              consumed: closeIndex - index + 1,
              charSet: createSingleCharSet(cp, ignoreCase),
              singleCodePoint: cp,
              isBacktrackingAnchor: false,
              isZeroWidth: false,
            };
          }
        }
      }
    } else {
      const cp = parseHexDigits(source, index + 2, 4);
      if (cp !== null) {
        return {
          consumed: 6,
          charSet: createSingleCharSet(cp, ignoreCase),
          singleCodePoint: cp,
          isBacktrackingAnchor: false,
          isZeroWidth: false,
        };
      }
    }
  }
  if (next === "p" || next === "P") {
    if (source[index + 2] === "{") {
      const closeIndex = source.indexOf("}", index + 3);
      if (closeIndex > index + 3) {
        return {
          consumed: closeIndex - index + 1,
          charSet: null,
          singleCodePoint: null,
          isBacktrackingAnchor: false,
          isZeroWidth: false,
        };
      }
    }
    return {
      consumed: 2,
      charSet: null,
      singleCodePoint: null,
      isBacktrackingAnchor: false,
      isZeroWidth: false,
    };
  }
  if (!inCharClass && next >= "1" && next <= "9") {
    return {
      consumed: 2,
      charSet: null,
      singleCodePoint: null,
      isBacktrackingAnchor: false,
      isZeroWidth: false,
    };
  }
  if (next === "k" || next === "c") {
    return {
      consumed: 2,
      charSet: null,
      singleCodePoint: null,
      isBacktrackingAnchor: false,
      isZeroWidth: false,
    };
  }
  const cp = next.codePointAt(0);
  if (cp === undefined) {
    return {
      consumed: 2,
      charSet: null,
      singleCodePoint: null,
      isBacktrackingAnchor: false,
      isZeroWidth: false,
    };
  }
  return {
    consumed: 2,
    charSet: createSingleCharSet(cp, ignoreCase),
    singleCodePoint: cp,
    isBacktrackingAnchor: false,
    isZeroWidth: false,
  };
}

function parseCharClass(
  source: string,
  startIndex: number,
  ignoreCase: boolean,
): { consumed: number; charSet: CharSet | null } {
  let i = startIndex + 1;
  let negated = false;
  if (source[i] === "^") {
    negated = true;
    i += 1;
  }
  let charSet: CharSet | null = createEmptyCharSet();
  let closed = false;

  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "]") {
      i += 1;
      closed = true;
      break;
    }

    let itemSet: CharSet | null;
    let itemCodePoint: number | null;
    if (ch === "\\") {
      const esc = readEscape(source, i, ignoreCase, true);
      i += esc.consumed;
      itemSet = esc.charSet;
      itemCodePoint = esc.singleCodePoint;
    } else {
      const cp = source.codePointAt(i)!;
      i += cp > 0xffff ? 2 : 1;
      itemSet = createSingleCharSet(cp, ignoreCase);
      itemCodePoint = cp;
    }

    // Handle character ranges like a-z
    if (
      itemCodePoint !== null &&
      source[i] === "-" &&
      i + 1 < source.length &&
      source[i + 1] !== "]"
    ) {
      i += 1; // skip '-'
      let endCodePoint: number | null;
      if (source[i] === "\\") {
        const endEsc = readEscape(source, i, ignoreCase, true);
        i += endEsc.consumed;
        endCodePoint = endEsc.singleCodePoint;
      } else {
        const cp = source.codePointAt(i)!;
        i += cp > 0xffff ? 2 : 1;
        endCodePoint = cp;
      }
      if (endCodePoint !== null && endCodePoint >= itemCodePoint && charSet) {
        if (endCodePoint <= 127) {
          addAsciiRange(charSet, itemCodePoint, endCodePoint, ignoreCase);
        } else if (endCodePoint - itemCodePoint <= MAX_NON_ASCII_RANGE_ENUM) {
          for (let cp = itemCodePoint; cp <= endCodePoint; cp += 1) {
            addCodePoint(charSet, cp, ignoreCase);
          }
        } else {
          charSet = null;
        }
      } else {
        charSet = null;
      }
      continue;
    }

    charSet = unionCharSets(charSet, itemSet);
  }

  if (!closed) {
    return { consumed: source.length - startIndex, charSet: null };
  }
  if (!charSet) {
    return { consumed: i - startIndex, charSet: null };
  }
  if (negated) {
    const inverted: CharSet = {
      ascii: [
        ~charSet.ascii[0] >>> 0,
        ~charSet.ascii[1] >>> 0,
        ~charSet.ascii[2] >>> 0,
        ~charSet.ascii[3] >>> 0,
      ],
      ...(!charSet.anyNonAsciiWhitespace ? { anyNonAsciiWhitespace: true } : {}),
      ...(!charSet.anyNonAsciiNonWhitespace ? { anyNonAsciiNonWhitespace: true } : {}),
    };
    return { consumed: i - startIndex, charSet: inverted };
  }
  return { consumed: i - startIndex, charSet };
}

function readGroupHeader(
  source: string,
  openParenIndex: number,
  inheritedIgnoreCase: boolean,
  inheritedDotAll: boolean,
): { consumed: number; isZeroWidth: boolean; ignoreCase: boolean; dotAll: boolean } {
  const next = source[openParenIndex + 1];
  if (next !== "?") {
    return {
      consumed: 1,
      isZeroWidth: false,
      ignoreCase: inheritedIgnoreCase,
      dotAll: inheritedDotAll,
    };
  }
  const afterQ = source[openParenIndex + 2];
  if (afterQ === ":") {
    return {
      consumed: 3,
      isZeroWidth: false,
      ignoreCase: inheritedIgnoreCase,
      dotAll: inheritedDotAll,
    };
  }
  if (afterQ === "=" || afterQ === "!") {
    return {
      consumed: 3,
      isZeroWidth: true,
      ignoreCase: inheritedIgnoreCase,
      dotAll: inheritedDotAll,
    };
  }
  if (afterQ === "<") {
    const afterLt = source[openParenIndex + 3];
    if (afterLt === "=" || afterLt === "!") {
      return {
        consumed: 4,
        isZeroWidth: true,
        ignoreCase: inheritedIgnoreCase,
        dotAll: inheritedDotAll,
      };
    }
    const closeGt = source.indexOf(">", openParenIndex + 3);
    if (closeGt > openParenIndex + 3) {
      return {
        consumed: closeGt - openParenIndex + 1,
        isZeroWidth: false,
        ignoreCase: inheritedIgnoreCase,
        dotAll: inheritedDotAll,
      };
    }
  }
  // Inline modifier group such as (?i:...) or (?-i:...)
  let j = openParenIndex + 2;
  let ignoreCase = inheritedIgnoreCase;
  let dotAll = inheritedDotAll;
  let negating = false;
  while (j < source.length) {
    const flag = source[j]!;
    if (flag === ":") {
      return { consumed: j - openParenIndex + 1, isZeroWidth: false, ignoreCase, dotAll };
    }
    if (flag === "-") {
      if (negating) {
        break;
      }
      negating = true;
      j += 1;
      continue;
    }
    if (flag === "i") {
      ignoreCase = !negating;
      j += 1;
      continue;
    }
    if (flag === "s") {
      dotAll = !negating;
      j += 1;
      continue;
    }
    if (flag === "m") {
      j += 1;
      continue;
    }
    break;
  }
  return {
    consumed: 1,
    isZeroWidth: false,
    ignoreCase: inheritedIgnoreCase,
    dotAll: inheritedDotAll,
  };
}

function createParseFrame(ignoreCase: boolean, dotAll: boolean, isZeroWidth = false): ParseFrame {
  return {
    lastToken: null,
    prevToken: null,
    containsRepetition: false,
    containsAmbiguousAlternation: false,
    hasAlternation: false,
    altAmbiguous: false,
    altFirstChars: null,
    hasAltFirstChars: false,
    branchMinLength: 0,
    branchMaxLength: 0,
    branchFirstChars: null,
    hasBranchFirstChars: false,
    branchFirstLocked: false,
    branchFirstToken: null,
    branchAllChars: null,
    hasBranchAllChars: false,
    altAllChars: null,
    hasAltAllChars: false,
    altMinLength: null,
    altMaxLength: null,
    hasAdjacentOverlappingUnbounded: false,
    anyBranchHasAdjacentOverlappingUnbounded: false,
    isZeroWidth,
    ignoreCase,
    dotAll,
  };
}

function addLength(left: number, right: number): number {
  if (!Number.isFinite(left) || !Number.isFinite(right)) {
    return Number.POSITIVE_INFINITY;
  }
  return left + right;
}

function multiplyLength(length: number, factor: number): number {
  if (!Number.isFinite(length)) {
    return factor === 0 ? 0 : Number.POSITIVE_INFINITY;
  }
  return length * factor;
}

function recordAlternative(frame: ParseFrame): void {
  if (frame.hasAdjacentOverlappingUnbounded) {
    frame.anyBranchHasAdjacentOverlappingUnbounded = true;
  }
  if (frame.hasBranchAllChars) {
    frame.altAllChars = frame.hasAltAllChars
      ? unionCharSets(frame.altAllChars, frame.branchAllChars)
      : frame.branchAllChars;
    frame.hasAltAllChars = true;
  }
  if (
    frame.branchMinLength === 0 ||
    !frame.hasBranchFirstChars ||
    frame.branchFirstChars === null
  ) {
    frame.altAmbiguous = true;
    frame.altFirstChars = null;
    frame.hasAltFirstChars = true;
  } else if (!frame.hasAltFirstChars) {
    frame.altFirstChars = frame.branchFirstChars;
    frame.hasAltFirstChars = true;
  } else {
    if (charSetsOverlap(frame.altFirstChars, frame.branchFirstChars)) {
      frame.altAmbiguous = true;
    }
    frame.altFirstChars = unionCharSets(frame.altFirstChars, frame.branchFirstChars);
  }
  if (frame.altMinLength === null || frame.altMaxLength === null) {
    frame.altMinLength = frame.branchMinLength;
    frame.altMaxLength = frame.branchMaxLength;
    return;
  }
  frame.altMinLength = Math.min(frame.altMinLength, frame.branchMinLength);
  frame.altMaxLength = Math.max(frame.altMaxLength, frame.branchMaxLength);
}

function readQuantifier(source: string, index: number): QuantifierRead | null {
  const ch = source[index];
  const consumed = source[index + 1] === "?" ? 2 : 1;
  if (ch === "*") {
    return { consumed, minRepeat: 0, maxRepeat: null };
  }
  if (ch === "+") {
    return { consumed, minRepeat: 1, maxRepeat: null };
  }
  if (ch === "?") {
    return { consumed, minRepeat: 0, maxRepeat: 1 };
  }
  if (ch !== "{") {
    return null;
  }

  let i = index + 1;
  while (i < source.length && /\d/.test(source.charAt(i))) {
    i += 1;
  }
  if (i === index + 1) {
    return null;
  }

  const minRepeat = Number.parseInt(source.slice(index + 1, i), 10);
  let maxRepeat: number | null = minRepeat;
  if (source[i] === ",") {
    i += 1;
    const maxStart = i;
    while (i < source.length && /\d/.test(source.charAt(i))) {
      i += 1;
    }
    maxRepeat = i === maxStart ? null : Number.parseInt(source.slice(maxStart, i), 10);
  }

  if (source[i] !== "}") {
    return null;
  }
  i += 1;
  if (source[i] === "?") {
    i += 1;
  }
  if (maxRepeat !== null && maxRepeat < minRepeat) {
    return null;
  }

  return { consumed: i - index, minRepeat, maxRepeat };
}

function hasNestedRepetition(source: string, ignoreCase = false, dotAll = false): boolean {
  const frames: ParseFrame[] = [createParseFrame(ignoreCase, dotAll)];

  const emitToken = (token: TokenState): boolean => {
    const frame = expectDefined(frames[frames.length - 1], "frames entry at frames.length 1");
    if (token.isBacktrackingAnchor && frame.hasAdjacentOverlappingUnbounded) {
      return true;
    }
    frame.prevToken = frame.lastToken;
    frame.lastToken = token;
    if (token.containsRepetition) {
      frame.containsRepetition = true;
    }
    if (token.hasAmbiguousAlternation) {
      frame.containsAmbiguousAlternation = true;
    }
    if (token.hasAdjacentOverlappingUnbounded) {
      frame.hasAdjacentOverlappingUnbounded = true;
    }
    if (token.isZeroWidth) {
      return false;
    }
    frame.branchAllChars = frame.hasBranchAllChars
      ? unionCharSets(frame.branchAllChars, token.allChars)
      : token.allChars;
    frame.hasBranchAllChars = true;
    if (!frame.branchFirstLocked) {
      frame.branchFirstChars = frame.hasBranchFirstChars
        ? unionCharSets(frame.branchFirstChars, token.firstChars)
        : token.firstChars;
      frame.hasBranchFirstChars = true;
      if (token.minLength > 0) {
        frame.branchFirstLocked = true;
        frame.branchFirstToken = token;
      }
    }
    frame.branchMinLength = addLength(frame.branchMinLength, token.minLength);
    frame.branchMaxLength = addLength(frame.branchMaxLength, token.maxLength);
    return false;
  };

  const emitCharToken = (charSet: CharSet | null): boolean =>
    emitToken({
      containsRepetition: false,
      hasAmbiguousAlternation: false,
      hasAdjacentOverlappingUnbounded: false,
      isUnboundedQuantifier: false,
      isBacktrackingAnchor: false,
      isZeroWidth: false,
      firstChars: charSet,
      allChars: charSet,
      minLength: 1,
      maxLength: 1,
    });

  const emitZeroWidthToken = (isBacktrackingAnchor: boolean): boolean =>
    emitToken({
      containsRepetition: false,
      hasAmbiguousAlternation: false,
      hasAdjacentOverlappingUnbounded: false,
      isUnboundedQuantifier: false,
      isBacktrackingAnchor,
      isZeroWidth: true,
      firstChars: null,
      allChars: null,
      minLength: 0,
      maxLength: 0,
    });

  for (let i = 0; i < source.length; i += 1) {
    const frame = expectDefined(frames[frames.length - 1], "frames entry at frames.length 1");
    const ch = source[i]!;
    if (ch === "\\") {
      const esc = readEscape(source, i, frame.ignoreCase, false);
      i += esc.consumed - 1;
      if (esc.isZeroWidth) {
        if (emitZeroWidthToken(esc.isBacktrackingAnchor)) {
          return true;
        }
      } else if (emitCharToken(esc.charSet)) {
        return true;
      }
      continue;
    }
    if (ch === "[") {
      const parsedClass = parseCharClass(source, i, frame.ignoreCase);
      i += parsedClass.consumed - 1;
      if (emitCharToken(parsedClass.charSet)) {
        return true;
      }
      continue;
    }
    if (ch === ".") {
      if (emitCharToken(createDotCharSet(frame.dotAll))) {
        return true;
      }
      continue;
    }
    if (ch === "^") {
      if (emitZeroWidthToken(false)) {
        return true;
      }
      continue;
    }
    if (ch === "$") {
      if (emitZeroWidthToken(true)) {
        return true;
      }
      continue;
    }

    if (ch === "(") {
      const header = readGroupHeader(source, i, frame.ignoreCase, frame.dotAll);
      i += header.consumed - 1;
      frames.push(createParseFrame(header.ignoreCase, header.dotAll, header.isZeroWidth));
      continue;
    }

    if (ch === ")") {
      if (frames.length > 1) {
        const closedFrame = frames.pop() as ParseFrame;
        if (closedFrame.hasAlternation) {
          recordAlternative(closedFrame);
        } else if (closedFrame.hasAdjacentOverlappingUnbounded) {
          closedFrame.anyBranchHasAdjacentOverlappingUnbounded = true;
        }
        const groupMinLength = closedFrame.isZeroWidth
          ? 0
          : closedFrame.hasAlternation
            ? (closedFrame.altMinLength ?? 0)
            : closedFrame.branchMinLength;
        const groupMaxLength = closedFrame.isZeroWidth
          ? 0
          : closedFrame.hasAlternation
            ? (closedFrame.altMaxLength ?? 0)
            : closedFrame.branchMaxLength;
        const groupFirstChars = closedFrame.isZeroWidth
          ? null
          : closedFrame.hasAlternation
            ? closedFrame.hasAltFirstChars
              ? closedFrame.altFirstChars
              : null
            : closedFrame.hasBranchFirstChars
              ? closedFrame.branchFirstChars
              : null;
        const groupAllChars = closedFrame.isZeroWidth
          ? null
          : closedFrame.hasAlternation
            ? closedFrame.hasAltAllChars
              ? closedFrame.altAllChars
              : null
            : closedFrame.hasBranchAllChars
              ? closedFrame.branchAllChars
              : null;
        if (
          emitToken({
            containsRepetition: closedFrame.containsRepetition,
            hasAmbiguousAlternation:
              closedFrame.altAmbiguous || closedFrame.containsAmbiguousAlternation,
            hasAdjacentOverlappingUnbounded: closedFrame.anyBranchHasAdjacentOverlappingUnbounded,
            isUnboundedQuantifier: false,
            isBacktrackingAnchor: false,
            isZeroWidth: closedFrame.isZeroWidth,
            firstChars: groupFirstChars,
            allChars: groupAllChars,
            minLength: groupMinLength,
            maxLength: groupMaxLength,
          })
        ) {
          return true;
        }
      }
      continue;
    }

    if (ch === "|") {
      frame.hasAlternation = true;
      recordAlternative(frame);
      frame.branchMinLength = 0;
      frame.branchMaxLength = 0;
      frame.branchFirstChars = null;
      frame.hasBranchFirstChars = false;
      frame.branchFirstLocked = false;
      frame.branchFirstToken = null;
      frame.branchAllChars = null;
      frame.hasBranchAllChars = false;
      frame.hasAdjacentOverlappingUnbounded = false;
      frame.lastToken = null;
      frame.prevToken = null;
      continue;
    }

    const quantifier = readQuantifier(source, i);
    if (!quantifier) {
      const cp = source.codePointAt(i)!;
      if (cp > 0xffff) {
        i += 1;
      }
      if (emitCharToken(createSingleCharSet(cp, frame.ignoreCase))) {
        return true;
      }
      continue;
    }
    i += quantifier.consumed - 1;
    const previousToken = frame.lastToken;
    if (!previousToken) {
      continue;
    }
    if (previousToken.containsRepetition) {
      return true;
    }
    if (
      previousToken.hasAmbiguousAlternation &&
      (quantifier.maxRepeat === null ||
        quantifier.maxRepeat > MAX_SAFE_AMBIGUOUS_ALTERNATION_REPEAT)
    ) {
      return true;
    }
    if (quantifier.minRepeat === 0 && previousToken === frame.branchFirstToken) {
      frame.branchFirstLocked = false;
      frame.branchFirstToken = null;
    }
    if (quantifier.maxRepeat === null) {
      previousToken.isUnboundedQuantifier = true;
      if (
        frame.prevToken?.isUnboundedQuantifier &&
        charSetsOverlap(frame.prevToken.allChars, previousToken.allChars)
      ) {
        frame.hasAdjacentOverlappingUnbounded = true;
      }
    }

    const previousMinLength = previousToken.minLength;
    const previousMaxLength = previousToken.maxLength;
    previousToken.minLength = multiplyLength(previousToken.minLength, quantifier.minRepeat);
    previousToken.maxLength =
      quantifier.maxRepeat === null
        ? Number.POSITIVE_INFINITY
        : multiplyLength(previousToken.maxLength, quantifier.maxRepeat);
    previousToken.containsRepetition = true;
    frame.containsRepetition = true;
    frame.branchMinLength = frame.branchMinLength - previousMinLength + previousToken.minLength;

    const branchMaxBase =
      Number.isFinite(frame.branchMaxLength) && Number.isFinite(previousMaxLength)
        ? frame.branchMaxLength - previousMaxLength
        : Number.POSITIVE_INFINITY;
    frame.branchMaxLength = addLength(branchMaxBase, previousToken.maxLength);
  }

  return false;
}

function testRegexFromStart(regex: RegExp, value: string): boolean {
  regex.lastIndex = 0;
  return regex.test(value);
}

export function testRegexWithBoundedInput(regex: RegExp, input: string): boolean {
  if (input.length <= SAFE_REGEX_TEST_WINDOW) {
    return testRegexFromStart(regex, input);
  }
  const head = input.slice(0, SAFE_REGEX_TEST_WINDOW);
  if (testRegexFromStart(regex, head)) {
    return true;
  }
  return testRegexFromStart(regex, input.slice(-SAFE_REGEX_TEST_WINDOW));
}

export function compileSafeRegexDetailed(source: string, flags = ""): SafeRegexCompileResult {
  const trimmed = source.trim();
  if (!trimmed) {
    return { regex: null, source: trimmed, flags, reason: "empty" };
  }
  const cacheKey = `${flags}::${trimmed}`;
  const cached = safeRegexCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  let result: SafeRegexCompileResult;
  if (hasNestedRepetition(trimmed, flags.includes("i"), flags.includes("s"))) {
    result = { regex: null, source: trimmed, flags, reason: "unsafe-nested-repetition" };
  } else {
    try {
      result = { regex: new RegExp(trimmed, flags), source: trimmed, flags, reason: null };
    } catch {
      result = { regex: null, source: trimmed, flags, reason: "invalid-regex" };
    }
  }

  safeRegexCache.set(cacheKey, result);
  pruneMapToMaxSize(safeRegexCache, SAFE_REGEX_CACHE_MAX);
  return result;
}

export function compileSafeRegex(source: string, flags = ""): RegExp | null {
  return compileSafeRegexDetailed(source, flags).regex;
}
