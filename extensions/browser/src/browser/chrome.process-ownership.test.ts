import fs from "node:fs";
import fsp from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const processRuntimeMocks = vi.hoisted(() => ({
  isPidAlive: vi.fn((_pid: number) => true),
  getFileLockProcessStartTime: vi.fn((_pid: number) => 12345),
  runExec: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/process-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/process-runtime")>()),
  isPidAlive: processRuntimeMocks.isPidAlive,
  getFileLockProcessStartTime: processRuntimeMocks.getFileLockProcessStartTime,
  runExec: processRuntimeMocks.runExec,
}));

import {
  headlessShellProfileInUseReason,
  readPortListenerPids,
} from "./chrome.process-ownership.js";

function linuxTcpTable(port: number, inode: string): string {
  const portHex = port.toString(16).toUpperCase().padStart(4, "0");
  return [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    `   0: 0100007F:${portHex} 00000000:0000 0A 00000000:00000000 00:00000000 00:00000000 1000 0 ${inode}`,
  ].join("\n");
}

describe("chrome.process-ownership async /proc scans", () => {
  beforeEach(() => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    processRuntimeMocks.isPidAlive.mockReset().mockReturnValue(true);
    processRuntimeMocks.getFileLockProcessStartTime.mockReset().mockReturnValue(12345);
    processRuntimeMocks.runExec.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("performs zero synchronous /proc reads and lets concurrent timers and RPC handlers progress during large scans", async () => {
    const procCount = 120;
    const pids = Array.from({ length: procCount }, (_, index) => 20000 + index);
    const targetPid = pids.at(-1)!;
    const targetPort = 18805;
    const targetInode = "7774321";
    const targetUserDataDir = "/tmp/openclaw-async-scan/user-data";

    const readdirSyncSpy = vi.spyOn(fs, "readdirSync");
    const readFileSyncSpy = vi.spyOn(fs, "readFileSync");
    const readlinkSyncSpy = vi.spyOn(fs, "readlinkSync");

    let inFlightCmdlineReads = 0;
    let maxInFlightCmdlineReads = 0;
    const fdDirsRead: string[] = [];

    const readdir = fsp.readdir.bind(fsp);
    vi.spyOn(fsp, "readdir").mockImplementation((async (dirPath, options) => {
      const p = String(dirPath);
      if (p === "/proc") {
        return ["net", "self", ...pids.map(String)] as never;
      }
      if (p.startsWith("/proc/") && p.endsWith("/fd")) {
        fdDirsRead.push(p);
        await new Promise((resolve) => setTimeout(resolve, 1));
        return p === `/proc/${targetPid}/fd` ? (["0", "1", "2", "3"] as never) : ([] as never);
      }
      return await readdir(dirPath, options as never);
    }) as typeof fsp.readdir);

    const readFile = fsp.readFile.bind(fsp);
    vi.spyOn(fsp, "readFile").mockImplementation((async (filePath: unknown, options: unknown) => {
      const p = String(filePath);
      if (p === "/proc/net/tcp") {
        return linuxTcpTable(targetPort, targetInode);
      }
      if (p === "/proc/net/tcp6") {
        return "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
      }
      const cmdlineMatch = /^\/proc\/(\d+)\/cmdline$/.exec(p);
      if (cmdlineMatch) {
        const pid = Number(cmdlineMatch[1]);
        inFlightCmdlineReads += 1;
        maxInFlightCmdlineReads = Math.max(maxInFlightCmdlineReads, inFlightCmdlineReads);
        try {
          await new Promise((resolve) => setTimeout(resolve, 1));
          const argv =
            pid === targetPid
              ? [
                  "/opt/browsers/chrome-headless-shell",
                  `--remote-debugging-port=${targetPort}`,
                  `--user-data-dir=${targetUserDataDir}`,
                ]
              : ["/usr/bin/node", `/srv/worker-${pid}.js`];
          return Buffer.from(`${argv.join("\0")}\0`);
        } finally {
          inFlightCmdlineReads -= 1;
        }
      }
      return await readFile(filePath as never, options as never);
    }) as typeof fsp.readFile);

    const readlink = fsp.readlink.bind(fsp);
    vi.spyOn(fsp, "readlink").mockImplementation((async (linkPath, options) => {
      const p = String(linkPath);
      if (p === `/proc/${targetPid}/fd/3`) {
        return `socket:[${targetInode}]`;
      }
      if (p.startsWith(`/proc/${targetPid}/fd/`)) {
        return "pipe:[12345]";
      }
      return await readlink(linkPath, options as never);
    }) as typeof fsp.readlink);

    // Run concurrent timers and simulated RPC requests while both /proc scans execute.
    let timerTicks = 0;
    let rpcCompleted = 0;
    let scanFinished = false;
    const timer = setInterval(() => {
      if (!scanFinished) {
        timerTicks += 1;
      }
    }, 2);
    const rpcLoop = (async () => {
      while (!scanFinished) {
        await new Promise((resolve) => setTimeout(resolve, 2));
        if (!scanFinished) {
          rpcCompleted += 1;
        }
      }
    })();

    const [listenerPids, inUseReason] = await Promise.all([
      readPortListenerPids(targetPort, { headlessShellOnly: true }),
      headlessShellProfileInUseReason(targetUserDataDir),
    ]);
    scanFinished = true;
    clearInterval(timer);
    await rpcLoop;

    expect(listenerPids).toEqual([targetPid]);
    expect(inUseReason).toBe("A headless shell process still uses the profile data");

    // Pre-filtering by /proc/<pid>/cmdline must avoid scanning /proc/<pid>/fd for non-shell PIDs.
    expect(fdDirsRead).toEqual([`/proc/${targetPid}/fd`]);

    // Concurrency per scan is bounded to 8 (two concurrent scans <= 16 total in flight).
    expect(maxInFlightCmdlineReads).toBeGreaterThan(1);
    expect(maxInFlightCmdlineReads).toBeLessThanOrEqual(16);

    // Concurrent timers and RPC handlers must make progress during the scan.
    expect(timerTicks).toBeGreaterThan(0);
    expect(rpcCompleted).toBeGreaterThan(0);

    // Fail if synchronous /proc filesystem reads ever return.
    const syncProcCalls = [
      ...readdirSyncSpy.mock.calls,
      ...readFileSyncSpy.mock.calls,
      ...readlinkSyncSpy.mock.calls,
    ].filter(([candidate]) => /^\/proc(?:\/|$)/.test(String(candidate)));
    expect(syncProcCalls).toEqual([]);
  });

  it("fails closed when /proc cannot be read during headless shell profile ownership check", async () => {
    const readdir = fsp.readdir.bind(fsp);
    vi.spyOn(fsp, "readdir").mockImplementation((async (dirPath, options) => {
      if (String(dirPath) === "/proc") {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return await readdir(dirPath, options as never);
    }) as typeof fsp.readdir);

    await expect(
      headlessShellProfileInUseReason("/tmp/openclaw-unreadable-proc/user-data"),
    ).resolves.toBe("Headless shell profile ownership could not be verified");
  });
});
