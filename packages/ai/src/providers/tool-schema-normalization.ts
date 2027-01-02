import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { SCHEMA_MAP_KEYS, SCHEMA_NESTED_KEYS } from "./schema-walk.js";
import {
  inheritToolSchemaTruncation,
  reportToolSchemaTruncation,
  truncateToolSchemaDepth,
  wasToolSchemaTruncated,
} from "./tool-schema-depth.js";
import { getPublishedRuntimeToolInputSchema } from "./tool-schema-json-projection.js";
import { createToolSchemaNormalizationCache } from "./tool-schema-normalization-cache.js";
import {
  copySchemaMeta,
  SCHEMA_MAP_KEYS as OPENAPI_MAP_KEYS,
  SCHEMA_OBJECT_KEYS as OPENAPI_OBJECT_KEYS,
  SCHEMA_ARRAY_KEYS as OPENAPI_ARRAY_KEYS,
  SCHEMA_LITERAL_KEYS,
} from "./tool-schema-refs.js";

const OPENAPI_SCHEMA_ANNOTATION_KEYS = new Set([
  "discriminator",
  "externalDocs",
  "readOnly",
  "writeOnly",
  "xml",
  "example",
]);

function isNullSchemaLike(schema: unknown): boolean {
  if (!isRecord(schema)) {
    return false;
  }
  if (schema.type === "null") {
    return true;
  }
  if (Array.isArray(schema.type) && schema.type.includes("null")) {
    return true;
  }
  if ("const" in schema && schema.const === null) {
    return true;
  }
  return Array.isArray(schema.enum) && schema.enum.includes(null);
}

const OPENAI_NULLABLE_ANNOTATION_KEYS = new Set([
  "default",
  "description",
  "examples",
  "format",
  "title",
]);

function inferUnionBranchType(schema: Record<string, unknown>): string | undefined {
  const types = new Set<string>();
  const values = "const" in schema ? [schema.const] : schema.enum;
  if (Array.isArray(values)) {
    for (const value of values) {
      types.add(value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
    }
  }
  for (const [type, keywords] of [
    ["number", ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]],
    ["string", ["minLength", "maxLength", "pattern", "format"]],
    ["object", ["properties", "required"]],
    ["array", ["items"]],
  ] as const) {
    if (keywords.some((key) => key in schema)) {
      types.add(type);
    }
  }
  return types.size === 1 ? types.values().next().value : undefined;
}

type SchemaProfile = "compat" | "openapi" | "moonshot";
const publishedNormalizations = createToolSchemaNormalizationCache<unknown>();

function hasOwnEnumerableKey(record: Record<string, unknown>): boolean {
  for (const key in record) {
    if (Object.hasOwn(record, key)) {
      return true;
    }
  }
  return false;
}

function setOwnProperty(record: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(record, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    record[key] = value;
  }
}

