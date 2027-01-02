type StableStringNormalizer = (value: string) => string;
type StableStringWriter = (chunk: string) => void;

const preserveString = (value: string) => value;

function serializePrimitive(
  value: unknown,
  normalizeString: StableStringNormalizer,
): string | undefined {
  if (value === null) {
    return "null";
  }
  if (value === undefined) {
    return "undefined";
  }
  const type = typeof value;
  if (type === "string") {
    return JSON.stringify(
      normalizeString === preserveString ? (value as string) : normalizeString(value as string),
    );
  }
  if (type === "number") {
    return Number.isFinite(value) ? String(value) : JSON.stringify(String(value));
  }
  if (type === "boolean") {
    return value ? "true" : "false";
  }
  if (type === "bigint") {
    return JSON.stringify(value.toString());
  }
  if (type !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  return undefined;
}

export function stableStringify(
  value: unknown,
  normalizeString: StableStringNormalizer = preserveString,
): string {
  const primitive = serializePrimitive(value, normalizeString);
  if (primitive !== undefined) {
    return primitive;
  }
  const parts: string[] = [];
  writeStableValue(value as object, new WeakSet(), normalizeString, (chunk) => {
    parts.push(chunk);
  });
  return parts.join("");
}

export function writeStableStringify(
  value: unknown,
  write: StableStringWriter,
  normalizeString: StableStringNormalizer = preserveString,
): void {
  const primitive = serializePrimitive(value, normalizeString);
  if (primitive !== undefined) {
    write(primitive);
    return;
  }
  writeStableValue(value as object, new WeakSet(), normalizeString, write);
}

function stringifyNested(
  value: unknown,
  stack: WeakSet<object>,
  normalizeString: StableStringNormalizer,
): string {
  const primitive = serializePrimitive(value, normalizeString);
  if (primitive !== undefined) {
    return primitive;
  }
  const parts: string[] = [];
  writeStableValue(value as object, stack, normalizeString, (chunk) => {
    parts.push(chunk);
  });
  return parts.join("");
}

function writeStableValue(
  value: object,
  stack: WeakSet<object>,
  normalizeString: StableStringNormalizer,
  write: StableStringWriter,
): void {
  if (stack.has(value)) {
    write('"[Circular]"');
    return;
  }

  stack.add(value);
  try {
    if (value instanceof Date) {
      write(
        `Date(${Number.isNaN(value.getTime()) ? "null" : JSON.stringify(normalizeString(value.toISOString()))})`,
      );
      return;
    }
    if (value instanceof RegExp) {
      write(`RegExp(${JSON.stringify(normalizeString(value.toString()))})`);
      return;
    }
    if (value instanceof Set || value instanceof Map) {
      const entries = Array.from(value, (entry: unknown) =>
        stringifyNested(entry, stack, normalizeString),
      ).toSorted(compareStableStrings);
      write(`${value instanceof Set ? "Set" : "Map"}([${entries.join(",")}])`);
      return;
    }
    if (value instanceof Error || value instanceof Uint8Array) {
      writeStableValue(
        value instanceof Error
          ? { name: value.name, message: value.message, stack: value.stack }
          : { type: "Uint8Array", data: encodeBase64(value) },
        stack,
        normalizeString,
        write,
      );
      return;
    }
    if (Array.isArray(value)) {
      write("[");
      for (let index = 0; index < value.length; index += 1) {
        if (index > 0) {
          write(",");
        }
        const entry = value[index];
        const primitive = serializePrimitive(entry, normalizeString);
        if (primitive !== undefined) {
          write(primitive);
        } else {
          writeStableValue(entry as object, stack, normalizeString, write);
        }
      }
      write("]");
      return;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    write("{");
    if (normalizeString === preserveString) {
      if (keys.length > 1) {
        keys.sort(); // oxlint-disable-line unicorn/no-array-sort -- keys is a private array.
      }
      let first = true;
      for (const key of keys) {
        write(first ? `${JSON.stringify(key)}:` : `,${JSON.stringify(key)}:`);
        first = false;
        const member = record[key];
        const primitive = serializePrimitive(member, normalizeString);
        if (primitive !== undefined) {
          write(primitive);
        } else {
          writeStableValue(member as object, stack, normalizeString, write);
        }
      }
    } else {
      const fields = keys
        .map((key) => ({ key, normalizedKey: normalizeString(key) }))
        // oxlint-disable-next-line unicorn/no-array-sort -- map creates a private entry array.
        .sort((left, right) => {
          const normalizedOrder = compareStableStrings(left.normalizedKey, right.normalizedKey);
          return normalizedOrder || compareStableStrings(left.key, right.key);
        });
      let first = true;
      for (const field of fields) {
        write(
          first
            ? `${JSON.stringify(field.normalizedKey)}:`
            : `,${JSON.stringify(field.normalizedKey)}:`,
        );
        first = false;
        const member = record[field.key];
        const primitive = serializePrimitive(member, normalizeString);
        if (primitive !== undefined) {
          write(primitive);
        } else {
          writeStableValue(member as object, stack, normalizeString, write);
        }
      }
    }
    write("}");
  } finally {
    stack.delete(value);
  }
}

function encodeBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function compareStableStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
