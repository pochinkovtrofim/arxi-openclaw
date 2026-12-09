// Covers safe-regex checks for risky user-supplied patterns.
import { describe, expect, it } from "vitest";
import {
  compileSafeRegex,
  compileSafeRegexDetailed,
  testRegexWithBoundedInput,
} from "./safe-regex.js";

function expectCompiledRegex(pattern: string, flags?: string): RegExp {
  const re = compileSafeRegex(pattern, flags);
  expect(re).toBeInstanceOf(RegExp);
  if (!re) {
    throw new Error(`Expected ${pattern} to compile safely`);
  }
  return re;
}

describe("safe regex", () => {
  it.each([
    ["(a+)+$", null],
    ["(a|aa)+$", null],
    ["(a|aa){2}$", RegExp],
  ] as const)("compiles %s safely", (pattern, expected) => {
    if (expected === null) {
      expect(compileSafeRegex(pattern)).toBeNull();
      return;
    }
    expect(compileSafeRegex(pattern)).toBeInstanceOf(expected);
  });

  it("compiles common safe filter regex", () => {
    const re = expectCompiledRegex("^agent:.*:discord:");
    expect(re.test("agent:main:discord:channel:123")).toBe(true);
    expect(re.test("agent:main:telegram:channel:123")).toBe(false);
  });

  it("supports explicit flags", () => {
    const re = expectCompiledRegex("token=([A-Za-z0-9]+)", "gi");
    expect("TOKEN=abcd1234".replace(re, "***")).toBe("***");
  });

  it.each([
    ["   ", "empty"],
    ["(a+)+$", "unsafe-nested-repetition"],
    ["(a|a)+$", "unsafe-nested-repetition"],
    ["(ab|ac)+$", "unsafe-nested-repetition"],
    ["(\\w|\\d)+$", "unsafe-nested-repetition"],
    ["(a|.)+$", "unsafe-nested-repetition"],
    ["([a-z]|[a-f])+$", "unsafe-nested-repetition"],
    ["(a|aa){1,30}$", "unsafe-nested-repetition"],
    ["(a|a){5}$", "unsafe-nested-repetition"],
    ["(a?b|b)+$", "unsafe-nested-repetition"],
    ["\\w+\\w+$", "unsafe-nested-repetition"],
    [".*.*$", "unsafe-nested-repetition"],
    ["\\w+\\d+$", "unsafe-nested-repetition"],
    ["\\w+\\w+\\b", "unsafe-nested-repetition"],
    ["(invalid", "invalid-regex"],
    ["^agent:main$", null],
    ["(foo|bar)+$", null],
    ["(?:foo|bar)+$", null],
    ["([a-z]|[0-9])+$", null],
    ["(a|aa){4}$", null],
    ["^a+b+$", null],
    ["^\\s+\\S+$", null],
  ] as const)("returns structured reject reason for %s", (pattern, expected) => {
    expect(compileSafeRegexDetailed(pattern).reason).toBe(expected);
  });

  it("treats case-folding alternation overlap as unsafe when ignoreCase flag is set", () => {
    expect(compileSafeRegexDetailed("(a|A)+$", "").reason).toBeNull();
    expect(compileSafeRegexDetailed("(a|A)+$", "i").reason).toBe("unsafe-nested-repetition");
  });

  it("treats dot-and-newline alternation as disjoint without dotAll and unsafe with dotAll", () => {
    expect(compileSafeRegexDetailed("(?:.|\\n|\\r){0,40}?", "").reason).toBeNull();
    expect(compileSafeRegexDetailed("(?:.|\\n|\\r){0,40}?", "s").reason).toBe(
      "unsafe-nested-repetition",
    );
  });

  it.each([
    [/^agent:main:discord:/, `agent:main:discord:${"x".repeat(5000)}`, true],
    [/discord:tail$/, `${"x".repeat(5000)}discord:tail`, true],
    [/discord:tail$/, `${"x".repeat(5000)}telegram:tail`, false],
  ] as const)("checks bounded regex windows for %s", (pattern, input, expected) => {
    expect(testRegexWithBoundedInput(pattern, input)).toBe(expected);
  });
});
