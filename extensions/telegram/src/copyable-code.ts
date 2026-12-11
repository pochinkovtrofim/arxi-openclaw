import type { MarkdownIR, MarkdownStyleSpan } from "openclaw/plugin-sdk/text-chunking";

type CodeBlockMetadata = { blocks?: readonly { kind: string; start: number }[] };

// Telegram copies inline code on a tap but draws a pre block as a framed box
// whose copy takes its frame along, so code the author fenced or indented goes
// out as inline code; a table drawn as code has no block entry and keeps pre.
export function copyableCodeBlockStarts(ir: MarkdownIR): ReadonlySet<number> {
  const blocks = (ir as MarkdownIR & CodeBlockMetadata).blocks ?? [];
  return new Set(blocks.filter((block) => block.kind === "code_block").map((block) => block.start));
}

export function copyableCodeBlocksAsCode(ir: MarkdownIR): MarkdownIR {
  const starts = copyableCodeBlockStarts(ir);
  if (starts.size === 0) {
    return ir;
  }
  ir.styles = ir.styles.map((span): MarkdownStyleSpan => {
    if (span.style !== "code_block" || !starts.has(span.start)) {
      return span;
    }
    const end =
      ir.text[span.end - 1] === "\n" && span.end - 1 > span.start ? span.end - 1 : span.end;
    return { start: span.start, end, style: "code" };
  });
  return ir;
}
