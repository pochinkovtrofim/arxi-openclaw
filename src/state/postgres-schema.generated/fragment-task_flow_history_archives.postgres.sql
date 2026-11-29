-- Generated runtime DDL; the owner supplies search_path and the transaction.

CREATE TABLE "task_flow_history_archives" (
  "flow_id" text COLLATE "C" NOT NULL,
  "owner_key" text COLLATE "C" NOT NULL,
  "first_revision" bigint NOT NULL,
  "last_revision" bigint NOT NULL,
  "first_occurred_at" bigint NOT NULL,
  "last_occurred_at" bigint NOT NULL,
  "event_count" bigint NOT NULL,
  "digest" text COLLATE "C" NOT NULL,
  "archived_at" bigint NOT NULL,
  PRIMARY KEY ("flow_id"),
  CHECK (("first_revision" >= 0)),
  CHECK (("last_revision" >= "first_revision")),
  CHECK (("event_count" > 0))
);

CREATE INDEX "idx_task_flow_history_archives_owner" ON "task_flow_history_archives" (("owner_key") ASC, ("archived_at") DESC, ("flow_id") ASC);
