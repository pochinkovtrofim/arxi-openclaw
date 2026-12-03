# Platform / Ops

Read when working on native apps, gateway operations, or external channel delivery. Paths and commands in this document are repository-root
relative unless explicitly stated otherwise. The root AGENTS.md Ro execution
and authorization rules apply to every example and linked skill.

- For device-dependent behavior, use a suitable available device or emulator.
  Native macOS/iOS signing, build, and test proof runs on the user's MacBook via
  `ops/scripts/mac-job.sh` as the containing Ro workspace `platform/apps/AGENTS.md`
  describes. Linux checks do not establish native-platform acceptance.
- "restart iOS/Android apps" = rebuild/reinstall/relaunch, not kill/launch.
- Mac gateway: dev watch = `pnpm gateway:watch`; managed installs = `openclaw gateway restart/status --deep`; logs = `./scripts/clawlog.sh`. No launchd/ad-hoc tmux.
- Mac app permission testing: stable app path + real signing identity, or TCC prompts/listing won't stick; doctrine: `docs/platforms/mac/signing.md`.
- Never edit `node_modules`.
- Local-only `.agents` ignores: `.git/info/exclude`, not repo `.gitignore`.
- External messaging: follow `docs/concepts/streaming.md` (no token-delta channel messages).
