# TUI Notes

- Run TUI test commands only on the Ro production server. Here `--local` names the TUI backend mode; it does not authorize running the command on the developer host.
- PTY lanes and watch mode: [test lanes](../../docs/reference/test/lanes.md). The fake-backend lane runs the real `runTui()` loop with a fake `TuiBackend`.
- Do not claim the fake-backend PTY harness proves Gateway transport, embedded backend runtime, providers, session persistence, or live streaming.
