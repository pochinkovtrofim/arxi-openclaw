<p align="center">
  <a href="https://rorobotai.com">
    <img src="docs/assets/ro-banner.jpg" alt="Ro — personal AI companion adjusting her glasses over sunlit rooftops" width="840">
  </a>
</p>

<h1 align="center">Ro Runtime</h1>

<p align="center">
  The open-source agent runtime that powers <a href="https://rorobotai.com"><strong>Ro</strong></a> — a personal AI companion that calls, emails, and works 24/7 on her own computer while keeping every call, payment, and outgoing message behind your confirmation.
</p>

<p align="center">
  <a href="https://rorobotai.com"><img src="https://img.shields.io/badge/website-rorobotai.com-111110?style=flat-square" alt="Website: rorobotai.com"></a>
  <a href="https://t.me/rorobotai"><img src="https://img.shields.io/badge/telegram-%40rorobotai-229ED9?style=flat-square&logo=telegram&logoColor=white" alt="Try Ro in Telegram"></a>
  <a href="https://rorobotai.com/how-ro-works"><img src="https://img.shields.io/badge/architecture-How_Ro_works-dc2626?style=flat-square" alt="How Ro works"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2f855a?style=flat-square" alt="License: MIT"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-24%2B-339933?style=flat-square" alt="Node.js 24+"></a>
</p>

---

This repository is Ro's trimmed, production-focused fork of [OpenClaw](https://github.com/openclaw/openclaw), licensed under the [MIT License](LICENSE). Everything Ro does not ship — upstream desktop/mobile apps, Control UI, unused integrations, and generic multi-platform packaging — has been removed so the codebase reflects only the Linux runtime Ro actually runs.

## How Ro Uses This Repository

Each Ro owner runs in an isolated Linux virtual machine. Inside that VM, this runtime handles:

- **Agent execution and model harnesses** — running turns against the owner's connected OpenAI / Codex or Anthropic / Claude subscription.
- **Persistent memory and recall** — indexing and searching personal notes and conversation context.
- **Scheduling and automations** — cron jobs, reminders, background checks, and managed obligations.
- **Browser and document tooling** — isolated headless browser actions, document extraction, web search, and YouTube summaries.
- **Host/guest lifecycle** — atomic suspend/wake coordination, durable outbound delivery planning, and scoped credential custody.

The surrounding hosted platform (Firecracker VM orchestration, encrypted canonical storage, Telegram ingress, native Mac/Linux/iPhone apps, and web services) lives in a separate private repository. For how Ro handles data and privacy end to end, see [How Ro works](https://rorobotai.com/how-ro-works).

## Repository Layout

| Path | Role |
| --- | --- |
| `src/` | Core runtime, Gateway, agent runner, cron scheduler, outbound delivery, plugin SDK, and security boundaries |
| `packages/` | Internal workspace packages (`@openclaw/ai`, `@openclaw/agent-core`, `@openclaw/plugin-sdk`, `@openclaw/memory-host-sdk`, etc.) |
| `extensions/` | The 14 runtime plugins shipped with Ro (listed below) |
| `skills/youtube-summary/` | Bundled YouTube transcript and summary skill |
| `scripts/` | Build, type-check, and test orchestration scripts |
| `test/` | Shared test fixtures and helpers |

### Included Plugins (`extensions/`)

- `active-memory` — active memory recall and context maintenance
- `admin-http-rpc` — local administrative HTTP RPC surface
- `anthropic` — Anthropic / Claude provider and CLI harness integration
- `browser` — isolated Chromium browser automation
- `codex` — OpenAI Codex app-server harness and MCP bridge
- `diagnostics-otel` — content-free OpenTelemetry trace export
- `document-extract` — PDF and office document text extraction
- `exa` — web search provider integration
- `llama-cpp` — local model inference support
- `memory-core` — SQLite-backed memory indexing and hybrid search
- `octen` — semantic search and recall integration
- `openai` — OpenAI provider integration
- `skill-workshop` — owner skill creation and maintenance
- `telegram` — Telegram message transport planning and formatting helpers

## Development & Verification

Requires **Node.js 24+** and **pnpm** (managed via Corepack).

```bash
pnpm install --frozen-lockfile
pnpm tsgo:core
pnpm tsgo:extensions
pnpm build
```

Run focused tests with Vitest:

```bash
pnpm test -- src/infra/gateway-suspend-coordinator.test.ts
```

Note: The package name (`openclaw`), CLI entry (`openclaw.mjs`), and `openclaw/plugin-sdk/*` export paths are intentionally preserved for compatibility with Ro's guest plugins and runtime tooling.

## Security

To report a security vulnerability, please email [help@rorobotai.com](mailto:help@rorobotai.com). See [SECURITY.md](SECURITY.md) for details.

## License & Upstream Attribution

This repository is licensed under the [MIT License](LICENSE).

Ro Runtime is forked from [OpenClaw](https://github.com/openclaw/openclaw) (Copyright (c) 2026 OpenClaw Foundation), with modifications by [arxi lab](https://rorobotai.com). Additional third-party notices are recorded in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