function normalizeToolSchemaRecursive(
  schema: unknown,
  profile: SchemaProfile | `${SchemaProfile}-map`,
  depth = 0,
  inferBranchType = false,
): unknown {
  const mapProfile =
    profile === "compat-map"
      ? "compat"
      : profile === "openapi-map"
        ? "openapi"
        : profile === "moonshot-map"
          ? "moonshot"
          : undefined;
  if (Array.isArray(schema)) {
    if (mapProfile) {
      return schema;
    }
    let copy: unknown[] | undefined;
    for (let index = 0; index < schema.length; index += 1) {
      const entry = schema[index];
      const next = normalizeToolSchemaRecursive(entry, profile, 1, inferBranchType);
      if (next !== entry) {
        if (!copy) {
          copy = schema.slice();
        }
        copy[index] = next;
      }
    }
    return copy ?? schema;
  }
  if (!isRecord(schema)) {
    return schema;
  }

  const record = schema;
  let changed = false;
  let hadNullType = false;
  const nullable = profile === "openapi" && record.nullable === true;
  let copy: Record<string, unknown> | undefined;
  let remainingKeys = 0;
  const ensureCopy = () => (copy ??= { ...record });

  for (const key in record) {
    if (!Object.hasOwn(record, key)) {
      continue;
    }
    const value = record[key];
    if (
      profile === "compat" &&
      value === null &&
      (OPENAI_NULLABLE_ANNOTATION_KEYS.has(key) || key === "type")
    ) {
      hadNullType ||= key === "type";
      changed = true;
      delete ensureCopy()[key];
      continue;
    }
    if (profile === "openapi") {
      if (key === "nullable" || OPENAPI_SCHEMA_ANNOTATION_KEYS.has(key)) {
        changed = true;
        delete ensureCopy()[key];
        continue;
      }
      remainingKeys += 1;
      if (SCHEMA_LITERAL_KEYS.has(key) || key === "components") {
        continue;
      }
      let next = value;
      if (OPENAPI_MAP_KEYS.has(key) && isRecord(value)) {
        next = normalizeToolSchemaRecursive(value, "openapi-map", 1);
      } else if (OPENAPI_OBJECT_KEYS.has(key) && isRecord(value)) {
        next = normalizeToolSchemaRecursive(value, profile, 1);
      } else if (OPENAPI_ARRAY_KEYS.has(key) && Array.isArray(value)) {
        let arrCopy: unknown[] | undefined;
        for (let index = 0; index < value.length; index += 1) {
          const entry = value[index];
          const nextEntry = normalizeToolSchemaRecursive(entry, profile, 1);
          if (nextEntry !== entry) {
            if (!arrCopy) {
              arrCopy = value.slice();
            }
            arrCopy[index] = nextEntry;
          }
        }
        if (arrCopy) {
          next = arrCopy;
        }
      }
      if (next !== value) {
        changed = true;
        setOwnProperty(ensureCopy(), key, next);
      }
      continue;
    }
    remainingKeys += 1;
    let next = value;
    if (mapProfile) {
      next = normalizeToolSchemaRecursive(value, mapProfile, 1);
    } else if (SCHEMA_MAP_KEYS.has(key)) {
      next = normalizeToolSchemaRecursive(
        value,
        profile === "moonshot" ? "moonshot-map" : "compat-map",
        1,
      );
    } else if (SCHEMA_NESTED_KEYS.has(key)) {
      next = normalizeToolSchemaRecursive(
        value,
        profile === "moonshot" ? "moonshot" : "compat",
        1,
        profile === "moonshot" && (key === "anyOf" || key === "oneOf"),
      );
    }
    if (next !== value) {
      changed = true;
      setOwnProperty(ensureCopy(), key, next);
    }
  }

  if (mapProfile) {
    return changed && copy ? copy : schema;
  }

  const target = copy ?? record;

  if (profile === "moonshot") {
    if (inferBranchType && !("type" in target)) {
      const type = inferUnionBranchType(target);
      if (type) {
        ensureCopy().type = type;
        changed = true;
      }
    }
    return changed && copy ? copy : schema;
  }

  if (profile === "openapi") {
    if (nullable) {
      const normalized = ensureCopy();
      if ([normalized.allOf, normalized.anyOf, normalized.oneOf].some(Array.isArray)) {
        if (
          (Array.isArray(normalized.anyOf) && normalized.anyOf.some(isNullSchemaLike)) ||
          (Array.isArray(normalized.oneOf) && normalized.oneOf.some(isNullSchemaLike))
        ) {
          return normalized;
        }
        const wrapped = { anyOf: [normalized, { type: "null" }] };
        copySchemaMeta(normalized, wrapped);
        return wrapped;
      }
      const type = normalized.type;
      if (typeof type === "string" && type !== "null") {
        normalized.type = [type, "null"];
      } else if (Array.isArray(type) && !type.includes("null")) {
        normalized.type = [...type, "null"];
      }
      if (Array.isArray(normalized.enum) && !normalized.enum.includes(null)) {
        normalized.enum = [...normalized.enum, null];
      }
      return normalized;
    }
    return changed && copy ? copy : schema;
  }

  if (profile === "compat") {
    if (remainingKeys === 0) {
      if (depth !== 0) {
        return schema;
      }
      return { type: "object", properties: {}, required: [], additionalProperties: false };
    }

    const current = copy ?? record;
    const hasObjectShapeHints =
      (current.properties &&
        typeof current.properties === "object" &&
        !Array.isArray(current.properties)) ||
      Array.isArray(current.required);
    const hasArrayShapeHints = "items" in current;
    if (!("type" in current) && hasObjectShapeHints !== hasArrayShapeHints) {
      ensureCopy().type = hasObjectShapeHints ? "object" : "array";
      changed = true;
    } else if (hadNullType && !("type" in current)) {
      ensureCopy().type = null;
    }
    if ((copy ?? record).type === "object" && !("properties" in (copy ?? record))) {
      ensureCopy().properties = {};
      changed = true;
    }
  }

  const finalTarget = copy ?? record;
  const hasEmptyProperties =
    isRecord(finalTarget.properties) && !hasOwnEnumerableKey(finalTarget.properties);

  if (finalTarget.type === "object" && !Array.isArray(finalTarget.required) && hasEmptyProperties) {
    ensureCopy().required = [];
    changed = true;
  }
  if (
    (copy ?? record).type === "object" &&
    hasEmptyProperties &&
    !("additionalProperties" in (copy ?? record))
  ) {
    ensureCopy().additionalProperties = false;
    changed = true;
  }

  return changed && copy ? copy : schema;
}

export function normalizeToolSchema(
  schema: Record<string, unknown>,
  profile: "moonshot",
  toolName?: string,
): Record<string, unknown>;
export function normalizeToolSchema(
  schema: unknown,
  profile: "compat" | "openapi",
  toolName?: string,
): unknown;
export function normalizeToolSchema(
  schema: unknown,
  profile: SchemaProfile,
  toolName?: string,
): unknown {
  const source =
    schema && typeof schema === "object" && getPublishedRuntimeToolInputSchema(schema)
      ? schema
      : undefined;
  if (source) {
    if (wasToolSchemaTruncated(source)) {
      reportToolSchemaTruncation(source, toolName);
    }
    const cached = publishedNormalizations.get(source, profile);
    if (cached !== undefined) {
      return cached;
    }
  }
  const bounded = source ?? truncateToolSchemaDepth(schema, toolName);
  const normalized = inheritToolSchemaTruncation(
    bounded,
    normalizeToolSchemaRecursive(bounded, profile),
  );
  return source ? publishedNormalizations.remember(source, profile, normalized) : normalized;
}
