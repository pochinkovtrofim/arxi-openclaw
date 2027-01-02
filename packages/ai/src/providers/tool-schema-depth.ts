import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getAiTransportHost } from "../host.js";
import { SCHEMA_ARRAY_KEYS, SCHEMA_MAP_KEYS, SCHEMA_OBJECT_KEYS } from "./schema-walk.js";

export const MAX_TOOL_SCHEMA_DEPTH = 128;

export type ToolSchemaPosition = {
  kind: "schema" | "map" | "array" | "dependencies";
  depth: number;
};

export function toolSchemaChildPosition(
  position: ToolSchemaPosition | undefined,
  parent: object,
  key: string,
  child: unknown,
): ToolSchemaPosition | undefined {
  if (!position || (typeof child !== "boolean" && (!child || typeof child !== "object"))) {
    return undefined;
  }
  if (position.kind === "dependencies" && Array.isArray(child)) {
    return undefined;
  }
  if (position.kind !== "schema" || Array.isArray(parent)) {
    return { kind: "schema", depth: position.depth + 1 };
  }
  if (SCHEMA_MAP_KEYS.has(key) && isRecord(child)) {
    return {
      kind: key === "dependencies" ? "dependencies" : "map",
      depth: position.depth,
    };
  }
  if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(child)) {
    return { kind: "array", depth: position.depth };
  }
  return SCHEMA_OBJECT_KEYS.has(key) ? { kind: "schema", depth: position.depth + 1 } : undefined;
}

const reportedSchemas = new WeakMap<object, Set<string>>();
const truncatedSchemaResults = new WeakSet<object>();

export function wasToolSchemaTruncated(schema: unknown): boolean {
  return schema !== null && typeof schema === "object" && truncatedSchemaResults.has(schema);
}

export function inheritToolSchemaTruncation<T>(source: unknown, result: T, truncated = false): T {
  if (result && typeof result === "object") {
    if (truncated || wasToolSchemaTruncated(source)) {
      truncatedSchemaResults.add(result);
    }
    const names = source && typeof source === "object" ? reportedSchemas.get(source) : undefined;
    if (names) {
      reportedSchemas.set(result, names);
    }
  }
  return result;
}

export function reportToolSchemaTruncation(schema: unknown, toolName?: string): void {
  if (!schema || typeof schema !== "object") {
    return;
  }
  const names = reportedSchemas.get(schema) ?? new Set<string>();
  reportedSchemas.set(schema, names);
  if (!toolName || names.has(toolName)) {
    return;
  }
  names.add(toolName);
  getAiTransportHost().logWarn(
    "[tool-schema]",
    `Tool "${toolName}" schema exceeds ${MAX_TOOL_SCHEMA_DEPTH} nested levels; deep subschemas were replaced with {}. The tool remains available with reduced validation.`,
  );
}

const KIND_SCHEMA = 0;
const KIND_MAP = 1;
const KIND_ARRAY = 2;
const KIND_DEPENDENCIES = 3;

export function truncateToolSchemaDepth(schema: unknown, toolName?: string): unknown {
  if (!schema || typeof schema !== "object") {
    return schema;
  }
  const ancestors = new Set<object>();
  let truncated = false;
  function visit(node: unknown, kind: number, depth: number): unknown {
    if (kind === KIND_SCHEMA && wasToolSchemaTruncated(node)) {
      truncated = true;
    }
    if (kind === KIND_SCHEMA && depth > MAX_TOOL_SCHEMA_DEPTH) {
      truncated = true;
      return {};
    }
    if (!node || typeof node !== "object") {
      return node;
    }
    if (ancestors.has(node)) {
      throw new TypeError("Tool schema contains a circular reference.");
    }
    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        let copy: unknown[] | undefined;
        for (let index = 0; index < node.length; index += 1) {
          const entry = node[index];
          let next = entry;
          if (
            (typeof entry === "boolean" || (entry !== null && typeof entry === "object")) &&
            !(kind === KIND_DEPENDENCIES && Array.isArray(entry))
          ) {
            next = visit(entry, KIND_SCHEMA, depth + 1);
          }
          if (next !== entry) {
            if (!copy) {
              copy = node.slice();
            }
            copy[index] = next;
          }
        }
        return copy ?? node;
      }
      const record = node as Record<string, unknown>;
      let copy: Record<string, unknown> | undefined;
      for (const key in record) {
        if (!Object.hasOwn(record, key)) {
          continue;
        }
        const value = record[key];
        let next = value;
        if (typeof value === "boolean" || (value !== null && typeof value === "object")) {
          if (kind === KIND_DEPENDENCIES && Array.isArray(value)) {
            // Dependency arrays list property names, not nested schemas.
          } else if (kind !== KIND_SCHEMA) {
            next = visit(value, KIND_SCHEMA, depth + 1);
          } else if (SCHEMA_MAP_KEYS.has(key) && isRecord(value)) {
            next = visit(value, key === "dependencies" ? KIND_DEPENDENCIES : KIND_MAP, depth);
          } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
            next = visit(value, KIND_ARRAY, depth);
          } else if (SCHEMA_OBJECT_KEYS.has(key)) {
            next = visit(value, KIND_SCHEMA, depth + 1);
          }
        }
        if (next !== value) {
          if (!copy) {
            copy = { ...record };
          }
          if (key === "__proto__") {
            Object.defineProperty(copy, key, {
              value: next,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          } else {
            copy[key] = next;
          }
        }
      }
      return copy ?? node;
    } finally {
      ancestors.delete(node);
    }
  }
  const normalized = visit(schema, KIND_SCHEMA, 0);
  if (truncated) {
    reportToolSchemaTruncation(schema, toolName);
  }
  return inheritToolSchemaTruncation(schema, normalized, truncated);
}
