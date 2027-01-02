import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { TSchema } from "typebox";
import { SCHEMA_MAP_KEY_LIST, SCHEMA_NESTED_KEY_LIST } from "./schema-walk.js";
import { truncateToolSchemaDepth, wasToolSchemaTruncated } from "./tool-schema-depth.js";
import { normalizeToolSchema } from "./tool-schema-normalization.js";

function hasOwnEnumerableKey(record: Record<string, unknown>): boolean {
  for (const key in record) {
    if (Object.hasOwn(record, key)) {
      return true;
    }
  }
  return false;
}

export function normalizeOpenAIStrictCompatSchema(schema: unknown, toolName?: string): TSchema {
  return normalizeToolSchema(schema, "compat", toolName) as TSchema;
}

export function findCompatClosedObjectPaths(schema: unknown, path: string): string[] {
  const violations: string[] = [];
  collectCompatClosedObjectPaths(truncateToolSchemaDepth(schema), [path], false, violations);
  return violations;
}

function collectCompatClosedObjectPaths(
  schema: unknown,
  segments: Array<string | number>,
  nested: boolean,
  violations: string[],
): void {
  if (Array.isArray(schema)) {
    for (let index = 0; index < schema.length; index += 1) {
      const entry = schema[index];
      if (entry && typeof entry === "object") {
        segments.push("[", index, "]");
        collectCompatClosedObjectPaths(entry, segments, true, violations);
        segments.length -= 3;
      }
    }
    return;
  }
  if (!isRecord(schema)) {
    return;
  }
  if (
    nested &&
    schema.type === "object" &&
    !("additionalProperties" in schema) &&
    (!isRecord(schema.patternProperties) || !hasOwnEnumerableKey(schema.patternProperties)) &&
    (!("properties" in schema) ||
      (isRecord(schema.properties) && !hasOwnEnumerableKey(schema.properties)))
  ) {
    violations.push(segments.join(""));
  }
  for (const key of SCHEMA_MAP_KEY_LIST) {
    const map = schema[key];
    if (isRecord(map)) {
      for (const name in map) {
        if (!Object.hasOwn(map, name)) {
          continue;
        }
        const child = map[name];
        if (child && typeof child === "object") {
          segments.push(".", key, ".", name);
          collectCompatClosedObjectPaths(child, segments, true, violations);
          segments.length -= 4;
        }
      }
    }
  }
  for (const key of SCHEMA_NESTED_KEY_LIST) {
    const child = schema[key];
    if (child && typeof child === "object") {
      segments.push(".", key);
      collectCompatClosedObjectPaths(child, segments, true, violations);
      segments.length -= 2;
    }
  }
}

function hasRegexLookaround(pattern: string): boolean {
  let inCharacterClass = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "\\") {
      index += 1;
    } else if (inCharacterClass) {
      inCharacterClass = char !== "]";
    } else if (char === "[") {
      inCharacterClass = true;
    } else if (char === "(" && /^\?<?[=!]/.test(pattern.slice(index + 1, index + 4))) {
      return true;
    }
  }
  return false;
}

export function findOpenAIStrictSchemaViolations(
  schema: unknown,
  path: string,
  options?: { requireObjectRoot?: boolean },
): string[] {
  const bounded = truncateToolSchemaDepth(schema);
  if (wasToolSchemaTruncated(bounded)) {
    return [`${path}.depth`];
  }
  const violations: string[] = [];
  collectStrictSchemaViolations(bounded, [path], options?.requireObjectRoot === true, violations);
  return violations;
}

function collectStrictSchemaViolations(
  schema: unknown,
  segments: Array<string | number>,
  requireObjectRoot: boolean,
  violations: string[],
): void {
  if (Array.isArray(schema)) {
    if (requireObjectRoot) {
      violations.push(`${segments.join("")}.type`);
      return;
    }
    for (let index = 0; index < schema.length; index += 1) {
      segments.push("[", index, "]");
      collectStrictSchemaViolations(schema[index], segments, false, violations);
      segments.length -= 3;
    }
    return;
  }
  if (!schema || typeof schema !== "object") {
    if (requireObjectRoot) {
      violations.push(`${segments.join("")}.type`);
    }
    return;
  }

  const record = schema as Record<string, unknown>;
  let cachedPath: string | undefined;
  const currentPath = () => (cachedPath ??= segments.join(""));
  if ("anyOf" in record) {
    violations.push(`${currentPath()}.anyOf`);
  }
  if ("oneOf" in record) {
    violations.push(`${currentPath()}.oneOf`);
  }
  if ("allOf" in record) {
    violations.push(`${currentPath()}.allOf`);
  }
  if (Array.isArray(record.type) && !record.type.every((type) => typeof type === "string")) {
    violations.push(`${currentPath()}.type`);
  }
  if (!("type" in record) && !("$ref" in record) && !("enum" in record) && !("const" in record)) {
    violations.push(`${currentPath()}.type`);
  }
  if (typeof record.pattern === "string" && hasRegexLookaround(record.pattern)) {
    violations.push(`${currentPath()}.pattern`);
  }

  const properties = isRecord(record.properties) ? record.properties : undefined;

  if (
    record.type === "object" ||
    (Array.isArray(record.type) && record.type.includes("object")) ||
    (record.type === undefined && properties !== undefined)
  ) {
    if (record.additionalProperties !== false) {
      violations.push(`${currentPath()}.additionalProperties`);
    }
    let requiredSet: Set<string> | undefined;
    if (Array.isArray(record.required)) {
      if (properties) {
        requiredSet = new Set<string>();
        for (const entry of record.required) {
          if (typeof entry === "string") {
            requiredSet.add(entry);
          }
        }
      }
    } else {
      violations.push(`${currentPath()}.required`);
    }
    if (requiredSet && properties) {
      for (const key in properties) {
        if (Object.hasOwn(properties, key) && !requiredSet.has(key)) {
          violations.push(`${currentPath()}.required.${key}`);
        }
      }
    }
  }

  for (const key of SCHEMA_MAP_KEY_LIST) {
    const schemaMap = record[key];
    if (!isRecord(schemaMap)) {
      continue;
    }
    for (const entryKey in schemaMap) {
      if (!Object.hasOwn(schemaMap, entryKey)) {
        continue;
      }
      segments.push(".", key, ".", entryKey);
      collectStrictSchemaViolations(schemaMap[entryKey], segments, false, violations);
      segments.length -= 4;
    }
  }
  for (const key of SCHEMA_NESTED_KEY_LIST) {
    const value = record[key];
    if (value && typeof value === "object") {
      segments.push(".", key);
      collectStrictSchemaViolations(value, segments, false, violations);
      segments.length -= 2;
    }
  }
}
