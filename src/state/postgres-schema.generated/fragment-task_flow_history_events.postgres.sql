-- Generated runtime DDL; the owner supplies search_path and the transaction.

CREATE TABLE "task_flow_history_events" (
  "flow_id" text COLLATE "C" NOT NULL,
  "revision" bigint NOT NULL,
  "occurred_at" bigint NOT NULL,
  "event_type" text COLLATE "C" NOT NULL,
  "event_json" text COLLATE "C" NOT NULL,
  "digest" text COLLATE "C" NOT NULL,
  PRIMARY KEY ("flow_id", "revision"),
  CHECK (("revision" >= 0))
);

CREATE INDEX "idx_task_flow_history_events_retention" ON "task_flow_history_events" (("occurred_at") ASC, ("flow_id") ASC, ("revision") ASC);
