# GitHub / PRs

Read when creating or managing GitHub issues, pull requests, or reviews.
Paths and commands in this document are repository-root relative unless explicitly
stated otherwise.

- Inspect checkout status before changing refs. Preserve unrelated work and use a
  task worktree under `.worktrees/<task>`; do not pull/rebase a busy checkout.
- PR refs: use `gh pr view/diff` or `gh api`, not web search. Verify live state
  with `gh` before any mutation.
- Issue/PR numbers need a short summary every time; assume the reader has not
  opened or read them.
- GH comments with backticks, `$`, or shell snippets: use a heredoc or body file,
  not inline double-quoted `--body`.
- PR body: explain the problem, the change, user impact, and verification
  evidence (exact head SHA, commands/suites run, and any proof gaps).
- Never push proof assets (images/videos) to any product repo branch; do not
  commit `.github/pr-assets`.
