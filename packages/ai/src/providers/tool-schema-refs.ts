import { parseLocalSchemaRefPointer } from "@openclaw/normalization-core/json-schema";
import { isRecord as isSchemaRecord } from "@openclaw/normalization-core/record-coerce";
import { SCHEMA_ARRAY_KEYS, SCHEMA_MAP_KEYS, SCHEMA_OBJECT_KEYS } from "./schema-walk.js";
import {
  MAX_TOOL_SCHEMA_DEPTH,
  inheritToolSchemaTruncation,
  reportToolSchemaTruncation,
  truncateToolSchemaDepth,
} from "./tool-schema-depth.js";

export { SCHEMA_ARRAY_KEYS, SCHEMA_MAP_KEYS, SCHEMA_OBJECT_KEYS } from "./schema-walk.js";

export function setOwnSchemaProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  target[key] = value;
}

export type SchemaDefs = {
  $defs: Map<string, unknown>;
  definitions: Map<string, unknown>;
};

export function copySchemaMeta(from: Record<string, unknown>, to: Record<string, unknown>): void {
  for (const key of ["title", "description", "default"] as const) {
    if (key in from && from[key] !== undefined) {
      to[key] = from[key];
    }
  }
}

export function extendSchemaDefs(
  defs: SchemaDefs | undefined,
  schema: Record<string, unknown>,
): SchemaDefs | undefined {
  const defsEntry = isSchemaRecord(schema.$defs) ? schema.$defs : undefined;
  const legacyDefsEntry = isSchemaRecord(schema.definitions) ? schema.definitions : undefined;

  if (!defsEntry && !legacyDefsEntry) {
    return defs;
  }

  const next: SchemaDefs = {
    $defs: new Map(defs?.$defs),
    definitions: new Map(defs?.definitions),
  };
  if (defsEntry) {
    for (const [key, value] of Object.entries(defsEntry)) {
      next.$defs.set(key, value);
    }
  }
  if (legacyDefsEntry) {
    for (const [key, value] of Object.entries(legacyDefsEntry)) {
      next.definitions.set(key, value);
    }
  }
  return next;
}

function resolveJsonPointerPath(value: unknown, tokens: readonly string[]): unknown {
  let current = value;
  for (const key of tokens) {
    if (!current || typeof current !== "object") {
      return undefined;
    }
    if (Array.isArray(current)) {
      const index = /^(?:0|[1-9]\d*)$/.test(key) ? Number(key) : -1;
      if (index < 0 || index >= current.length) {
        return undefined;
      }
      current = current[index];
      continue;
    }
    if (!isSchemaRecord(current) || !Object.hasOwn(current, key)) {
      return undefined;
    }
    current = current[key];
  }
  return current;
}

export const SCHEMA_LITERAL_KEYS = new Set(["const", "default", "enum", "examples"]);

function tryResolveLocalRef(
  ref: string,
  defs: SchemaDefs | undefined,
  rootDocument: unknown,
): unknown {
  const tokens = parseLocalSchemaRefPointer(ref);
  if (!tokens) {
    return undefined;
  }
  const [table, name, ...remainingPath] = tokens;
  if (defs && name && (table === "$defs" || table === "definitions")) {
    const resolved = (table === "$defs" ? defs.$defs : defs.definitions).get(name);
    if (resolved !== undefined) {
      return resolveJsonPointerPath(resolved, remainingPath);
    }
  }
  return resolveJsonPointerPath(rootDocument, tokens);
}

