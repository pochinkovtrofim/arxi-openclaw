import { expect, it } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { writePersistedAuthProfileStateRaw } from "../../agents/auth-profiles/sqlite.js";
import {
  runOpenClawAgentWriteTransaction,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { importSqliteSessionRowsBatch } from "./session-accessor.sqlite-import.js";
import { readSessionTranscriptModelContext } from "./session-accessor.sqlite-model-context.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import {
  appendTranscriptEventInTransaction,
  replaceSqliteTranscriptEventsInTransaction,
  rewriteSqliteTranscriptEventRowsInTransaction,
} from "./session-accessor.sqlite-transcript-store.js";
import type { CompactedContextWorkerInput } from "./session-model-context-compacted.test-support.js";
import { readModelContextInWorker } from "./session-model-context-worker.test-support.js";
import { reconcileSessionTranscriptIndexInTransaction } from "./session-transcript-index.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";

const timestamp = "2026-01-01T00:00:00.000Z";
type Request = CompactedContextWorkerInput["requests"][number];
type Event = Record<string, unknown> & { type: string; id: string };
type Step =
  | "branch"
  | "compaction"
  | "leaf"
  | "reset"
  | "rewrite"
  | "side"
  | "truncate"
  | "turn"
  | "unknown";

function createRandom(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0;
    return ((state ^ (state >>> 12)) >>> 0) / 2 ** 32;
  };
  return {
    chance: (probability: number) => next() < probability,
    pick: <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!,
    int: (limit: number) => Math.floor(next() * limit),
  };
}

// A wider range, such as 1-60, belongs to a one-off run after changing these readers.
const [firstSeed, lastSeed] = (process.env.OPENCLAW_CONTEXT_PARITY_SEEDS ?? "1-4")
  .split("-")
  .map(Number) as [number, number];
const seeds = Array.from({ length: lastSeed - firstSeed + 1 }, (_, index) => firstSeed + index);

