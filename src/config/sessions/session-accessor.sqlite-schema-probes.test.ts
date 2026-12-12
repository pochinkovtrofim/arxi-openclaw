import assert from "node:assert/strict";
import path from "node:path";
import { constants } from "node:sqlite";
import { afterEach, expect, it, vi, describe } from "vitest";
import {
  observeHostDataSql,
  trackSqliteStatementExecutions,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { admitSqliteSchema } from "../../infra/sqlite-schema-facts.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { SqliteWorkerBroker } from "../../infra/sqlite-worker-broker.js";
import { createSqliteWorkerOperationAdmission } from "../../infra/sqlite-worker-operation-admission.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import {
  openOpenClawAgentDatabaseReadOnly,
  withOpenClawAgentDatabaseReadOnly,
} from "../../state/openclaw-agent-db-readonly.js";
import { withOpenClawAgentDatabaseWrite } from "../../state/openclaw-agent-db-write.js";
import {
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { resolveInternalSessionEffectsIdentity } from "./internal-session-key.js";
import { listSessionEntriesCore, listSessionEntriesReadOnly } from "./session-accessor.js";
import {
  readPreparedSessionEntryChange,
  readPreparedSessionSharingChange,
} from "./session-accessor.sqlite-entry-cache-publication.js";
import * as entryCache from "./session-accessor.sqlite-entry-cache.js";
import { listSqliteSessionEntriesFromDatabase } from "./session-accessor.sqlite-entry-list.read.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { replaceSessionEntry } from "./session-accessor.sqlite-entry.js";
import type { SessionMaintenanceMetadataResult } from "./session-accessor.sqlite-lifecycle-types.js";
import { recordSessionParticipant } from "./session-accessor.sqlite-participants.native.js";
import { resolveSqliteScope } from "./session-accessor.sqlite-read-scope.js";
import { runSessionEntryWorkerMutation } from "./session-accessor.sqlite-replacement-worker.js";
import {
  measureSessionSchemaProbes,
  measureSqliteSchemaProbes,
  type SessionProbeOperations,
} from "./session-accessor.sqlite-schema-probes.test-support.js";
import type { SessionEntryListScope } from "./session-accessor.types.js";
import {
  markCanonicalSessionValidationPending,
  readCanonicalSessionMainKey,
  setCanonicalSqliteSessionMainKey,
} from "./session-canonical-key.js";
import { readExpiredCronRunEntriesInWorker } from "./session-entry-read-maintenance.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  await closeStateDatabaseForTest();
});

