---
summary: "Disposition ledger for Ro patches carried above the selected OpenClaw release"
read_when:
  - Updating the OpenClaw version used by Ro
  - Removing or adding a Ro fork patch
  - Qualifying the Ro owner-channel runtime
title: "Ro fork patch ledger"
---

# Ro fork patch ledger

## Selected upstream

The selected stable base is OpenClaw `v2026.11.10`, exact upstream commit
`6ea542fd97e2876aa4c871ccc494ed5419a03c5c`. This integration starts from Ro
`62321706f1a1aa457268812eafe5a719bc048761`; its previous stable base was
`v2026.11.3` (`847611dcaa3bf0e2783335f961dd1fd0580e4d9f`). Dispositions recorded
for earlier bases below still hold unless a later section revises them.

The managed Codex app-server follows the release's `@openai/codex@0.174.0`.
Upstream now lists ChatGPT models as the OpenClaw release, so an older managed
binary would be offered models it cannot run; the fork's client-version
fallback is gone with that change.
The managed llama.cpp server stays on `b11146`, ahead of the release's
`b10809`; its archives carry no `sizeBytes` until `b11146` sizes are recorded. Deployment is established by Ops artifact/golden and activation receipts,
not by this source ledger.

Each update is reviewed as a tree delta against the selected tag, not as a
mechanical replay of old commits. `Retain` means a Ro-only production contract
still requires code in the fork. `Redesign` means the outcome remains but now
uses the current upstream seam. `Remove` means upstream owns the behavior or the
old integration no longer exists.

## Removed because upstream now owns the behavior