function inlineLocalSchemaRefsWithDefs(
  schema: unknown,
  defs: SchemaDefs | undefined,
  refStack: Set<string> | undefined,
  state: { unresolvedLocalRefs: boolean; truncated: boolean; inlinedRef: boolean },
  rootDocument: unknown,
  depth = 0,
): unknown {
  if (depth > MAX_TOOL_SCHEMA_DEPTH) {
    state.truncated = true;
    return {};
  }
  if (Array.isArray(schema)) {
    let copied: unknown[] | undefined;
    for (let index = 0; index < schema.length; index += 1) {
      const entry = schema[index];
      const next = inlineLocalSchemaRefsWithDefs(
        entry,
        defs,
        refStack,
        state,
        rootDocument,
        depth + 1,
      );
      if (copied) {
        copied[index] = next;
      } else if (next !== entry) {
        copied = schema.slice(0, index);
        copied.length = schema.length;
        copied[index] = next;
      }
    }
    return copied ?? schema;
  }

  if (!isSchemaRecord(schema)) {
    return schema;
  }
  const obj = schema;
  const nextDefs = extendSchemaDefs(defs, obj);
  const refValue = typeof obj.$ref === "string" ? obj.$ref : undefined;

  if (refValue) {
    if (refStack?.has(refValue)) {
      state.inlinedRef = true;
      return {};
    }
    const resolved = tryResolveLocalRef(refValue, nextDefs, rootDocument);
    if (resolved === undefined) {
      if (refValue.startsWith("#/") || parseLocalSchemaRefPointer(refValue)) {
        state.unresolvedLocalRefs = true;
      }
      return { ...obj };
    }
    state.inlinedRef = true;
    const nextRefStack = new Set(refStack);
    nextRefStack.add(refValue);
    const inlined = inlineLocalSchemaRefsWithDefs(
      resolved,
      nextDefs,
      nextRefStack,
      state,
      rootDocument,
      depth + 1,
    );
    if (!isSchemaRecord(inlined)) {
      return inlined;
    }
    const result: Record<string, unknown> = { ...inlined };
    copySchemaMeta(obj, result);
    if (obj.nullable === true) {
      result.nullable = true;
    }
    return result;
  }

  let result: Record<string, unknown> | undefined;
  let droppedDefs = false;
  const ensureResult = (stopBeforeKey: string): Record<string, unknown> => {
    if (result) {
      return result;
    }
    result = {};
    for (const prevKey in obj) {
      if (!Object.hasOwn(obj, prevKey)) {
        continue;
      }
      if (prevKey === stopBeforeKey) {
        break;
      }
      if (prevKey === "$defs" || prevKey === "definitions" || prevKey === "components") {
        continue;
      }
      setOwnSchemaProperty(result, prevKey, obj[prevKey]);
    }
    return result;
  };
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) {
      continue;
    }
    if (key === "$defs" || key === "definitions" || key === "components") {
      droppedDefs = true;
      ensureResult(key);
      continue;
    }
    const value = obj[key];
    let next = value;
    if (SCHEMA_MAP_KEYS.has(key) && isSchemaRecord(value)) {
      let nextMap: Record<string, unknown> | undefined;
      for (const entryKey in value) {
        if (!Object.hasOwn(value, entryKey)) {
          continue;
        }
        const entryVal = value[entryKey];
        let nextEntry = entryVal;
        if (!(key === "dependencies" && Array.isArray(entryVal))) {
          nextEntry = inlineLocalSchemaRefsWithDefs(
            entryVal,
            nextDefs,
            refStack,
            state,
            rootDocument,
            depth + 1,
          );
        }
        if (nextMap) {
          setOwnSchemaProperty(nextMap, entryKey, nextEntry);
        } else if (nextEntry !== entryVal) {
          nextMap = {};
          for (const prevEntryKey in value) {
            if (!Object.hasOwn(value, prevEntryKey)) {
              continue;
            }
            if (prevEntryKey === entryKey) {
              break;
            }
            setOwnSchemaProperty(nextMap, prevEntryKey, value[prevEntryKey]);
          }
          setOwnSchemaProperty(nextMap, entryKey, nextEntry);
        }
      }
      if (nextMap) {
        next = nextMap;
      }
    } else if (SCHEMA_OBJECT_KEYS.has(key) && isSchemaRecord(value)) {
      next = inlineLocalSchemaRefsWithDefs(
        value,
        nextDefs,
        refStack,
        state,
        rootDocument,
        depth + 1,
      );
    } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      let nextArr: unknown[] | undefined;
      for (let index = 0; index < value.length; index += 1) {
        const entry = value[index];
        const nextEntry = inlineLocalSchemaRefsWithDefs(
          entry,
          nextDefs,
          refStack,
          state,
          rootDocument,
          depth + 1,
        );
        if (nextArr) {
          nextArr[index] = nextEntry;
        } else if (nextEntry !== entry) {
          nextArr = value.slice(0, index);
          nextArr.length = value.length;
          nextArr[index] = nextEntry;
        }
      }
      if (nextArr) {
        next = nextArr;
      }
    }
    if (result) {
      setOwnSchemaProperty(result, key, next);
    } else if (next !== value) {
      setOwnSchemaProperty(ensureResult(key), key, next);
    }
  }
  if (result && droppedDefs && state.unresolvedLocalRefs) {
    for (const key of ["$defs", "definitions", "components"]) {
      if (key in obj) {
        result[key] = obj[key];
      }
    }
  }
  return result ?? obj;
}

