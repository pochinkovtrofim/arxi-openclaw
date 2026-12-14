import { truncateUtf8Suffix } from "../../utils/utf8-truncate.js";

function endsWithHighSurrogate(text: string): boolean {
  if (text.length === 0) {
    return false;
  }
  const code = text.charCodeAt(text.length - 1);
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Keeps the last `maxBytes` of UTF-8 output in two segments: the tail of the older output, and
 * the newer chunks, joined lazily. Output is cut once per `maxBytes`, not once per chunk.
 */
export function createOutputTail(maxBytes: number) {
  let older = "";
  let newer = "";
  return {
    append(chunk: string) {
      newer += chunk;
      if (newer.length > maxBytes) {
        // Every UTF-16 unit takes a byte or more, so nothing older can still be in the tail.
        // Keep a trailing lone high surrogate in `newer` so the next chunk's low surrogate
        // can complete the pair before UTF-8 truncation encodes it as U+FFFD.
        if (endsWithHighSurrogate(newer)) {
          older = truncateUtf8Suffix(newer.slice(0, -1), maxBytes);
          newer = newer.slice(-1);
        } else {
          older = truncateUtf8Suffix(newer, maxBytes);
          newer = "";
        }
      }
    },
    read: () => truncateUtf8Suffix(older + newer, maxBytes),
  };
}