it("refreshes admitted session readers after worker commits without schema or freshness probes", async () => {
  const options = {
    agentId: "main",
    env: { ...process.env, OPENCLAW_STATE_DIR: tempDirs.make("session-schema-probes-") },
  };
  const writer = openOpenClawAgentDatabase(options);
  const reader = openOpenClawAgentDatabaseReadOnly(options);
  assert(reader.found, "Session probe reader is missing");
  const broker = new SqliteWorkerBroker();
  try {
    const worker = await broker.open<SessionProbeOperations>({
      moduleUrl: new URL(
        "./session-accessor.sqlite-schema-probes.test-support.ts",
        import.meta.url,
      ),
      databasePath: writer.path,
      input: undefined,
    });
    assert(worker, "Session probe worker is unavailable");
    const lookupDatabase = openOpenClawAgentDatabase({
      ...options,
      path: path.join(path.dirname(writer.path), "lookup-traffic.sqlite"),
    });
    expect(readCanonicalSessionMainKey(lookupDatabase)).toBe("main");
    expect(
      await worker.execute({ type: "mainKeyLookupTraffic", input: { path: lookupDatabase.path } }),
    ).toEqual({
      mainKeys: ["main", "main", "main"],
      lookupMessages: 0,
      workerPublishRefused: true,
    });
    const raced = await broker.runOperation(
      worker,
      (scope) => scope.execute({ type: "mainKey", input: { yieldAfterRead: true } }),
      undefined,
      undefined,
      () => ({
        nativeLocations: [writer.path],
        admission: createSqliteWorkerOperationAdmission((_request, grant) => {
          setCanonicalSqliteSessionMainKey(writer, "configured-during-read");
          writer.db.exec("CREATE TABLE main_key_race_unrelated (value TEXT)");
          admitSqliteSchema(requireNativeSqliteDatabase(writer.db));
          grant();
        }),
      }),
    );
    const afterRace = await worker.execute({ type: "mainKey", input: undefined });
    expect({ raced, afterRace }).toEqual({
      raced: { mainKey: "configured-during-read", statements: 1 },
      afterRace: { mainKey: "configured-during-read", statements: 0 },
    });
    setCanonicalSqliteSessionMainKey(writer, "main");
    writeSessionEntry(writer, "agent:main:probe", { sessionId: "probe", updatedAt: 1 });
    const borrowed = withOpenClawAgentDatabaseReadOnly(measureSessionSchemaProbes, options);
    assert(borrowed.found, "Session probe borrowed reader is missing");
    const results = {
      writer: measureSessionSchemaProbes(writer),
      readOnly: measureSessionSchemaProbes(reader.database),
      snapshot: runSqliteReadSnapshotSync(reader.database.db, () =>
        measureSessionSchemaProbes(reader.database),
      ),
      borrowed: borrowed.value,
      worker: await worker.execute({ type: "read", input: undefined }),
    };
    console.log(JSON.stringify(results));
    for (const result of Object.values(results).flatMap(Object.values)) {
      expect(result.admitted).toBe(true);
      expect(result.schemaVersion).toBe(0);
      expect(result.userVersion).toBe(0);
      expect(result.dataVersion).toBe(0);
    }
    const writes = observeHostDataSql();
    try {
      await replaceSessionEntry(
        { ...options, storePath: writer.path, sessionKey: "agent:main:probe" },
        { sessionId: "probe", updatedAt: 1, label: "worker-committed" },
      );
      expect(
        writes.queries.filter((sql) => /^(?:INSERT|UPDATE|DELETE)\b/iu.test(sql.trim())),
      ).toEqual([]);
    } finally {
      writes.restore();
    }
    const refreshed = [
      measureSessionSchemaProbes(writer, "worker-committed"),
      measureSessionSchemaProbes(reader.database, "worker-committed"),
      await worker.execute({ type: "read", input: { label: "worker-committed" } }),
    ];
    for (const result of refreshed.flatMap(Object.values)) {
      expect(result).toMatchObject({
        admitted: true,
        schemaVersion: 0,
        userVersion: 0,
        dataVersion: 0,
      });
    }
    expect(readCanonicalSessionMainKey(writer)).toBe("main");
    expect(await worker.execute({ type: "mainKey", input: undefined })).toEqual({
      mainKey: "main",
      statements: 0,
    });
    let fixtureWriteStarted = false;
    let configured: Promise<void> | undefined;
    await runSessionEntryWorkerMutation<SessionMaintenanceMetadataResult>(
      { ...options, path: writer.path },
      undefined,
      () => {},
      (maintenance) =>
        maintenance.execute({
          type: "session.maintenance.metadata",
          input: { kind: "maintenance-statistics" },
        }),
      {
        identityAgentId: options.agentId,
        beforeCommit() {
          // The real maintenance connection holds SQLite until this grant returns.
          configured = withOpenClawAgentDatabaseWrite(
            options,
            () => {
              fixtureWriteStarted = true;
              runOpenClawAgentWriteTransaction((database) => {
                setCanonicalSqliteSessionMainKey(database, "intermediate");
                setCanonicalSqliteSessionMainKey(database, "configured");
                expect(readCanonicalSessionMainKey(database)).toBe("configured");
                expect(readCanonicalSessionMainKey(reader.database)).toBe("main");
              }, options);
            },
            requireNativeSqliteDatabase(writer.db),
          );
          expect(fixtureWriteStarted).toBe(false);
        },
      },
    );
    await configured;
    expect(fixtureWriteStarted).toBe(true);
    expect(readCanonicalSessionMainKey(reader.database)).toBe("configured");
    expect(await worker.execute({ type: "mainKey", input: undefined })).toEqual({
      mainKey: "configured",
      statements: 0,
    });
    await withOpenClawAgentDatabaseWrite(
      options,
      () => {
        expect(() =>
          runOpenClawAgentWriteTransaction((database) => {
            setCanonicalSqliteSessionMainKey(database, "abandoned");
            expect(readCanonicalSessionMainKey(database)).toBe("abandoned");
            throw new Error("rollback main key");
          }, options),
        ).toThrow("rollback main key");
      },
      requireNativeSqliteDatabase(writer.db),
    );
    expect((await worker.execute({ type: "mainKey", input: undefined })).mainKey).toBe(
      "configured",
    );
    expect(await worker.execute({ type: "mainKey", input: undefined })).toEqual({
      mainKey: "configured",
      statements: 0,
    });
    const nativeWriter = requireNativeSqliteDatabase(writer.db);
    // Exercise both native execution paths with statements retained before observation.
    const probeGroups = [
      ["schema_version", "user_version", "data_version"].map((name) =>
        nativeWriter.prepare(`PRAGMA ${name}`),
      ),
      [
        nativeWriter.prepare(`SELECT schema_version, user_version, data_version
          FROM main.pragma_schema_version(), main.pragma_user_version(), main.pragma_data_version()`),
      ],
    ];
    for (const statements of probeGroups) {
      for (const method of ["get", "all", "iterate"] as const) {
        const probes = measureSqliteSchemaProbes(nativeWriter, () => {
          for (const statement of statements) {
            if (method === "iterate") {
              Array.from(statement.iterate());
            } else {
              statement[method]();
            }
          }
          return true;
        });
        expect(probes).toMatchObject({ schemaVersion: 100, userVersion: 100, dataVersion: 100 });
      }
    }
    if (typeof nativeWriter.setAuthorizer === "function") {
      let allowed = true;
      nativeWriter.setAuthorizer(() => (allowed ? constants.SQLITE_OK : constants.SQLITE_DENY));
      const read = () =>
        entryCache.readSessionEntryCache(writer, { cache: true }).entries.get("agent:main:probe");
      const publications: Array<{
        prepared: ReturnType<typeof readPreparedSessionEntryChange>;
        sharing: ReturnType<typeof readPreparedSessionSharingChange>;
      }> = [];
      const stop = sessionChanges.subscribeFacts((change) => {
        if ("sessionKey" in change && change.sessionKey === "agent:main:probe") {
          publications.push({
            prepared: readPreparedSessionEntryChange(change, change.sessionKey),
            sharing: readPreparedSessionSharingChange(change),
          });
        }
      });
      try {
        expect(read()?.sessionId).toBe("probe");
        await withOpenClawAgentDatabaseWrite(
          options,
          (database) =>
            writeSessionEntry(database, "agent:main:probe", {
              sessionId: "probe",
              updatedAt: 1,
              label: "current",
            }),
          requireNativeSqliteDatabase(writer.db),
        );
        expect(publications).toEqual([
          {
            prepared: expect.objectContaining({
              entry: expect.objectContaining({ sessionId: "probe", label: "current" }),
              source: expect.objectContaining({ filename: writer.path }),
            }),
            sharing: "unchanged",
          },
        ]);
        expect(read()?.label).toBe("current");
        allowed = false;
        expect(read).toThrow(/not authorized/i);
      } finally {
        stop();
        nativeWriter.setAuthorizer(null);
      }
      expect(read()?.label).toBe("current");
    }
  } finally {
    await broker.close();
    reader.database.close();
  }
});