| Original contract                                                                                 | Disposition at `v2026.9.8`                                                                             |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Large tracked-file enumeration (`3e5bf4e0dc0`)                                                    | Remove: upstream file enumeration is bounded.                                                          |
| Generated Control UI locale handoff (`146ac143199`)                                               | Remove: upstream owns the generated catalog transition.                                                |
| Hosted routing for noncanonical forks (`88c1e6af567`)                                             | Remove: upstream runner-profile routing covers the fork.                                               |
| Codex terminal run ownership (`d2912198c46`)                                                      | Remove: upstream owns terminal assistant/run identity.                                                 |
| Startup session-store rescan avoidance (`e643bcf37f2`)                                            | Remove: upstream lifecycle cache owns startup reuse.                                                   |
| Mantis proof cache write/restore fences (`a763860ae4f`, `9e30c946caf`)                            | Remove: `v2026.8.2` deleted the proof workflow and its cache path.                                     |
| Telegram conversation runtime base (`3d9c7a5b973`)                                                | Remove: `git cherry` identifies this patch as equivalent to the released upstream tree.                |
| Active-model readiness and catalog-worker metadata implementations (`1feb86782dc`, `46e5363f621`) | Remove implementations: upstream owns the stronger behavior; only Ro shipped-surface coverage remains. |
| Ro-owned proactive scheduler or heartbeat behavior                                                | Remove/absent: OpenClaw remains the sole owner of Automation and proactive work semantics.             |
| 30-second startup integrity proof (#173)                                                          | Remove at `v2026.11.3`: upstream's clean-close seal and once-per-file integrity admission own it.      |
| In-place read of the previous owner lease (#173)                                                  | Remove at `v2026.11.3`: upstream reads the lease row in place through the worker under custody.        |
| `selectRecentCompletedTurnMediaHistory` SDK export (#40)                                          | Remove at `v2026.11.3`: upstream deleted history image pruning; the export had no caller.              |

These removals keep the fork closer to upstream and avoid preserving obsolete CI
or runtime layers merely because they existed in the previous history.

## Retained narrow Ro contracts

| Contract                                       | Disposition at `v2026.9.8`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Removal condition                                                                                                                                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Credential custody and state separation        | Retain `ARXI_AUTH_AGENT_DIR`, the separate secret-store database override, and migration exclusions.                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Upstream exposes equivalent credential custody outside owner state and migration roots.                                                                                                                                 |
| Atomic suspend/wake lifecycle                  | Retain the drain-fenced next-wake snapshot, generated protocol fields, and lifecycle boundary coverage.                                                                                                                                                                                                                                                                                                                                                                                                                                                | Upstream suspend returns the same complete, atomic wake policy under admitted-work fencing.                                                                                                                             |
| Structured device login                        | Retain authenticated lifecycle events consumed by the host.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Upstream exposes an equivalent structured contract.                                                                                                                                                                     |
| Agent RPC media and audio understanding        | Retain bounded media input and transcription at the authenticated agent boundary.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Upstream agent RPC ships the same bounded media contract.                                                                                                                                                               |
| Exact loopback Exa transport                   | Retain only `http://127.0.0.1:18080/search`, without ambient proxy trust.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Upstream provides an equivalent pinned local provider transport.                                                                                                                                                        |
| Telegram delivery planning and durable context | Retain original filenames, canonical external context, transport formatting, and replay-safe planning facts.                                                                                                                                                                                                                                                                                                                                                                                                                                           | Upstream preserves the same immutable planning inputs and selected transport plan through replay.                                                                                                                       |
| Useful-final source-run correlation            | Retain admitted-run provenance through model-authored text, media, queueing, recovery, and channel delivery.                                                                                                                                                                                                                                                                                                                                                                                                                                           | Upstream carries exact useful-final run provenance end to end.                                                                                                                                                          |
| Model catalog projection                       | Retain account-scoped Codex vision, canonical effective-route normalization, model-media correlation, and one bounded catalog reread after a delayed native login notification.                                                                                                                                                                                                                                                                                                                                                                        | Upstream catalogs and delivery expose equivalent effective capabilities and provenance.                                                                                                                                 |
| Current plugin-tool execution context          | Retain reconstruction with the admitted run's authenticated context.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Upstream cached descriptors reconstruct tools with equivalent current-run authority.                                                                                                                                    |
| MCP resolver authority                         | Retain requester identity, authenticated host-run identity, generation fencing, and senderless account-automation resolution without replaying creator identity. Background resolution requires an exact finite effective cap, privately binds each allowed allocated name to its canonical server/operation/tool identity, preserves ownership across partial catalogs and static collisions, fails legacy-unbound or mismatched identities closed, applies the same unattended Codex approval gate, and surfaces bounded resolver/OAuth diagnostics. | Upstream resolver APIs carry equivalent authenticated run ownership, approval enforcement, private canonical identity binding, diagnostics, collision handling, finite-cap enforcement, and stale-generation rejection. |
| Automation model input                         | Retain provider-compatible `{ enabled: false }` model input for a per-job failure-alert opt-out, canonicalized to OpenClaw's existing stored `false` sentinel.                                                                                                                                                                                                                                                                                                                                                                                         | Upstream's model-facing Automations schema can express the per-job alert opt-out without violating provider schema constraints.                                                                                         |
| Codex harness integration                      | Retain app-server lifecycle, explicit remote/native tool profile, diagnostic correlation, media, and MCP bridging.                                                                                                                                                                                                                                                                                                                                                                                                                                     | OpenClaw upstream ships the same supported Codex harness contract required by Ro.                                                                                                                                       |
| Managed-agent ownership                        | Retain explicit agent creation identity and correction of metadata owners at the authenticated gateway boundary.                                                                                                                                                                                                                                                                                                                                                                                                                                       | Upstream exposes equivalent owner-derived creation and repair semantics.                                                                                                                                                |
| Warm owner-state rebind                        | Remove implementation: upstream now awaits agent database closure before retiring shared state. Retain the restart and failed-close boundary tests.                                                                                                                                                                                                                                                                                                                                                                                                    | Satisfied by the upstream asynchronous agent database lifecycle at v2026.9.8.                                                                                                                                           |
| Delegated system-agent session isolation       | Retain a distinct Codex binding key for each live delegated OpenClaw chat instead of sharing the system-agent main key.                                                                                                                                                                                                                                                                                                                                                                                                                                | Upstream isolates concurrent delegated system-agent native bindings by their chat identity.                                                                                                                             |
| Shipped-surface fork gate                      | Retain exact Linux runtime, generated protocol, integration, and fork-pin coverage.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | An upstream or cross-repository gate proves every Ro production seam on the exact candidate.                                                                                                                            |

## Redesigned on current upstream seams

- Secret requests now reserve and settle delivery through upstream's current
  `question.request` lifecycle. The only Ro branch is the authenticated Mini
  App instruction; plaintext chat answers remain disabled.
- MCP catalog activation now composes with upstream stale-catalog reconciliation.
  Ro adds only host-authorized background identity and generation checks.
- State migration coverage follows upstream's asynchronous migration boundary
  while continuing to exclude the credential database.
- Generated SDK surface budgets and protocol consumers were rebased to the
  released upstream surface; they do not introduce a parallel API layer.

## Redesigned for v2026.10.2

- Managed Flow Automation obligations follow upstream's SQLite cron worker.
  Repair is the `cron.repairManagedFlowObligations` worker command, and run
  finalization suspends consumed receipts in the same worker transaction. The
  synchronous suspend snapshot reads the last committed repair pass and reports
  itself incomplete after a run until the next repair pass.
- The protected credential database override routes through upstream's
  asynchronous secret-store worker contexts.
- Fork hook additions (`user_message`, `tool_result_transform`, cron hook
  invocations and conversation hook names) live on the split upstream hook
  runner types and option defaults.
- Plugin service OpenTelemetry span binding is part of upstream's
  `service-diagnostics` seam.
- Fork product-copy codes render upstream's revised failure wording; the new
  `media_invalid_reference` code covers upstream's invalid media reference.

## Redesigned for v2026.11.10

Upstream now owns these, so the fork code is removed:

- System prompt and tool-list pinning (`pinsSystemPrompt`): upstream pins both
  on every route.
- The Anthropic per-request session-suffix cache marker (#168, #169): upstream
  marks the session-shared system blocks on a session's opening request, which
  covers fresh-context Automations and cross-session prefix reuse.
- Restart-recovery takeover and delivery receipts (#189 and the `agent.steer`
  receipt gate): upstream deleted that machinery and settles interrupted runs
  and subagents itself. Upstream recognises an interrupted subagent only by
  process start; Ro also settles one owned by a retired Gateway lifecycle,
  since a warm wake restarts the Gateway inside the same process (#190).
- The Codex client-version runtime (see Selected upstream).
- Heartbeat failure copy and heartbeat runner deltas: heartbeat is folded into
  Automations; silence is `NO_REPLY`.
- The Automation failure-repair follow-up turn and escalation: upstream sends
  one repair request to the owner conversation and repeats at most daily. Ro
  keeps owner-conversation routing, product copy and immediate repair for
  failures the agent reported.
- Memory search-time background sync for a degraded watcher and the interval
  sync: upstream removed search-started sync. Ro keeps periodic sync, backoff
  rebuild and recovery diagnostics.
- Code Mode store replay fast path, resized-image cache, tool loop detection,
  the worker prompt-cache key, Doctor capture retirement at capture time and
  the trigger-script busy cap: upstream replaced or removed each.
- The fork's three Gateway close-ordering tests left with upstream's deleted
  `src/gateway/server-close.test.ts`; the fork had no source change there and
  upstream's `server-close.ts` closes agent databases itself.

Moved onto new upstream seams:

- Skill Workshop's quiet review and its review-model map moved with upstream to
  the `skill-workshop` plugin (`plugins.entries.skill-workshop.config`).
- Task-flow snapshot handlers moved from the removed state worker runtime into
  `src/tasks/task-flow-registry.worker.ts`.
- Declared `session:` jobs keep their detached background run in
  `src/cron/service/timer-session-route.ts`.
- Office document extraction keeps the generic document extractors; upstream
  inlined only PDF extraction.
- Owner-account routing for scheduled jobs (#210) now gates upstream's
  configured-transport auth instead of the removed legacy-cron check.

## Redesigned for v2026.11.3

- Automation failure report: the `AUTOMATION_FAILED` first-line protocol is
  kept against upstream's removal (#170267), because failure repair (#156)
  asks the owner conversation on it. The token now lives in
  `src/cron/isolated-agent/helpers.ts`; `reportedByAgent` classification and
  the withheld delivery are restored inside `src/cron`.
- Scheduled session turns: upstream runs `session:` agent turns in the
  session's ordinary turn queue (`runSessionEvent`, #180270). A declared job
  (`declarationKey`, every Ro background job) still runs detached in its named
  session, because fresh-context sessions (#168), held runs (#193), the
  `AUTOMATION_FAILED` report with conversation-owned failures and the paced
  `next_check` binding live only on that path. Undeclared `session:` jobs,
  such as a conversation continuation, take upstream's queue without them.
- Cron failure repair: the fork's immediate repair, one follow-up turn and
  cooldown run under upstream's repair deadline and settlement gate; the
  follow-up gets its own deadline.
- Managed Flow repair: upstream deleted `timer-scheduler.ts`. The repair pass
  runs before each `scheduler-actor` tick and at scheduler start; consumed
  receipts and resume kick the actor instead of clamping a timer. Run
  finalization still suspends consumed receipts in the worker transaction.
- Suspend wake: the host deadline reads
  `nextWakeAtMs(state, { suspendWakeOnly })` and the batched one
  `nextWakeAtMs(state, { batchedOnly })` (reported as `batchedAtMs`);
  `scheduledAutomation` admission is set in `run-queue.ts`.
- `gateway.suspend.status` no longer waits up to 15 s for draining writes
  (upstream's own wait); it still closes idle agent databases on `ready`.
  Upstream dropped incognito agent handles and the eviction option.
- SQLite snapshot cleanup: upstream's admission registry (new in 11.3) keeps
  an identity descriptor open for every database file the host thread admits,
  including private read-only snapshot copies and their `owner.sqlite` tokens.
  A snapshot whose staging worker or native child owns the token is deleted in
  that process, so the host never retired those descriptors: each snapshot read
  pinned its deleted copy for the Gateway's lifetime, and a suspended
  placeholder carried them under the owner root (golden bake
  `ARXI_GOLDEN_PLACEHOLDER_OWNER_DATABASE`). `startRemoveTempDirectory` now
  retires the host's admissions for the directory's files once it has sealed
  out host readers, before the owner deletes them, so a confirmed suspension
  holds none.
- Gateway owner lease release over a clone mount: upstream 11.3 closes the
  shared state database inside the lease release (`sealOnClose`), and the fork
  skips that release when the path names another file (a golden clone mounts
  the Owner's state over the placeholder's). The handle on the placeholder's
  file then stayed open, the in-process restart acquired its next lease
  through it, found its own lease live and exited (`failed to reacquire gateway
  lock for in-process restart`), so every golden wake fell back to a cold
  Gateway. The skipped release now closes that handle.
- System prompt (#169): upstream moved tool catalogs below the workspace
  files. The cache boundary stays before `## Workspace Files`, so workspace
  files open the suffix ahead of upstream's per-run sections.
- Code Mode (#196): the shell and `web_fetch` guidance moved with upstream into
  `buildCodeModeCatalogPrompt`.
- Prompt preparation stages (#206) keep the fork's names; upstream's
  `prompt-build` and `compaction-preflight` marks are not emitted.
- OAuth renewal (#198) runs before upstream's runtime-auth and token-sharing
  paths in `maybeRefreshRuntimeAuthForAuthError`, outside upstream's auth
  deadline.
- MCP resolver: header renewal composes with upstream's live authority and
  releases the resolver observation it replaces.
- Approval custody: the proof-bound `authorizeApprovalResolution` rides
  upstream's async `custody.authorizes`; the proof is checked before admission.
- Transcript projection: tool-result payloads are omitted on upstream's sliced
  export and in the session-memory worker, on SQLite only.
- Bounded context (#202): `latestTurn: "required"` sits on upstream's
  `selectBoundedModelRequests`, which already drops tool bodies before cutting.
- Skill Workshop: with `channelNotices` off (default) a quiet learned change
  writes no transcript entry, so upstream's Control UI "Learned" row is not
  written; the notice path keeps upstream's Undo button. Upstream removed the
  review after a turn that used a learned skill.
- Memory sessions: `sessionSync.debounceMs` only lengthens upstream's 30 s
  quiet period (max deferral 5 min). Cron-target transcript classification is
  in `packages/memory-host-sdk/src/host/session-transcript-corpus-policy.ts`;
  the llama query lane is in `embedding-provider.runtime.ts`.
- Codex: `setParentLocalEgress` is gone upstream; the fork keeps
  `observeInferenceTransport`.

## Redesigned for v2026.10.9

- Cron `next_check`: upstream's `nextCheckEnabled` (pacing or a one-shot
  session continuation) gates the proposal. The fork keeps `pacingEnabled`
  beside it for the paced scheduler binding and managed Flow obligations, which
  stay paced-only.
- MCP structured-content mirrors: upstream's
  `createMcpStructuredContentMirrorMatcher` replaces the fork filter (#147). The
  fork's non-canonical number guard moves into the matcher, so node-host MCP
  results keep precise numeric text too.
- Telegram media captions: the fork caption planner applies upstream's rich
  block tag downgrade.
- Doctor capture retirement (#129) still runs only after a verified repair.
  Upstream's container activation marker is kept; its capture-time 30-day
  retirement is not.

## Added on v2026.10.9

Ro patches merged after the update to `v2026.10.9` (#181). All are retained on
`v2026.11.3`; those that moved onto new upstream seams are listed under
"Redesigned for v2026.11.3".

- Agent sessions: a persistent scheduled (cron) session compacts before its
  prompt once its prompt cache has expired and it has reached
  `compaction.coldCacheTokens`, the rule chat already follows (#183).
- Plugin runtime: a plugin can tell agents the user's time zone without a
  config change; the agent date-time, envelope and cron tool read it (#184).
- Gateway cron: `OPENCLAW_CRON_START_HELD=1` keeps a Gateway booted beside a
  paused VM from starting its scheduler until the first completed
  `gateway.suspend.resume` (#185).
- Memory plugin: a slow dreaming cron reconcile no longer holds Gateway
  readiness (#186).
- Sub-agents: restart recovery settles a dead lifecycle's subagent run it held
  for 10 minutes (#188), and sub-agents a dead Gateway left behind are
  recovered after a warm restart, not only a cold one (#190).
- Gateway agent turns: a redelivered turn that restart recovery already took
  over is answered, not run twice (#189).
- Code Mode: `store()` reads only its own session entries, so a long chat no
  longer hydrates the whole transcript into the Gateway heap (#192).
- Hooks: an Automation that a plugin holds in `before_agent_run` is recorded
  as skipped with its reason, not as an error (#193).
- Embedded runner: ChatGPT subscription runs of one agent and model share one
  prompt cache key; websocket and continuation state stay keyed by session
  (#194).
- Skill Workshop: a Workshop skill gives way to a covering default skill,
  keeping only what the default lacks, and follows renamed tools (#195);
  learned skills read a public JSON API through `web_fetch` json mode, not
  `curl` (#197).
- Code Mode and `web_fetch`: Code Mode reads an API's JSON through
  `web_fetch` data modes and calls the shell tool `shell` (#196).
- Model auth: the embedded runner renews an expiring subscription OAuth login
  during a long turn (#198).
- User-facing errors: Ro's apps show a failed reply as a coded message in the
  owner's words, never "run openclaw configure" (#199).
- Update and Doctor: `openclaw update cleanup --older-than` also retires
  database backups, the newest Doctor capture and pre-repair cron backups
  older than the cutoff, including unfinished runs' (#200).
- Session transcripts: a run reads its model context from the newest
  boundary, not from the session's first day (#202).
- Hooks and MCP: a `before_tool_call` hook on an MCP tool sees the requester
  its MCP call carries (#203).
- Outbound delivery: a held background message reports that it was not sent,
  not that it is queued (#205).
- Embedded runner: a run reports each preparation stage before its first model
  request, and two prompt reads run together (#206).
- Session maintenance: a long idle chat compacts before its prompt cache
  expires, so the owner's next turn does not wait (#207).
- Test-only: parallel test projects keep their lanes busy and one Codex test
  no longer aborts on a busy machine (#187); the in-process dispatch test
  context carries chat abort controllers like a live Gateway (#191); fork test
  files type-check and the CI scope script is upstream's (#204).

## Redesigned for v2026.10.5

- Gateway state custody across a host suspension (#137) is removed. Upstream's
  watchdog now verifies the held lock's inode and bytes when the deadline has
  passed and renews it in place, so a clock jump after a standby resume no
  longer loses custody; a replaced lock still does.
- Replayed-snapshot owner lease reclaim (#134) is ported onto upstream's
  `resolveStoppedGatewayOwnerLease` and its admission parameter.
- The active computer hint stays out of the cached Runtime line (#143) in
  upstream's new `system-prompt-runtime.ts`.
- Skill Workshop final approval for proposals is removed: upstream replaced
  proposals with a direct, versioned learning loop. The bounded review suffix
  (#122, #124) is retained.
- Approved-execution binding composes with upstream's trusted approval grant in
  `before_tool_call`; MCP catalog signatures keep the fork's scoped server and
  tool annotations on upstream's lifecycle structure.
- Delivery recovery keeps the deferral readiness check beside upstream's
  `isDeliveryRecoveryRetryEligible`.
- Doctor capture retirement (#129) respects upstream's pending recovery seals:
  a capture with `manifest.json.partial` is never retired.
- New product-copy code `prompt_size_limit` covers upstream's provider prompt
  size failure.

## Contracts rebuilt on v2026.9.8

| Contract                                               | Current owner and disposition                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Managed Flow state, history and Automation obligations | Retain `runtime.tasks.managedFlows` used by the Ro channel. Restore only managed records, revision checks, bounded history, atomic obligation writes, owner checks and terminal retention. Remove the upstream-deleted task executor and its `runTask`, `getTaskSummary` and `cancel` API.          |
| Background MCP capability grants                       | Rebuild on the current prepared harness and tool setup. Require admitted scheduled authority and canonical server/operation/tool bindings; handle disappeared resolvers and name collisions without transferring grants. Keep requesterless account resolution and credential renewal.              |
| Native tool surface                                    | Retain host context, trace propagation, explicit searchable remote tools and disabled native apps. Upstream now disables native `view_image` and uses the sole OpenClaw dynamic media loader; remove the obsolete vision filter test in favor of dynamic-tool-build and thread-lifecycle contracts. |
| Delivery custody and wake                              | Rebuild pre-dispatch deferral as a SQLite worker command. Release custody only after persistence, restore reserved attempt counts, and include all three executable outbound namespaces in the synchronous suspend snapshot. Keep useful-final provenance and direct-owner/native delivery purpose. |
| Cron occurrence and obligations                        | Retain occurrence IDs distinct from persistent session IDs, trusted CLI/background provenance, explicit Automation admission, obligation recovery and paced checks before distant Flow wakes. Use upstream invocation ownership and scheduler APIs.                                                 |
| Gateway suspension                                     | Keep complete atomic wake requirements and fail closed on incomplete inventory. Compose with upstream draining, write custody, handoff and rescan contracts.                                                                                                                                        |
| Credential separation                                  | Keep `ARXI_AUTH_AGENT_DIR` and exact credential-only schema recognition outside owner migration discovery. Port exclusions to current leased asynchronous discovery.                                                                                                                                |
| Model capabilities                                     | Keep GPT-6 Sol/Luna and GPT-6.1 Sol, cached vision repair, selected native harness auth and bounded account catalog reread. Retain managed reasoning effort for isolated completions.                                                                                                               |
| Prompt and memory                                      | Keep effective per-turn workspace instructions, bounded in-root AGENTS comparison, separate USER authority, current-source recall guidance and SQLite transcript projection that omits unused tool payloads before materialization.                                                                 |
| Telegram and files                                     | Keep durable transport planning, reply/forward context, original filenames, authenticated agent RPC attachments/audio and bounded Office extraction. Rebuild live browser history against the new browser client target.                                                                            |
| Approvals and hooks                                    | Keep opaque plugin payloads only in live requests, actor/target proof before canonical resolution, scoped cron hook/service access, expiry fences and asynchronous authorized result transforms.                                                                                                    |
| Diagnostics                                            | Keep ingress/model/tool/headless trace correlation, failed native command exits, monotonic elapsed time, intentional silence and final delivery disposition.                                                                                                                                        |
| Tooling and process lifecycle                          | Retain server-only verification, disabled GitHub workflows, managed Codex pin, llama assets and prior-Linux-boot process retirement. Focused archived workflow checks read `workflows-disabled`; no Actions workflow is activated.                                                                  |

Upstream owns the transferred transient retry controller, prepared catalog
generation ownership, OAuth proxy routing, stale session recovery, independent
Code Mode return-value/serialization/config-read probes (including the upstream
replacement of checked-cell-cache with JavaScript discovery), cron invocation
cleanup, incremental memory maintenance and the new SQLite
worker lifecycle. Older backport implementations are not reinstated alongside
these successors.

Existing managed Flow records remain readable. State and agent schema upgrades
are forward-only. Ops must use its forward-only candidate acceptance procedure,
keep the accepted candidate selected, and qualify a schema-compatible fallback
before release closeout. The preceding runtime is not a compatible rollback.
No source pin or test result by itself establishes production activation.

The lifecycle inventory at `847611dcaa3bf0e2783335f961dd1fd0580e4d9f`
(unchanged from `v2026.10.5`) uses agent-run contexts, ACP turns, media generation, and migration/backup write
custody in place of the retired task registry. All are included in suspension
activity; write custody also accompanies the ready response.

GitHub Actions remain archived under `.github/workflows-disabled`. The former
fork-only ancestry assertion in upstream workflow self-tests is retired with
the inactive workflow; the archived Ro gate and disabled-actions boundary
retain their focused checks. Upstream workflow self-tests are not hosted-runtime
acceptance.
