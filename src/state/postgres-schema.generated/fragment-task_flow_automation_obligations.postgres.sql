-- Generated runtime DDL; the owner supplies search_path and the transaction.

CREATE TABLE "task_flow_automation_obligations" (
  "obligation_id" text COLLATE "C" NOT NULL,
  "flow_id" text COLLATE "C" NOT NULL,
  "controller_id" text COLLATE "C" NOT NULL,
  "flow_revision" bigint NOT NULL,
  "cron_store_key" text COLLATE "C" NOT NULL,
  "cron_job_id" text COLLATE "C" NOT NULL,
  "cron_schedule_identity" text COLLATE "C" NOT NULL,
  "source_run_id" text COLLATE "C" NOT NULL,
  "trigger_at_ms" bigint NOT NULL,
  "scheduled_at_ms" bigint NOT NULL,
  "trigger_kind" text COLLATE "C" NOT NULL,
  "trigger_digest" text COLLATE "C" NOT NULL,
  "phase" text COLLATE "C" NOT NULL,
  "created_at_ms" bigint NOT NULL,
  "updated_at_ms" bigint NOT NULL,
  PRIMARY KEY ("obligation_id"),
  CHECK (("flow_revision" >= 0)),
  CHECK (("phase" IN ('bound', 'scheduled', 'suspended', 'blocked'))),
  UNIQUE ("flow_id")
);

CREATE INDEX "idx_task_flow_automation_obligations_job_due" ON "task_flow_automation_obligations" (("cron_store_key") ASC, ("cron_job_id") ASC, ("phase") ASC, ("scheduled_at_ms") ASC, ("flow_id") ASC);

ALTER TABLE "task_flow_automation_obligations" ADD FOREIGN KEY ("flow_id") REFERENCES "flow_runs" ("flow_id") ON UPDATE NO ACTION ON DELETE CASCADE NOT DEFERRABLE;
