# Docs Guide

Own docs authoring, published links, docs i18n policy.
Ro fork: run any named generation, check, or publishing command only on the Ro
production server under the root execution contract.

## Source Ownership

- Author `/clawhub/**` in [openclaw/clawhub](https://github.com/openclaw/clawhub/tree/main/docs), never here. `scripts/docs-sync-publish.mjs` replaces publish `docs/clawhub/` tree. Link audits accept routes declared in `docs/docs.json` without checkout; undeclared routes fail.
- OpenClaw-specific skill/plugin installation, update, verification, removal, release-trust guidance stays here (`docs/cli/skills.md`, `docs/cli/plugins.md`). Standalone ClawHub CLI/publishing reference → upstream.
- Plain `pnpm docs:check-links` skips ClawHub fragments. Use `pnpm docs:check-links:anchors` + `OPENCLAW_DOCS_SYNC_CLAWHUB_REPO` set to source checkout; otherwise declared-route fragments unverified.
- Release-doc/changelog edits: follow the `openclaw-changelog-update` skill.

## Local Preview

- Uncommitted English content in current website UI: `pnpm docs:dev -- --page <route>`; repeat `--page` for more pages. Re-run after edits.
- Clone `openclaw/docs` as `../openclaw-docs` beside main checkout; run `npm ci` there. Override: `--site-repo <path>` or `OPENCLAW_DOCS_SITE_REPO`.
- Preview writes only ignored `.cache/docs-preview/`; no sync/translate/publish. Build-only/port options: `pnpm docs:dev --help`.
- `openclaw/docs` publishes `https://docs.openclaw.ai` and owns styling/renderer; content, navigation, redirects, shared publishing parser → here.

## Published Link Rules

- Internal `docs/**/*.md` links: root-relative, no `.md`/`.mdx`, including section anchors: `[Hooks](/gateway/config-hooks#hooks)`.
- Heading IDs: `scripts/lib/docs-markdown.mjs`; verify via `pnpm docs:check-links:anchors`. Preserve published IDs + named anchors; compatibility aliases never replace existing targets. Heading wording may change → `<a id="stable-section-name" />`.
- README/other GitHub-rendered docs: absolute docs URLs.
- Placeholders: `user@gateway-host`, `~/path/to/skills`; credentials per [Secret Placeholder Conventions](/reference/secret-placeholder-conventions), obviously fake.

## Docs Content Rules

- Runtime-floor changes in `node-version.mjs`, `package.json` engines, `src/infra/runtime-guard.ts` (Bun), or `src/infra/sqlite-runtime-version.ts`: update supported-version/history tables in `docs/install/node-compatibility.md` + `docs/install/bun-compatibility.md`.
- Alphabetize services/providers in docs, UI copy, pickers, except explicit runtime/auto-detection order.
- CI schema-checks JSON/JSON5 fences resembling whole `openclaw.json` files (`pnpm docs:check-config-examples`). Deliberately partial/legacy fences: `validate=false`.
- Never hand-edit `docs/plugins/reference/**`, `docs/plugins/reference.md`, `docs/plugins/plugin-inventory.md`; run `pnpm plugins:inventory:gen`. `docs/maturity/**`: see below.
- Only source stub in `docs/docs_map.md`; publishing/packaging generate expanded map from `pnpm docs:list --headings`. Never commit heading mirror.

## Internal Docs

- Long-lived private operator docs → private operator repo. Local scratch/mirrors may use ignored `docs/internal/`; never link from public docs or include in `docs/docs.json`.
- Publish sync prunes `docs/internal/**` and instruction files; public `docs/reference/templates/**` remain published.
- Internal docs may name repo paths, private apps, 1Password items, runbooks; never secret values.

## Maturity Scorecard Editing

- `docs/maturity/**` is generated: edit `taxonomy.yaml` + `qa/maturity-scores.yaml`, refresh with `pnpm maturity:render`, verify with `pnpm maturity:check`. Scorecard work: `claw-score` skill.
- Ro fork: the upstream `maturity-scorecard.yml` and `openclaw-release-checks.yml` workflows are reference-only under `.github/workflows-disabled/`; never enable or dispatch them. Run render/check on the production server under the root Ro landing contract.
- Ro fork: keep deterministic `qa-evidence.json.scorecard` with the production-server validation receipt; commit a sanitized projection only when explicitly requested. Human overrides: source-state PR with reasons + public/redacted evidence.

## Docs i18n

- English docs here are authoritative (ClawHub: Source Ownership). Never add/edit `docs/<locale>/**` here; generated translations + `docs/.i18n/*.tm.jsonl` → `openclaw/docs`.
- Update the English source before publish-repo sync or `scripts/docs-i18n`. Translation prompts own language, formatting, and protected-literal rules. Pipeline: read `docs/.i18n/README.md`.