it.each<{
  scope: SessionEntryListScope;
  fullKeys: string[];
}>(
  (
    [
      { cronRetention: { limit: 32 } },
      { cronRetention: { limit: 1, afterSessionKey: "agent:main:cron:job:run:old" } },
      { expiredCronRuns: { agentId: "main", updatedBefore: 2 } },
      { expiredCronRuns: { agentId: "main", updatedBefore: 0 } },
    ] satisfies SessionEntryListScope[]
  ).map((scope) => ({
    scope,
    fullKeys:
      scope.cronRetention?.limit === 1
        ? ["agent:main:cron:job:run:recent"]
        : scope.cronRetention
          ? [
              "agent:main:cron:job:run:old",
              "agent:main:cron:job:run:recent",
              "agent:other:cron:job:run:old",
            ]
          : scope.expiredCronRuns?.updatedBefore === 2
            ? ["agent:main:cron:job:run:old"]
            : [],
  })),
)(
  "loads only selected cold snapshots outside the retention transaction: $scope",
  ({ scope, fullKeys }) => {
    const { database, options, read } = fixture(listSessionEntriesReadOnly);
    const saved = { prompt: "cron saved snapshot", skills: [] };
    const usageFamilySessionIds = Array.from({ length: 1024 }, (_, i) => `previous-run-${i}`);
    runOpenClawAgentWriteTransaction((db) => {
      for (const [sessionKey, updatedAt] of [
        ["agent:main:cron:job:run:old", 1],
        ["agent:main:cron:job:run:recent", 2],
        ["agent:other:cron:job:run:old", 1],
      ] as const) {
        writeSessionEntry(db, sessionKey, {
          sessionId: sessionKey,
          updatedAt,
          skillsSnapshot: saved,
          usageFamilySessionIds,
        });
      }
    }, options);
    read();
    const materialized: string[] = [];
    let hotPayloadBytes = 0;
    let hotPayloadRows = 0;
    const nativeDb = requireNativeSqliteDatabase(database.db);
    const prepare = nativeDb.prepare.bind(nativeDb);
    vi.spyOn(nativeDb, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      const observe = (row: Record<string, unknown>) => {
        if (typeof row.entry_json === "string") {
          hotPayloadBytes += Buffer.byteLength(row.entry_json);
          hotPayloadRows++;
        }
        if (typeof row.skills_snapshot_json === "string") {
          materialized.push(String(row.session_key));
        }
      };
      const all = statement.all.bind(statement);
      const iterate = statement.iterate.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...args) => {
        const rows = all(...args);
        rows.forEach(observe);
        return rows;
      });
      vi.spyOn(statement, "iterate").mockImplementation(function* (...args) {
        for (const row of iterate(...args)) {
          observe(row);
          yield row;
        }
        return undefined;
      });
      return statement;
    });
    const parse = JSON.parse;
    const decodedInTransaction: boolean[] = [];
    const savedJson = JSON.stringify(saved);
    vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
      if (text === savedJson) {
        decodedInTransaction.push(database.db.isTransaction);
      }
      return parse(text, reviver);
    });
    const entries = listSessionEntriesReadOnly({
      agentId: "main",
      storePath: options.path,
      env: options.env,
      ...scope,
    });
    expect(materialized.toSorted()).toEqual(fullKeys);
    expect(decodedInTransaction).toEqual(fullKeys.map(() => false));
    expect(
      entries.filter(({ entry }) => entry.skillsSnapshot).map(({ sessionKey }) => sessionKey),
    ).toEqual(fullKeys);
    for (const { entry } of entries.filter(({ entry: candidate }) => candidate.skillsSnapshot)) {
      expect(entry.skillsSnapshot).toEqual(saved);
    }
    expect(entries.map(({ sessionKey }) => sessionKey)).toEqual(fullKeys);
    if (scope.cronRetention?.limit === 1 || scope.expiredCronRuns) {
      // Expiry validates both own cron identities, then captures only selected full snapshots.
      const hotRowBudget = (scope.expiredCronRuns ? 2 : fullKeys.length) + fullKeys.length;
      expect(hotPayloadRows).toBeLessThanOrEqual(hotRowBudget);
      expect(hotPayloadBytes).toBeLessThan(
        (hotRowBudget + 1) * Buffer.byteLength(JSON.stringify(usageFamilySessionIds)) + 1,
      );
    }
  },
);

