# Ro runtime verification

This repository is Ro's trimmed Linux agent runtime (forked from OpenClaw under
MIT). GitHub Actions workflows from upstream are not used here. Fork changes
are verified on Ro's build host by the monorepo's `checks.mjs` suites `fork`,
`fork-changed`, and `fork-ops` (`ops/release/fork-tests.sh`), and focused
commands run there through `ops/scripts/openclaw-fork-run.sh`.

Those suites cover the Linux runtime and public seams that the composed Ro
platform ships:

- production type checking for shipped core and extension code (`pnpm tsgo:core`, `pnpm tsgo:extensions`);
- the direct Telegram context, durable outbound, OpenAI capability projection,
  and catalog-worker plugin-metadata tests consumed by Ro;
- model-authored message-action correlation into the durable owner-channel
  adapter, including negative operator-send classification;
- requester-scoped MCP identity propagation, resolver revalidation, and the
  gateway/plugin seams used by Google Workspace;
- the pinned Codex app-server package, protocol projection, dynamic/native tool
  lifecycle, authenticated MCP bridge, and model-call diagnostics;
- credential custody, managed-agent ownership, diagnostic trace propagation,
  and the atomic suspend/wake lifecycle used by the host;
- cron tool, schedule, caller-scope and automation tests, and structured
  heartbeat delivery;
- the monorepo's Ops guest tests (`ops/tests/*.openclaw.test.ts`), run against
  the fork's built packages (`fork-ops`);
- dependency and lockfile consistency through the frozen install.

Product user scenarios are accepted through the composed platform: Go boundary
tests, ops artifact/golden/deployment checks, and the production canary. Any
future change that adds a shipped Ro seam should add its direct behavior check
to `ops/release/fork-tests.sh` and list it here.
