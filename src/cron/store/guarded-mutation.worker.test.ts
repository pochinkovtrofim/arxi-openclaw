import { expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { runWithSqliteWorkerStateContext } from "../../infra/sqlite-worker-state-context.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { CronStoredJob } from "../types.js";
import { mutateCronJobsInWorker } from "./guarded-mutation.worker.js";
import type { CronJobMutation } from "./job-mutations.types.js";
import * as rowCodec from "./row-codec.js";
import { saveCronStoreInDatabase } from "./save.kernel.js";
import { removeCronSchedulerSnapshot } from "./scheduler-config.worker.js";

it("reuses one targeted inventory per mutation while publishing name deltas and preserving definition generations", async () => {
  await withOpenClawTestState(
    { layout: "state-only", prefix: "cron-mutation-inventory-" },
    async (state) => {
      const database = openOpenClawStateDatabase();
      const storeKey = state.statePath("cron", "jobs.json");
      let nowMs = 1_000;
      const reads = trackSqliteStatementExecutions(
        requireNativeSqliteDatabase(database.db),
        ["jobs", "sortOrder"],
        (sql) => {
          if (!/^select\b/i.test(sql) || !sql.includes('"cron_jobs"')) {
            return null;
          }
          return sql.includes('max("sort_order")') ? "sortOrder" : "jobs";
        },
      );
      const mutate = (jobMutation: CronJobMutation) => {
        const beforeJobs = reads.counts.jobs;
        const beforeSortOrder = reads.counts.sortOrder;
        const result = runWithSqliteWorkerStateContext(
          { environment: { OPENCLAW_STATE_DIR: state.stateDir } },
          () =>
            mutateCronJobsInWorker(database, {
              storeKey,
              jobMutation,
              snapshot: {
                nowMs: nowMs++,
                scheduler: { config: { cronEnabled: false, defaultAgentId: "main" } },
              },
            }),
        );
        expect(reads.counts.jobs - beforeJobs, jobMutation.kind).toBe(1);
        expect(reads.counts.sortOrder - beforeSortOrder, jobMutation.kind).toBe(
          jobMutation.kind === "add" ? 1 : 0,
        );
        if (!("outcome" in result)) {
          throw new Error(`Unexpected ${jobMutation.kind} refusal`);
        }
        expect(result.outcome.changed).toBe(true);
        return result.outcome;
      };
      const readRow = () =>
        database.db
          .prepare(
            "SELECT name, enabled, grant_definition_generation FROM cron_jobs WHERE store_key = ? AND job_id = ?",
          )
          .get(storeKey, "job");
      try {
        const added = mutate({
          kind: "add",
          input: {
            id: "job",
            name: "Original",
            enabled: true,
            schedule: { kind: "every", everyMs: 60_000 },
            sessionTarget: "main",
            wakeMode: "next-heartbeat",
            payload: { kind: "systemEvent", text: "Synthetic event" },
          },
          options: { captured: false },
        });
        expect(added.nameDeltas).toEqual(new Map([["job", "Original"]]));
        expect(added.upsertedJobs.map((job) => job.id)).toEqual(["job"]);
        expect(added.removedJobIds).toEqual([]);
        expect(readRow()).toEqual({ name: "Original", enabled: 1, grant_definition_generation: 1 });

        const disabled = mutate({
          kind: "update",
          id: "job",
          patch: { enabled: false },
          options: { captured: false },
        });
        expect(disabled.nameDeltas).toEqual(added.nameDeltas);
        expect(disabled.upsertedJobs.map((job) => job.id)).toEqual(["job"]);
        expect(disabled.removedJobIds).toEqual([]);
        expect(readRow()).toEqual({ name: "Original", enabled: 0, grant_definition_generation: 1 });

        const renamed = mutate({
          kind: "update",
          id: "job",
          patch: { name: "Renamed" },
          options: { captured: false },
        });
        expect(renamed.nameDeltas).toEqual(new Map([["job", "Renamed"]]));
        expect(readRow()).toEqual({ name: "Renamed", enabled: 0, grant_definition_generation: 2 });

        const removed = mutate({ kind: "remove", ids: ["job"] });
        expect(removed.nameDeltas).toEqual(new Map([["job", undefined]]));
        expect(removed.upsertedJobs).toEqual([]);
        expect(removed.removedJobIds).toEqual(["job"]);
        expect(readRow()).toBeUndefined();
      } finally {
        reads.restore();
        removeCronSchedulerSnapshot(storeKey, database.path);
      }
    },
  );
});

it("scopes loadCronRows to bounded target jobIds for add, update, and remove in a multi-job store", async () => {
  await withOpenClawTestState(
    { layout: "state-only", prefix: "cron-mutation-row-scoped-" },
    async (state) => {
      const database = openOpenClawStateDatabase();
      const storeKey = state.statePath("cron", "jobs.json");
      const baseNow = 10_000;
      const seedJobs: CronStoredJob[] = Array.from({ length: 25 }, (_, index) => ({
        id: `seed-${index}`,
        name: `Seed ${index}`,
        enabled: true,
        createdAtMs: baseNow,
        updatedAtMs: baseNow,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "main",
        wakeMode: "next-heartbeat",
        payload: { kind: "systemEvent", text: `Seed event ${index}` },
        delivery: { mode: "none" },
        state: { nextRunAtMs: baseNow + 60_000 },
      }));
      database.db.exec("BEGIN IMMEDIATE");
      saveCronStoreInDatabase(database, storeKey, { version: 1, jobs: seedJobs });
      database.db.exec("COMMIT");

      const loadSpy = vi.spyOn(rowCodec, "loadCronRows");
      const unfilteredSelects: string[] = [];
      const tracker = trackSqliteStatementExecutions(
        requireNativeSqliteDatabase(database.db),
        ["select"],
        (sql) => {
          if (
            /^select\b/i.test(sql) &&
            sql.includes('"cron_jobs"') &&
            !sql.includes('"job_id"') &&
            !sql.includes('"declaration_key"') &&
            !sql.includes('max("sort_order")')
          ) {
            unfilteredSelects.push(sql);
          }
          return null;
        },
      );
      let nowMs = baseNow + 1_000;
      const mutate = (jobMutation: CronJobMutation) =>
        runWithSqliteWorkerStateContext(
          { environment: { OPENCLAW_STATE_DIR: state.stateDir } },
          () =>
            mutateCronJobsInWorker(database, {
              storeKey,
              includeConfigRevisions: true,
              jobMutation,
              snapshot: {
                nowMs: nowMs++,
                scheduler: { config: { cronEnabled: false, defaultAgentId: "main" } },
              },
            }),
        );

      try {
        // 1. Add a new job (non-plugin)
        const addResult = mutate({
          kind: "add",
          input: {
            id: "target-new",
            declarationKey: "decl:target",
            name: "Target New",
            enabled: true,
            schedule: { kind: "every", everyMs: 60_000 },
            sessionTarget: "main",
            wakeMode: "next-heartbeat",
            payload: { kind: "systemEvent", text: "New target" },
          },
          options: { captured: false },
        });
        expect("outcome" in addResult && addResult.outcome.upsertedJobs.map((j) => j.id)).toEqual([
          "target-new",
        ]);
        expect("outcome" in addResult && addResult.outcome.configRevisions.size).toBe(1);

        // Verify sort_order appended after all 25 seed jobs (0..24 -> 25)
        const addedRow = database.db
          .prepare("SELECT sort_order FROM cron_jobs WHERE store_key = ? AND job_id = ?")
          .get(storeKey, "target-new") as { sort_order: number } | undefined;
        expect(addedRow?.sort_order).toBe(25);

        // 2. Declarative re-registration matching declarationKey
        const declUpdate = mutate({
          kind: "add",
          input: {
            id: "ignored-id",
            declarationKey: "decl:target",
            name: "Target Declarative Updated",
            enabled: true,
            schedule: { kind: "every", everyMs: 120_000 },
            sessionTarget: "main",
            wakeMode: "next-heartbeat",
            payload: { kind: "systemEvent", text: "Updated target" },
          },
          options: { captured: false },
        });
        expect("outcome" in declUpdate && declUpdate.outcome.upsertedJobs.map((j) => j.id)).toEqual(
          ["target-new"],
        );

        // 3. Single-job update
        const updateResult = mutate({
          kind: "update",
          id: "seed-10",
          patch: { name: "Seed 10 Updated" },
          options: { captured: false },
        });
        expect(
          "outcome" in updateResult && updateResult.outcome.upsertedJobs.map((j) => j.id),
        ).toEqual(["seed-10"]);
        expect("outcome" in updateResult && updateResult.outcome.configRevisions.size).toBe(1);

        // 4. Single-job remove
        const removeResult = mutate({
          kind: "remove",
          ids: ["seed-10"],
        });
        expect("outcome" in removeResult && removeResult.outcome.removedJobIds).toEqual([
          "seed-10",
        ]);
        expect("outcome" in removeResult && removeResult.outcome.upsertedJobs).toEqual([]);

        // Assert every loadCronRows call received a bounded jobIds set
        expect(loadSpy).toHaveBeenCalledTimes(4);
        for (const call of loadSpy.mock.calls) {
          const jobIds = call[2];
          expect(jobIds).toBeInstanceOf(Set);
          expect(jobIds!.size).toBeGreaterThan(0);
          expect(jobIds!.size).toBeLessThanOrEqual(2);
        }
        expect(unfilteredSelects).toEqual([]);
      } finally {
        loadSpy.mockRestore();
        tracker.restore();
        removeCronSchedulerSnapshot(storeKey, database.path);
      }
    },
  );
});