function fixture(list: typeof listSessionEntriesReadOnly) {
  const stateDir = tempDirs.make("selected-session-list-");
  const options = {
    agentId: "main",
    path: path.join(stateDir, "sessions.sqlite"),
    env: { OPENCLAW_STATE_DIR: stateDir },
  };
  const database = openOpenClawAgentDatabase(options);
  const hidden = resolveInternalSessionEffectsIdentity({ agentId: "main", runId: "hidden" });
  runOpenClawAgentWriteTransaction((db) => {
    for (const name of ["c", "a", "b"]) {
      writeSessionEntry(db, `agent:main:${name}`, {
        sessionId: `session-${name}`,
        updatedAt: 1,
        skillsSnapshot: { prompt: "saved prompt", skills: [] },
      });
    }
    writeSessionEntry(db, hidden.sessionKey, { sessionId: hidden.sessionId, updatedAt: 1 });
  }, options);
  const read = (sessionKeys?: readonly string[]) =>
    list({
      agentId: options.agentId,
      env: options.env,
      storePath: options.path,
      projection: "list",
      sessionKeys,
    });
  return { database, hidden, options, read };
}

it("reads cron participants only after expiry selection and includes committed changes", () => {
  const { database, options } = fixture(listSessionEntriesReadOnly);
  const sessionKey = "agent:main:cron:job:run:selected";
  const scope = {
    agentId: options.agentId,
    storePath: options.path,
    env: options.env,
    sessionKey,
  };
  const entry = {
    sessionId: "selected",
    updatedAt: 2,
    skillsSnapshot: { prompt: "retained deletion candidate", skills: [] },
  };
  runOpenClawAgentWriteTransaction((db) => writeSessionEntry(db, sessionKey, entry), options);
  recordSessionParticipant(scope, { identity: { type: "agent", id: "before" }, promptedAt: 1 });
  const readExpired = () =>
    listSessionEntriesReadOnly({
      ...scope,
      expiredCronRuns: { agentId: "main", updatedBefore: 2 },
    });
  const statements = trackSqliteStatementExecutions(
    requireNativeSqliteDatabase(database.db),
    ["participants"],
    (sql) => (/^select\b.*\bfrom "session_participants"/isu.test(sql) ? "participants" : null),
  );
  try {
    expect(readExpired()).toEqual([]);
    expect(statements.counts.participants).toBe(0);
  } finally {
    statements.restore();
  }
  runOpenClawAgentWriteTransaction(
    (db) => writeSessionEntry(db, sessionKey, { ...entry, updatedAt: 1 }),
    options,
  );
  recordSessionParticipant(scope, { identity: { type: "agent", id: "after" }, promptedAt: 2 });
  expect(readExpired()).toEqual([
    {
      sessionKey,
      entry: {
        ...entry,
        updatedAt: 1,
        delivery: { kind: "none" },
        participants: [
          { identity: { type: "agent", id: "before" } },
          { identity: { type: "agent", id: "after" } },
        ],
        participantCount: 2,
      },
    },
  ]);
});

