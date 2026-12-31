export const SECTION_ORDER_CHANGED =
  "Section order changed. The complete current system prompt below replaces all earlier sections and their order.\n\n";

export const OPENING_TEXT = "the opening text";

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

function splitAtHeadings(text: string): string[] {
  const sections: string[] = [];
  let current = "";
  let fence: string | undefined;
  for (const line of text.split(/(?<=\n)/)) {
    const marker = FENCE.exec(line)?.[1];
    if (fence === undefined && line.startsWith("## ") && current) {
      sections.push(current);
      current = "";
    }
    if (marker && fence === undefined) {
      fence = marker;
    } else if (
      marker &&
      fence &&
      marker[0] === fence[0] &&
      marker.length >= fence.length &&
      !line.trim().slice(marker.length)
    ) {
      fence = undefined;
    }
    current += line;
  }
  return [...sections, current];
}

export function splitPromptSections(text: string): string[] {
  return splitAtHeadings(text).filter((section) => section.trim());
}

function promptSections(text: string) {
  const sections = new Map<string, string[]>();
  const order = new Set<string>();
  for (const section of splitAtHeadings(text)) {
    const lineEnd = section.indexOf("\n");
    const heading = section.startsWith("## ")
      ? section.slice(0, lineEnd < 0 ? section.length : lineEnd)
      : "";
    const group = sections.get(heading) ?? [];
    order.add(JSON.stringify([heading, group.length]));
    group.push(section);
    sections.set(heading, group);
  }
  return { sections, order };
}

// Region comments and blank lines move with the cache boundary; they carry no instructions.
const PROMPT_LAYOUT_LINE = /^(?:<!-- \/?openclaw:attempt:(?:STABLE|DYNAMIC) -->)+$/gm;

function promptInstructions(section: string): string {
  return section
    .replace(PROMPT_LAYOUT_LINE, "")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

export function promptDelta(previous: string, current: string): string[] {
  const before = promptSections(previous);
  const after = promptSections(current);
  const beforeOrder = [...before.order].filter((heading) => after.order.has(heading));
  const afterOrder = [...after.order].filter((heading) => before.order.has(heading));
  const ambiguous = [...after.sections].some(([heading, group]) => {
    const count = before.sections.get(heading)?.length ?? 0;
    return count > 0 && count !== group.length && Math.max(count, group.length) > 1;
  });
  if (ambiguous || beforeOrder.some((heading, index) => heading !== afterOrder[index])) {
    return [SECTION_ORDER_CHANGED + current];
  }
  const sections: string[] = [];
  const headings = [...after.sections.keys()];
  const lastKept = headings.findLastIndex((heading) => before.sections.has(heading));
  for (const [index, [heading, group]] of [...after.sections].entries()) {
    const section = group.join("");
    const beforeSection = before.sections.get(heading)?.join("");
    if (beforeSection === undefined && index < lastKept) {
      sections.push(
        `${section.trimEnd()}\n(Placed ${index ? `after ${headings[index - 1] || OPENING_TEXT}` : "first"}.)`,
      );
    } else if (
      beforeSection === undefined ||
      promptInstructions(beforeSection) !== promptInstructions(section)
    ) {
      const compactSkills =
        beforeSection !== undefined && heading === "## Skills"
          ? skillsSectionDelta(beforeSection, section)
          : undefined;
      if (compactSkills !== undefined) {
        if (compactSkills) {
          sections.push(compactSkills);
        }
      } else {
        sections.push(section);
      }
    }
    before.sections.delete(heading);
  }
  for (const heading of before.sections.keys()) {
    sections.push(`${heading}\n(removed)`);
  }
  return sections;
}

const SKILLS_CATALOG_OPEN = "\n<available_skills>\n";
const SKILLS_CATALOG_CLOSE = "\n</available_skills>\n";
const SKILL_BLOCK_RE = /\n[ ]{2}<skill>\n[\s\S]*?\n[ ]{2}<\/skill>/g;
const SKILL_NAME_RE = /^[ ]{4}<name>(.*)<\/name>$/mu;

type ParsedSkillsCatalogSection = {
  prose: string;
  blocks: Map<string, string>;
};

function parseSkillsCatalogSection(section: string): ParsedSkillsCatalogSection | undefined {
  const padded = `\n${section}\n`;
  const open = padded.indexOf(SKILLS_CATALOG_OPEN);
  const close = padded.indexOf(SKILLS_CATALOG_CLOSE, open);
  const repeated =
    padded.includes(SKILLS_CATALOG_OPEN, open + 1) ||
    padded.includes(SKILLS_CATALOG_CLOSE, close + 1);
  if (open < 0 || close < 0 || repeated) {
    return undefined;
  }
  const start = open + SKILLS_CATALOG_OPEN.length - 2;
  const end = close - 1;
  const body = section.slice(start, end);
  const blocks = new Map<string, string>();
  let cursor = 0;
  for (const match of body.matchAll(SKILL_BLOCK_RE)) {
    if (body.slice(cursor, match.index).trim()) {
      return undefined;
    }
    const block = match[0];
    const name = SKILL_NAME_RE.exec(block)?.[1]?.trim();
    if (!name || blocks.has(name)) {
      return undefined;
    }
    blocks.set(name, block.slice(1));
    cursor = match.index + block.length;
  }
  if (body.slice(cursor).trim()) {
    return undefined;
  }
  const prose = `${section.slice(0, start)}\n${section.slice(end)}`;
  return { prose, blocks };
}

function skillsSectionDelta(beforeSection: string, afterSection: string): string | undefined {
  const before = parseSkillsCatalogSection(beforeSection);
  const after = parseSkillsCatalogSection(afterSection);
  if (!before || !after || promptInstructions(before.prose) !== promptInstructions(after.prose)) {
    return undefined;
  }
  const addedOrUpdated: string[] = [];
  for (const [name, block] of after.blocks) {
    if (before.blocks.get(name) !== block) {
      addedOrUpdated.push(block);
    }
  }
  const removed: string[] = [];
  for (const name of before.blocks.keys()) {
    if (!after.blocks.has(name)) {
      removed.push(name);
    }
  }
  if (addedOrUpdated.length === 0 && removed.length === 0) {
    return "";
  }
  const lines = [
    "## Skills (delta)",
    "The available skills catalog changed since the session started.",
  ];
  if (addedOrUpdated.length > 0) {
    lines.push(
      "Added or updated skills:",
      "<available_skills>",
      ...addedOrUpdated,
      "</available_skills>",
    );
  }
  if (removed.length > 0) {
    lines.push(`Removed skills: ${removed.join(", ")}`);
  }
  return lines.join("\n");
}
