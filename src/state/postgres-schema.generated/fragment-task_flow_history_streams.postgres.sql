-- Generated runtime DDL; the owner supplies search_path and the transaction.

CREATE TABLE "task_flow_history_streams" (
  "flow_id" text COLLATE "C" NOT NULL,
  "owner_key" text COLLATE "C" NOT NULL,
  "controller_id" text COLLATE "C" NOT NULL,
  "created_at" bigint NOT NULL,
  PRIMARY KEY ("flow_id")
);

CREATE INDEX "idx_task_flow_history_streams_owner" ON "task_flow_history_streams" (("owner_key") ASC, ("controller_id") ASC, ("created_at") DESC, ("flow_id") ASC);