it.each([
  { identity: "valid", changes: {}, nextCronRunUpdatedAt: 1 },
  { identity: "session mismatch", changes: { sessionId: "other" }, nextCronRunUpdatedAt: null },
  { identity: "timestamp mismatch", changes: { updatedAt: 0 }, nextCronRunUpdatedAt: null },
])(
  "retains unsplit snapshots only for valid cron identities: $identity",
  async ({ changes, nextCronRunUpdatedAt }) => {
    const { database, options, read } = fixture(listSessionEntriesReadOnly);
    const sessionKey = "agent:main:cron:job:run:legacy";
    const entry = { sessionId: "legacy", updatedAt: 1 };
    runOpenClawAgentWriteTransaction((db) => writeSessionEntry(db, sessionKey, entry), options);
    read();
    const retained = {
      ...entry,
      ...changes,
      skillsSnapshot: { prompt: "retained raw prompt", skills: [] },
    };
    database.db
      .prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?")
      .run(JSON.stringify(retained), sessionKey);
    expect(
      await readExpiredCronRunEntriesInWorker({
        agentId: "main",
        storePath: options.path,
        env: options.env,
        updatedBefore: 2,
      }),
    ).toEqual({
      entries: nextCronRunUpdatedAt === null ? [] : [{ sessionKey, entry: retained }],
      nextCronRunUpdatedAt,
    });
  },
);

describe.each([
  { mode: "readonly", list: listSessionEntriesReadOnly },
  { mode: "core", list: listSessionEntriesCore },
])("selected $mode listing", ({ list }) => {
  it.each([
    { selection: undefined, expected: ["a", "b", "c"] },
    { selection: ["c", "missing", "a", "c", "hidden", "malformed"], expected: ["a", "c"] },
    { selection: [], expected: [] },
  ])("returns the ordered selected metadata for $selection", ({ selection, expected }) => {
    const { database, hidden, options, read } = fixture(list);
    runOpenClawAgentWriteTransaction((db) => {
      writeSessionEntry(db, "agent:main:malformed", { sessionId: "malformed", updatedAt: 1 });
    }, options);
    read();
    database.db
      .prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?")
      .run("{", "agent:main:malformed");
    const rows = read(
      selection?.map((name) => (name === "hidden" ? hidden.sessionKey : `agent:main:${name}`)),
    );
    expect(rows.map(({ sessionKey }) => sessionKey)).toEqual(
      expected.map((name) => `agent:main:${name}`),
    );
    expect(rows.every(({ entry }) => entry.skillsSnapshot === undefined)).toBe(true);
  });
});