export function inlineLocalToolSchemaRefs(
  schema: unknown,
  toolName?: string,
  options?: { alreadyDepthBounded?: boolean },
): unknown {
  const state = { unresolvedLocalRefs: false, truncated: false, inlinedRef: false };
  // SAFETY: Objects, including legacy array roots, can carry definition-table keys.
  const schemaRecord = schema as Record<string, unknown>;
  const normalized = inlineLocalSchemaRefsWithDefs(
    schema,
    Array.isArray(schema) ? extendSchemaDefs(undefined, schemaRecord) : undefined,
    undefined,
    state,
    schema,
  );
  const bounded =
    options?.alreadyDepthBounded && !state.inlinedRef
      ? normalized
      : truncateToolSchemaDepth(normalized);
  if (state.truncated || bounded !== normalized) {
    reportToolSchemaTruncation(schema, toolName);
  }
  return inheritToolSchemaTruncation(schema, bounded, state.truncated);
}

export function canPreserveRootSchemaRefs(schema: unknown): boolean {
  if (
    !isSchemaRecord(schema) ||
    schema.type !== "object" ||
    !isSchemaRecord(schema.properties) ||
    ["$defs", "definitions"].some((key) => key in schema && !isSchemaRecord(schema[key])) ||
    ["anyOf", "oneOf", "allOf"].some((key) => Array.isArray(schema[key])) ||
    "$ref" in schema
  ) {
    return false;
  }
  let hasRefs = false;
  function visit(node: unknown, inDefinitions = false): boolean {
    if (!isSchemaRecord(node)) {
      return true;
    }
    if (
      "$id" in node ||
      "id" in node ||
      "components" in node ||
      (node !== schema && ("$defs" in node || "definitions" in node))
    ) {
      return false;
    }
    if ("$ref" in node) {
      if (
        typeof node.$ref !== "string" ||
        !/^#\/(\$defs|definitions)\/[^/]+$/.test(node.$ref) ||
        node.nullable === true ||
        tryResolveLocalRef(node.$ref, undefined, schema) === undefined
      ) {
        return false;
      }
      hasRefs ||= !inDefinitions;
    }
    for (const [key, value] of Object.entries(node)) {
      if (SCHEMA_MAP_KEYS.has(key) && isSchemaRecord(value)) {
        const childInDefinitions = inDefinitions || key === "$defs" || key === "definitions";
        if (!Object.values(value).every((entry) => visit(entry, childInDefinitions))) {
          return false;
        }
      } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
        if (!value.every((entry) => visit(entry, inDefinitions))) {
          return false;
        }
      } else if (SCHEMA_OBJECT_KEYS.has(key) && !visit(value, inDefinitions)) {
        return false;
      }
    }
    return true;
  }
  return visit(schema) && hasRefs;
}
