import { expect, it, vi } from "vitest";
import { truncateUtf8Suffix } from "../../utils/utf8-truncate.js";
import { createOutputTail } from "./execute-output-tail.js";

vi.mock("../../utils/utf8-truncate.js", { spy: true });

const MAX_BYTES = 64;
const TEXT = "line один 🙂\n日本語 résumé 👩‍👩‍👧 ".repeat(20);

/** Splits at code points, as the stdout decoder does. */
function split(text: string, size: number): string[] {
  const points = Array.from(text);
  return Array.from({ length: Math.ceil(points.length / size) }, (_, index) =>
    points.slice(index * size, (index + 1) * size).join(""),
  );
}

it.each([1, 3, 7, 40, 64, 65, 400])(
  "reads the same tail as the whole output cut once, in chunks of %i characters",
  (size) => {
    const tail = createOutputTail(MAX_BYTES);
    let whole = "";
    for (const chunk of split(TEXT, size)) {
      tail.append(chunk);
      whole += chunk;
      // A read in the middle of the output leaves the rest of it unaffected.
      expect(tail.read()).toBe(truncateUtf8Suffix(whole, MAX_BYTES));
    }
    expect(Buffer.byteLength(tail.read())).toBeLessThanOrEqual(MAX_BYTES);
    expect(tail.read()).not.toContain("�");
  },
);

it("cuts the output once per window instead of once per chunk", () => {
  const tail = createOutputTail(MAX_BYTES);
  vi.mocked(truncateUtf8Suffix).mockClear();
  for (let index = 0; index < 1_000; index++) {
    tail.append("abcd");
  }
  expect(vi.mocked(truncateUtf8Suffix).mock.calls.length).toBeLessThan((4 * 1_000) / MAX_BYTES);
  expect(tail.read()).toBe("abcd".repeat(MAX_BYTES / 4));
});

it("preserves a surrogate pair split across a window boundary", () => {
  const tail = createOutputTail(MAX_BYTES);
  const part1 = `${"a".repeat(MAX_BYTES)}\uD83D`;
  const part2 = "\uDE00";
  tail.append(part1);
  tail.append(part2);
  expect(tail.read()).toBe(truncateUtf8Suffix(part1 + part2, MAX_BYTES));
});
