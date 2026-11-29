---
summary: "Reviewed work-producer evidence for the Ro host lifecycle seam"
read_when:
  - Updating the OpenClaw version used by Ro
  - Changing Gateway suspension, cron, tasks, queues, sessions, or terminals
title: "Ro lifecycle producer inventory"
---

# Ro lifecycle producer inventory

This is source-level upgrade evidence, not a stable OpenClaw API. Ro consumes
only the versioned `gateway.suspend.*` protocol. The inventory was last reviewed at
OpenClaw `v2026.11.10`, exact upstream commit
`6ea542fd97e2876aa4c871ccc494ed5419a03c5c`. Since `v2026.11.3` the producer set
and the canonical counts are unchanged. Embedded runs, session work admission,
session mutations, chat runs and queued chat turns are now counted from
upstream's session controller and its RPC sources instead of the chat abort
controllers, and the active-work wait polls the snapshot itself.

Active work is covered by the canonical Gateway snapshot in
`src/infra/gateway-active-work.ts` plus server-local inspectors in
`src/gateway/server-active-work.ts`:

- command queue and reply delivery;
- embedded agent runs, admitted agent run contexts, ACP turns, media generation,
  and background exec sessions;
- cron runs (including cron task runs) and cron-owned watcher work;
- Gateway root requests, session work admission, and session mutations;
- active or queued chat turns;
- terminal persistence and open terminal sessions;
- migration and backup write custody.

External ingress reaches one of the root/session/queue/reply boundaries above;
prepared suspension closes that admission before inspection. The reviewed
time-based producers are cron and deferred outbound delivery. Enabled `at`,
`every`, and `cron` schedules, including persisted retry/backoff timestamps,
converge on the scheduler's canonical `nextWakeAtMs`. The Gateway combines
that snapshot with the earliest semantic outbound delivery deferral and refuses
suspension if either wake snapshot is incomplete.

At this pin the configured heartbeat monitor is a system-owned Automation in
the cron store. Cron owns its cadence, persisted due state, retry/backoff, busy
deferral, restart restoration, and next-wake projection. The remaining
`heartbeat-runner*` modules execute a due monitor turn and deliver its result;
they are not a second scheduler. Event-driven `on-exit`, stream, webhook, and
channel inputs are active blockers or external events and do not add another
time-based wake producer.

`gateway-lifecycle-inventory.test.ts` compares the declared active categories
with the canonical snapshot and checks the reviewed upstream pin. The actual
wake combination and outbound deferral are covered by
`server-methods/suspend-wake.test.ts` and
`infra/outbound/delivery-queue-deferred-wake.test.ts`. Review this inventory and the
wake mapping when updating upstream; the pin check alone does not exercise
runtime behavior.