it("retains unrelated canonical-key errors for an empty selection", () => {
  const { database, read } = fixture(listSessionEntriesReadOnly);
  read();
  // Explicitly pending repair rows must not disappear behind an unrelated selection.
  database.db
    .prepare(
      "INSERT INTO session_nodes(session_key, current_session_id, entry_json, updated_at, entry_valid) VALUES(?, ?, ?, ?, 1)",
    )
    .run(
      "AGENT:MAIN:UNRELATED",
      "unrelated",
      JSON.stringify({ sessionId: "unrelated", updatedAt: 1 }),
      1,
    );
  markCanonicalSessionValidationPending(database, ["AGENT:MAIN:UNRELATED"]);
  expect(() => read([])).toThrow("non-canonical persisted row");
});

it.each(["selected", "expired"] as const)(
  "validates unrelated warm delivery aliases before %s listing",
  (selection) => {
    const { database, options, read } = fixture(listSessionEntriesReadOnly);
    const canonicalKey = "agent:main:matrix:channel:!MixedCase:example.org";
    const legacyKey = canonicalKey.toLowerCase();
    runOpenClawAgentWriteTransaction((db) => {
      writeSessionEntry(db, legacyKey, { sessionId: legacyKey, updatedAt: 1 });
    }, options);
    read();
    const entry = {
      sessionId: legacyKey,
      updatedAt: 1,
      delivery: normalizeSessionDeliveryState({
        context: { channel: "matrix", to: "!MixedCase:example.org" },
      }),
    };
    database.db
      .prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?")
      .run(JSON.stringify(entry), legacyKey);
    markCanonicalSessionValidationPending(database, [legacyKey]);
    expect(() =>
      selection === "selected"
        ? read(["agent:main:a"])
        : listSessionEntriesReadOnly({
            agentId: "main",
            storePath: options.path,
            env: options.env,
            expiredCronRuns: { agentId: "main", updatedBefore: 0 },
          }),
    ).toThrow(`non-canonical persisted row resolves to session key ${canonicalKey}`);
  },
);

