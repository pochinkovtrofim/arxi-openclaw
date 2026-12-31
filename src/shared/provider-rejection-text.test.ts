import { expect, it } from "vitest";
import {
  formatProviderRejectionMarkdown,
  plainTextProviderRejection,
} from "./provider-rejection-text.js";

it("round-trips the original provider failure through Markdown without losing file separators", () => {
  const detail = String.raw`Inference stopped at C:\models\v1.2. [retry] *later*`;
  const summary = formatProviderRejectionMarkdown(detail);
  expect(summary).toContain(String.raw`C\:\\models\\v1\.2\.`);
  expect(plainTextProviderRejection(summary)).toBe("LLM request rejected: " + detail);
});

it.each([
  String.raw`LLM request rejected: C:\models\v1.2.`,
  String.raw`LLM request rejected: path \with an unrelated \* escape`,
  String.raw`Other issue: C\:\\models\\v1\.2\.`,
])("keeps a non-canonical or unrelated error intact: %s", (error) => {
  expect(plainTextProviderRejection(error)).toBe(error);
});
