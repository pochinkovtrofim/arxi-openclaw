# GitHub / PRs

Read when creating or managing GitHub issues, pull requests, reviews, or landing.
Paths and commands in this document are repository-root relative unless explicitly
stated otherwise. The containing Ro workspace `AGENTS.md` rules take precedence
over every example below.

- Inspect checkout status before changing refs. Preserve unrelated work and use a
  task worktree under `.worktrees/<task>`; do not pull/rebase a busy checkout.
- PR refs: use `gh pr view/diff` or `gh api`, not web search. Verify live state
  with `gh` before any mutation.
- Issue/PR numbers need a short summary every time; assume the reader has not
  opened or read them.
- GH comments with backticks, `$`, or shell snippets: use a heredoc or body file,
  not inline double-quoted `--body`.
- PR body: explain the problem, the change, user impact, and verification
  evidence (exact head SHA, commands/suites run, and any proof gaps). Cross-link
  any paired monorepo PR with exact head SHAs.
- Never push proof assets (images/videos) to any product repo branch; do not
  commit `.github/pr-assets`.
- Landing in the Ro fork:
  - Code changes: from a monorepo checkout at `origin/main`, pass
    `node ops/scripts/checks.mjs run --fork <head> --only fork,fork-changed,fork-ops`
    and land with `node ops/scripts/land.mjs --fork DIR`, before any paired
    monorepo PR (containing workspace `AGENTS.md`).
  - `source`-only changes (docs and instructions): may merge directly with
    `gh pr merge --squash --match-head-commit <sha>` after diff/link/format
    checks.
- Do not use upstream `scripts/pr`, `$openclaw-pr-maintainer`, or disabled
  GitHub Actions workflows in `.github/workflows-disabled/` for the Ro fork.