it("bounds cron SQL scans and eliminates double entry_json hydration", async () => {
  const { database, options, read } = fixture(listSessionEntriesReadOnly);
  const saved = { prompt: "cron cold snapshot", skills: [] };
  const nonCronCount = 200;
  const otherAgentCronCount = 40;
  const unexpiredCronCount = 80;
  const expiredCronCount = 3;

  runOpenClawAgentWriteTransaction((db) => {
    for (let i = 0; i < nonCronCount; i++) {
      writeSessionEntry(db, `agent:main:chat:direct:user-${String(i).padStart(4, "0")}`, {
        sessionId: `non-cron-${i}`,
        updatedAt: 500 + i,
      });
    }
    for (let i = 0; i < otherAgentCronCount; i++) {
      writeSessionEntry(db, `agent:other:cron:job:run:${String(i).padStart(4, "0")}`, {
        sessionId: `other-cron-${i}`,
        updatedAt: 100 + i,
      });
    }
    // Base cron key (not a cron run) must be filtered out in JS without hydrating entry_json.
    writeSessionEntry(db, "agent:main:cron:job", {
      sessionId: "cron-base",
      updatedAt: 50,
    });
    for (let i = 0; i < unexpiredCronCount; i++) {
      writeSessionEntry(db, `agent:main:cron:job:run:unexpired-${String(i).padStart(4, "0")}`, {
        sessionId: `unexpired-${i}`,
        updatedAt: 2000 + i,
        skillsSnapshot: saved,
      });
    }
    for (let i = 0; i < expiredCronCount; i++) {
      writeSessionEntry(db, `agent:main:cron:job:run:expired-${String(i).padStart(4, "0")}`, {
        sessionId: `expired-${i}`,
        updatedAt: 100 + i,
        skillsSnapshot: saved,
      });
    }
  }, options);
  read();

  const resolved = resolveSqliteScope({
    agentId: "main",
    storePath: options.path,
    env: options.env,
    sessionKey: "",
  });
  const nativeDb = requireNativeSqliteDatabase(database.db);
  const prepare = nativeDb.prepare.bind(nativeDb);
  const origParse = JSON.parse;

  const observeRun = <T>(fn: () => T) => {
    let scannedKeyRows = 0;
    let hotPayloadRows = 0;
    let entryJsonParseCalls = 0;
    const hydratedKeys: string[] = [];
    const prepareSpy = vi.spyOn(nativeDb, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      const isKeyScan =
        /from "session_nodes"/i.test(sql) &&
        !/entry_json/i.test(sql) &&
        !/skills_snapshot_json/i.test(sql);
      const observe = (row: Record<string, unknown>) => {
        if (typeof row.entry_json === "string") {
          hotPayloadRows++;
          hydratedKeys.push(String(row.session_key));
        }
        if (isKeyScan) {
          scannedKeyRows++;
        }
      };
      const all = statement.all.bind(statement);
      const iterate = statement.iterate.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...args) => {
        const rows = all(...args);
        rows.forEach(observe);
        return rows;
      });
      vi.spyOn(statement, "iterate").mockImplementation(function* (...args) {
        for (const row of iterate(...args)) {
          observe(row);
          yield row;
        }
        return undefined;
      });
      return statement;
    });
    const savedJson = JSON.stringify(saved);
    const parseSpy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
      if (text !== savedJson) {
        entryJsonParseCalls++;
      }
      return origParse(text, reviver);
    });
    try {
      const value = fn();
      return { value, scannedKeyRows, hotPayloadRows, entryJsonParseCalls, hydratedKeys };
    } finally {
      prepareSpy.mockRestore();
      parseSpy.mockRestore();
    }
  };

  // 1. expiredCronRuns with expired rows: only owner's cron keys scanned, only expired rows hydrated once.
  let capturedUpdatedAt: number | null | undefined;
  const expiredRun = observeRun(() =>
    listSqliteSessionEntriesFromDatabase(
      database,
      resolved,
      {
        agentId: "main",
        storePath: options.path,
        env: options.env,
        expiredCronRuns: { agentId: "main", updatedBefore: 1000 },
      },
      { captureCronRunUpdatedAt: (value) => (capturedUpdatedAt = value) },
    ),
  );
  expect(expiredRun.value.map(({ sessionKey }) => sessionKey)).toEqual([
    "agent:main:cron:job:run:expired-0000",
    "agent:main:cron:job:run:expired-0001",
    "agent:main:cron:job:run:expired-0002",
  ]);
  expect(expiredRun.value.every(({ entry }) => entry.skillsSnapshot?.prompt === saved.prompt)).toBe(
    true,
  );
  expect(capturedUpdatedAt).toBe(100);
  // Only main's cron prefix keys (1 base + 80 unexpired + 3 expired = 84), never the 200 non-cron or 40 other-agent rows.
  expect(expiredRun.scannedKeyRows).toBe(1 + unexpiredCronCount + expiredCronCount);
  // Single entry_json fetch & parse per expired row; zero for unexpired rows.
  expect(expiredRun.hotPayloadRows).toBe(expiredCronCount);
  expect(expiredRun.entryJsonParseCalls).toBe(expiredCronCount);
  expect(expiredRun.hydratedKeys).toEqual([
    "agent:main:cron:job:run:expired-0000",
    "agent:main:cron:job:run:expired-0001",
    "agent:main:cron:job:run:expired-0002",
  ]);

  // 2. expiredCronRuns with no expired rows and a tampered oldest unexpired row:
  // fallback validates in ascending updated_at order and skips the tampered row.
  database.db
    .prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?")
    .run(
      JSON.stringify({ sessionId: "unexpired-0", updatedAt: 999999 }),
      "agent:main:cron:job:run:unexpired-0000",
    );
  capturedUpdatedAt = undefined;
  const unexpiredFallbackRun = observeRun(() =>
    listSqliteSessionEntriesFromDatabase(
      database,
      resolved,
      {
        agentId: "main",
        storePath: options.path,
        env: options.env,
        expiredCronRuns: { agentId: "main", updatedBefore: 50 },
      },
      { captureCronRunUpdatedAt: (value) => (capturedUpdatedAt = value) },
    ),
  );
  expect(unexpiredFallbackRun.value).toEqual([]);
  // Expired rows (100..102) are all >= 50 here, so oldest valid unexpired row is expired-0000 (updatedAt=100).
  expect(capturedUpdatedAt).toBe(100);
  expect(unexpiredFallbackRun.hotPayloadRows).toBe(1);
  expect(unexpiredFallbackRun.entryJsonParseCalls).toBe(1);

  // Now check when only the 2000+ unexpired rows remain >= updatedBefore (tampered 2000 skipped -> 2001).
  database.db
    .prepare("DELETE FROM session_nodes WHERE session_key LIKE 'agent:main:cron:job:run:expired-%'")
    .run();
  capturedUpdatedAt = undefined;
  const tamperedFallbackRun = observeRun(() =>
    listSqliteSessionEntriesFromDatabase(
      database,
      resolved,
      {
        agentId: "main",
        storePath: options.path,
        env: options.env,
        expiredCronRuns: { agentId: "main", updatedBefore: 1000 },
      },
      { captureCronRunUpdatedAt: (value) => (capturedUpdatedAt = value) },
    ),
  );
  expect(tamperedFallbackRun.value).toEqual([]);
  expect(capturedUpdatedAt).toBe(2001);
  // Validates tampered unexpired-0000 (rejected) then valid unexpired-0001 (accepted): 2 rows total, not 80.
  expect(tamperedFallbackRun.hotPayloadRows).toBe(2);
  expect(tamperedFallbackRun.entryJsonParseCalls).toBe(2);

  // Verify worker path returns exact nextCronRunUpdatedAt as well.
  const workerResult = await readExpiredCronRunEntriesInWorker({
    agentId: "main",
    storePath: options.path,
    env: options.env,
    updatedBefore: 1000,
  });
  expect(workerResult).toEqual({ entries: [], nextCronRunUpdatedAt: 2001 });

  // 3. cronRetention pagination: skips all 200 non-cron rows, hydrates each selected row once, and advances cursor cleanly.
  database.db
    .prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?")
    .run(
      JSON.stringify({ sessionId: "unexpired-0", updatedAt: 2000 }),
      "agent:main:cron:job:run:unexpired-0000",
    );
  let nextCursor: string | null | undefined;
  const page1 = observeRun(() =>
    listSqliteSessionEntriesFromDatabase(
      database,
      resolved,
      {
        agentId: "main",
        storePath: options.path,
        env: options.env,
        cronRetention: { limit: 5 },
      },
      { captureCronRunSessionKey: (value) => (nextCursor = value) },
    ),
  );
  expect(page1.value).toHaveLength(5);
  expect(page1.scannedKeyRows).toBe(5);
  expect(page1.hotPayloadRows).toBe(5);
  expect(page1.entryJsonParseCalls).toBe(5);
  expect(nextCursor).toBe("agent:main:cron:job:run:unexpired-0004");

  let nextCursor2: string | null | undefined;
  const page2 = observeRun(() =>
    listSqliteSessionEntriesFromDatabase(
      database,
      resolved,
      {
        agentId: "main",
        storePath: options.path,
        env: options.env,
        cronRetention: { limit: 5, afterSessionKey: nextCursor ?? undefined },
      },
      { captureCronRunSessionKey: (value) => (nextCursor2 = value) },
    ),
  );
  expect(page2.value.map(({ sessionKey }) => sessionKey)).toEqual([
    "agent:main:cron:job:run:unexpired-0005",
    "agent:main:cron:job:run:unexpired-0006",
    "agent:main:cron:job:run:unexpired-0007",
    "agent:main:cron:job:run:unexpired-0008",
    "agent:main:cron:job:run:unexpired-0009",
  ]);
  expect(page2.scannedKeyRows).toBe(5);
  expect(page2.hotPayloadRows).toBe(5);
  expect(page2.entryJsonParseCalls).toBe(5);
  expect(nextCursor2).toBe("agent:main:cron:job:run:unexpired-0009");
});
