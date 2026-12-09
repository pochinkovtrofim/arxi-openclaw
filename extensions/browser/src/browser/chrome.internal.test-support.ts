import type { Mock } from "vitest";

/** Full-Chrome fixtures have no lockless headless-shell profile writers. */
export function createChromeInternalProcessMock(
  actual: typeof import("node:child_process"),
  spawnMock: Mock,
) {
  return {
    ...actual,
    default: { ...actual },
    spawn: (...args: unknown[]) => spawnMock(...args),
  };
}

export function createChromeInternalRunExecMock(
  actual: typeof import("openclaw/plugin-sdk/process-runtime"),
  runExecMock: Mock,
) {
  const runExec: typeof actual.runExec = async (...args) => {
    if (args[0] === "ps" && Array.isArray(args[1]) && args[1].includes("pid=,command=")) {
      // This fixture models full Chrome processes, not lockless shell writers.
      return { stdout: "", stderr: "" };
    }
    const mock = runExecMock.getMockImplementation();
    return mock ? await mock(...args) : await actual.runExec(...args);
  };
  return {
    ...actual,
    runExec,
  };
}