// Fenced, compacted and warm reads are shortcuts around one reference: a scan of every
// navigation row below the read fence. Random histories hold them to its exact bytes.
it.each(seeds)("reads any fenced history as a cold whole-session scan does (seed %i)", (seed) =>
  withOpenClawTestState({ label: `model-context-parity-${seed}` }, async (state) => {
    const random = createRandom(seed);
    const storePath = state.statePath("transcript.sqlite");
    const scopeOf = (sessionId: string) => ({
      agentId: "main",
      sessionId,
      sessionKey: `agent:main:${sessionId}`,
      storePath,
    });
    const scope = scopeOf("parity");
    const others = Array.from({ length: 6 }, (_, index) => scopeOf(`other-${index}`));
    const header = {
      type: "session",
      version: 3,
      id: scope.sessionId,
      timestamp,
      cwd: "/synthetic",
    };
    const resolved = resolveSqliteTranscriptScope(scope);
    const options = toDatabaseOptions(resolved);
    let events: Event[] = [];
    let leaf: string | null = null;
    let serial = 0;
    const trail: string[] = [];

    const messageEvent = (role: "user" | "assistant", parentId: string | null): Event => {
      const id = `${role}-${++serial}`;
      return {
        type: "message",
        id,
        parentId,
        timestamp,
        message:
          role === "user"
            ? { role, content: `Question ${serial}`, timestamp: serial }
            : {
                role,
                provider: "openai",
                model: "synthetic",
                stopReason: "stop",
                content: [{ type: "text", text: `Answer ${serial} `.repeat(1 + random.int(20)) }],
                timestamp: serial,
              },
      };
    };
    const seedEvents = () => {
      for (let turn = 0; turn < 20; turn++) {
        for (const role of ["user", "assistant"] as const) {
          const event = messageEvent(role, leaf);
          events.push(event);
          leaf = event.id;
        }
      }
    };
    seedEvents();
    await importSqliteSessionRowsBatch([
      {
        ...scope,
        entry: { sessionId: scope.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          append(header);
          events.forEach((event) => append(event));
        },
      },
      ...others.map((other) => ({
        ...other,
        entry: { sessionId: other.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append: (event: unknown) => void) {
          append({ ...header, id: other.sessionId });
          append({
            type: "message",
            id: "only",
            parentId: null,
            timestamp,
            message: { role: "user", content: "Background tick", timestamp: 1 },
          });
        },
      })),
    ]);

    const write = (run: (database: OpenClawAgentDatabase) => void, reconcile = true) =>
      runOpenClawAgentWriteTransaction((database) => {
        run(database);
        if (reconcile) {
          reconcileSessionTranscriptIndexInTransaction(database.db, scope.sessionId);
        }
      }, options);
    const append = (event: Event, visible = true) => {
      write(
        (database) => appendTranscriptEventInTransaction(database, resolved, event),
        random.chance(0.9),
      );
      events.push(event);
      if (visible) {
        leaf = event.id;
      }
    };
    const control = (type: string, fields: Record<string, unknown>): Event => ({
      type,
      id: `${type}-${++serial}`,
      parentId: leaf,
      timestamp,
      ...fields,
    });
    const steps: Record<Step, () => void> = {
      turn() {
        append(messageEvent("user", leaf));
        if (random.chance(0.5)) {
          append(control("thinking_level_change", { thinkingLevel: random.pick(["low", "high"]) }));
        }
        if (random.chance(0.3)) {
          append(control("custom", { customType: "note", data: { serial } }));
        }
        append(messageEvent("assistant", leaf));
      },
      // An in-memory rewind writes no control: the next row simply names an older parent.
      branch: () => append(messageEvent("user", random.pick(events.slice(-8)).id)),
      leaf() {
        const targetId = random.pick(events.slice(-8)).id;
        append(control("leaf", { targetId }), false);
        leaf = targetId;
      },
      side: () => append({ ...messageEvent("assistant", leaf), appendMode: "side" }, false),
      // Rows of a type this runtime does not know still take part in the ancestry.
      unknown() {
        const note = { ...control("plugin_note", {}), parentId: random.pick(events.slice(-4)).id };
        append(note, false);
        if (random.chance(0.5)) {
          steps.side();
        }
        if (random.chance(0.5)) {
          append(messageEvent("user", note.id));
        }
      },
      compaction() {
        append(
          control("compaction", {
            firstKeptEntryId: random.pick(events.slice(-10)).id,
            summary: `Summary ${serial}`,
            tokensBefore: 1000,
          }),
        );
      },
      reset: () => append(control("reset", { reason: "new", firstKeptEntryId: leaf })),
      truncate() {
        events = events.slice(0, -random.int(6) - 1);
        leaf = events.findLast(({ type }) => type !== "leaf" && type !== "plugin_note")!.id;
        write((database) =>
          replaceSqliteTranscriptEventsInTransaction(database, resolved, [header, ...events]),
        );
      },
      rewrite() {
        const index = random.int(events.length);
        const previous = events[index]!;
        if (previous.type !== "message") {
          return;
        }
        const event = {
          ...previous,
          message: {
            ...(previous.message as object),
            content: [{ type: "text", text: `Rewritten ${++serial}` }],
          },
        };
        write((database) =>
          rewriteSqliteTranscriptEventRowsInTransaction(database, resolved, [
            { seq: index + 1, event, expectedEventJson: JSON.stringify(previous) },
          ]),
        );
        events[index] = event;
      },
    };
    const mutate = () => {
      const step = random.pick<Step>([
        "turn",
        "turn",
        "turn",
        "turn",
        "branch",
        "leaf",
        "side",
        "compaction",
        "compaction",
        "reset",
        "truncate",
        "rewrite",
        "unknown",
      ]);
      trail.push(step);
      steps[step]();
      if (random.chance(0.4)) {
        trail.push("auth");
        runOpenClawAgentWriteTransaction(
          (database) =>
            writePersistedAuthProfileStateRaw(
              { usageStats: { "openai:default": { lastUsed: ++serial } } },
              undefined,
              database,
            ),
          options,
        );
      }
      if (random.chance(0.15)) {
        const result = { ...messageEvent("assistant", leaf) };
        result.message = {
          ...(result.message as object),
          provider: "openclaw",
          model: "automation-result",
          excludeFromContext: true,
          openclawModelPlacement: "pending",
        };
        trail.push("pending");
        append(result);
        if (random.chance(0.6)) {
          trail.push("placement");
          append(
            control("custom", {
              customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
              data: { afterEntryId: leaf, resultEntryIds: [result.id] },
            }),
          );
        }
      }
    };
    const nextRequest = (): Request => {
      const limits = {
        maxBytes: random.pick([1_000_000, 2_000]),
        maxEvents: random.pick([10_000, 10_000, 6]),
      };
      const bounded = { limits, compareRangeError: true };
      if (random.chance(0.15)) {
        trail.push("read other");
        return { scope: random.pick(others), ...bounded };
      }
      const users = events.flatMap((event, index) =>
        event.id.startsWith("user-") && index >= events.length - 12 ? [index + 1] : [],
      );
      if (users.length === 0 || random.chance(0.2)) {
        trail.push("read");
        return { scope, ...bounded };
      }
      const rawSeq = random.chance(0.7) ? users.at(-1)! : random.pick(users);
      trail.push(`read before ${rawSeq}`);
      return {
        scope,
        ...bounded,
        admission: {
          ...scope,
          entryId: events[rawSeq - 1]!.id,
          rawSeq,
          effectiveParentId: null,
          activeMessagePosition: 0,
          generation: "",
          role: "user",
          logicalTurnId: `turn-${rawSeq}`,
        },
      };
    };
    const read = (request: Request) => {
      try {
        return JSON.stringify(
          runWithSessionTranscriptReadFence(request.admission, () =>
            readSessionTranscriptModelContext(request.scope ?? scope, undefined, request.limits),
          ),
        );
      } catch (error) {
        // Both readers must refuse a history that cannot fit its limits.
        if (!(error instanceof RangeError)) {
          throw error;
        }
        return JSON.stringify({ error: String(error) });
      }
    };
    const readCold = (request: Request) => {
      // The main thread keeps no compacted shortcut; other sessions push out its warm pages.
      others.forEach((other) => read({ scope: other, limits: request.limits }));
      return read(request);
    };

    let request = nextRequest();
    let expected = readCold(request);
    await readModelContextInWorker({ scope, requests: [request] }, async (index, result) => {
      expect(result.json, `after ${trail.slice(-24).join(", ")}`).toBe(expected);
      if (index === 60) {
        return undefined;
      }
      for (let count = random.int(3); count > 0; count--) {
        mutate();
      }
      request = nextRequest();
      expected = readCold(request);
      return request;
    });
  }),
);
