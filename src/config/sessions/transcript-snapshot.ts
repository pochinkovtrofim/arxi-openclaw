import { isProxy } from "node:util/types";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  freezeJsonSnapshot,
  freezeTrustedTranscriptJsonTree,
  isDeeplyFrozenPlainData,
  isKnownDeeplyFrozenPlainData,
} from "../../shared/immutable-data.js";
import type { SessionTranscriptBoundedActiveContext } from "./session-accessor.sqlite-contract.js";
import type { SessionTranscriptReadSnapshot } from "./session-history-read.types.js";
import { isOwnedTranscriptPayload, retainOwnedTranscriptPayload } from "./transcript-json.js";

function rejectTranscriptMapMutation(): never {
  throw new TypeError("Transcript snapshot maps are immutable");
}

const immutableMapMethods = {
  set: { value: rejectTranscriptMapMutation },
  delete: { value: rejectTranscriptMapMutation },
  clear: { value: rejectTranscriptMapMutation },
};

export function freezeTranscriptEvents<T extends readonly unknown[]>(events: T): T {
  if (isOwnedTranscriptPayload(events)) {
    return events;
  }
  for (const event of events) {
    if (!event || typeof event !== "object" || isOwnedTranscriptPayload(event)) {
      continue;
    }
    freezeTrustedTranscriptJsonTree(event);
    retainOwnedTranscriptPayload(event);
    if (isRecord(event) && event.type === "message" && isRecord(event.message)) {
      retainOwnedTranscriptPayload(event.message);
    }
  }
  retainOwnedTranscriptPayload(events);
  return Object.freeze(events);
}

export function freezeTranscriptSnapshot<
  T extends SessionTranscriptReadSnapshot | SessionTranscriptBoundedActiveContext,
>(snapshot: T): T {
  if (isOwnedTranscriptPayload(snapshot)) {
    return snapshot;
  }
  freezeTranscriptEvents(snapshot.events);
  Object.freeze(snapshot.version);
  if ("parents" in snapshot) {
    for (const range of snapshot.firstKeptRanges.values()) {
      Object.freeze(range);
    }
    for (const map of [snapshot.opaqueParents, snapshot.parents, snapshot.firstKeptRanges]) {
      Object.freeze(Object.defineProperties(map, immutableMapMethods));
    }
    const prefixes = snapshot.cacheTtlProjectionPrefixes;
    if (prefixes) {
      for (const prefix of prefixes) {
        Object.freeze(prefix.anchorIds);
        Object.freeze(prefix.entries);
        Object.freeze(prefix);
      }
      Object.freeze(prefixes);
    }
  } else {
    Object.freeze(snapshot.eventJson);
    Object.freeze(snapshot.eventSeqs);
  }
  retainOwnedTranscriptPayload(snapshot);
  return Object.freeze(snapshot);
}

class NativeCloneRequired extends Error {
  constructor() {
    super("Opaque session snapshot requires native cloning");
  }
}

function setClonedProperty(target: object, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    (target as Record<string, unknown>)[key] = value;
  }
}

export function cloneTranscriptView<T>(
  snapshot: T,
  {
    shareImmutablePayloads = true,
    freeze = false,
  }: {
    shareImmutablePayloads?: boolean;
    freeze?: boolean;
  } = {},
): T {
  const copies = new Map<object, object>();
  let plain = true;
  const copyOwnSymbols = (source: object, target: object): void => {
    const symbols = Object.getOwnPropertySymbols(source);
    if (symbols.length === 0) {
      return;
    }
    plain = false;
    for (const key of symbols) {
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      if (descriptor && "value" in descriptor) {
        Object.defineProperty(target, key, {
          ...descriptor,
          value: cloneTrustedPlain(descriptor.value),
        });
      }
    }
  };
  const cloneTrustedPlain = (value: unknown): unknown => {
    if (typeof value === "function" || typeof value === "symbol") {
      throw new NativeCloneRequired();
    }
    if (value === null || typeof value !== "object") {
      return value;
    }
    const existing = copies.get(value);
    if (existing) {
      return existing;
    }
    const prototype = Object.getPrototypeOf(value);
    if (Array.isArray(value) && prototype === Array.prototype) {
      const length = value.length;
      const result: unknown[] = [];
      result.length = length;
      copies.set(value, result);
      for (let index = 0; index < length; index += 1) {
        if (Object.hasOwn(value, index)) {
          result[index] = cloneTrustedPlain(value[index]);
        }
      }
      copyOwnSymbols(value, result);
      return result;
    }
    if (prototype === Object.prototype || prototype === null) {
      const record = value as Record<string, unknown>;
      const result: Record<string, unknown> = {};
      copies.set(value, result);
      for (const key in record) {
        if (Object.hasOwn(record, key)) {
          setClonedProperty(result, key, cloneTrustedPlain(record[key]));
        }
      }
      copyOwnSymbols(value, result);
      return result;
    }
    return copy(value);
  };
  const copy = (value: unknown): unknown => {
    if (typeof value === "function" || typeof value === "symbol") {
      throw new NativeCloneRequired();
    }
    if (value === null || typeof value !== "object") {
      return value;
    }
    if (isProxy(value)) {
      throw new NativeCloneRequired();
    }
    const knownTrusted = isOwnedTranscriptPayload(value) || isKnownDeeplyFrozenPlainData(value);
    if (shareImmutablePayloads && (knownTrusted || isDeeplyFrozenPlainData(value))) {
      return value;
    }
    if (copies.has(value)) {
      return copies.get(value);
    }
    if (knownTrusted) {
      const prototype = Object.getPrototypeOf(value);
      if (
        (Array.isArray(value) && prototype === Array.prototype) ||
        prototype === Object.prototype ||
        prototype === null
      ) {
        return cloneTrustedPlain(value);
      }
    }
    const prototype = Object.getPrototypeOf(value);
    if (value instanceof Map && prototype === Map.prototype) {
      plain = false;
      const result = new Map<unknown, unknown>();
      copies.set(value, result);
      value.forEach((member, key) => result.set(copy(key), copy(member)));
      return result;
    }
    if (value instanceof Set && prototype === Set.prototype) {
      plain = false;
      const result = new Set<unknown>();
      copies.set(value, result);
      value.forEach((member) => result.add(copy(member)));
      return result;
    }
    if (prototype !== Object.prototype && prototype !== null && prototype !== Array.prototype) {
      throw new NativeCloneRequired();
    }
    const result: object = Array.isArray(value) ? [] : {};
    if (Array.isArray(result) && Array.isArray(value)) {
      result.length = value.length;
    }
    copies.set(value, result);
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!("value" in descriptor)) {
        throw new NativeCloneRequired();
      }
      setClonedProperty(result, key, copy(descriptor.value));
    }
    for (const key of Object.getOwnPropertySymbols(value)) {
      plain = false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if ("value" in descriptor) {
        descriptor.value = copy(descriptor.value);
        Object.defineProperty(result, key, descriptor);
      }
    }
    return result;
  };
  try {
    // SAFETY: Copying containers preserves the snapshot's shape and shared references.
    const cloned = copy(snapshot) as T;
    if (freeze) {
      if (!plain) {
        return freezeJsonSnapshot(cloned);
      }
      for (const container of copies.values()) {
        Object.freeze(container);
      }
    }
    return cloned;
  } catch (error) {
    if (!(error instanceof NativeCloneRequired)) {
      throw error;
    }
    const cloned = structuredClone(snapshot);
    return freeze ? freezeJsonSnapshot(cloned) : cloned;
  }
}
