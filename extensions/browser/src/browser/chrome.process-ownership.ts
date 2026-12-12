/** Live process, listener, and exact-profile ownership proof for managed Chromium. */
import fs from "node:fs/promises";
import {
  getFileLockProcessStartTime,
  isPidAlive,
  runExec,
} from "openclaw/plugin-sdk/process-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { type BrowserExecutable, isChromeExecutableFamilyMatch } from "./chrome.executables.js";
import type { ResolvedBrowserProfile } from "./config.js";

const TCP_LISTEN_STATE_HEX = "0A";
const PROC_SCAN_CONCURRENCY = 8;
const PROC_FD_SCAN_CONCURRENCY = 4;

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

async function mapInBoundedBatches<T, R>(
  items: readonly T[],
  batchSize: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let index = 0; index < items.length; index += batchSize) {
    const batch = items.slice(index, index + batchSize);
    results.push(...(await Promise.all(batch.map(mapper))));
    if (index + batchSize < items.length) {
      await yieldToEventLoop();
    }
  }
  return results;
}

async function readLinuxProcessArgv(pid: number): Promise<string[] | null> {
  try {
    const argv = (await fs.readFile(`/proc/${pid}/cmdline`))
      .toString("utf8")
      .split("\0")
      .filter(Boolean);
    const [title] = argv;
    // Chromium rewrites argv as one title. Only split its managed launch prefix
    // when the title names the kernel-reported executable; leave real argv intact.
    if (argv.length === 1 && title?.includes(" --remote-debugging-port=")) {
      const executable = await fs.readlink(`/proc/${pid}/exe`);
      if (!title.startsWith(`${executable} --remote-debugging-port=`)) {
        return null;
      }
      return [executable, ...title.slice(executable.length + 1).split(/ (?=--)/)];
    }
    return argv.length > 0 ? argv : null;
  } catch {
    return null;
  }
}

async function readPsCommandLine(pid: number): Promise<string | null> {
  try {
    const { stdout } = await runExec("ps", ["-ww", "-p", String(pid), "-o", "command="], {
      logOutput: false,
      timeoutMs: 1000,
      maxBuffer: 64 * 1024,
    });
    return normalizeOptionalString(stdout) ?? null;
  } catch {
    return null;
  }
}

export async function readManagedProcessCommandLine(pid: number): Promise<{
  argv: string[] | null;
  text: string;
  startTime: number;
} | null> {
  if (process.platform !== "linux" && process.platform !== "darwin") {
    return null;
  }
  const startTime = getFileLockProcessStartTime(pid);
  if (startTime === null) {
    return null;
  }
  const argv = process.platform === "linux" ? await readLinuxProcessArgv(pid) : null;
  const text = process.platform === "linux" ? argv?.join(" ") : await readPsCommandLine(pid);
  return text ? { argv, text, startTime } : null;
}

function processCommandFlagValues(
  command: { argv: string[] | null; text: string },
  name: "remote-debugging-port" | "user-data-dir",
): string[] {
  const flag = `--${name}=`;
  if (command.argv) {
    return command.argv.filter((arg) => arg.startsWith(flag)).map((arg) => arg.slice(flag.length));
  }
  return [...command.text.matchAll(new RegExp(`(?:^|\\s)${flag}(.*?)(?=\\s--|$)`, "g"))].flatMap(
    (match) => (match[1] === undefined ? [] : [match[1]]),
  );
}

export function processCommandHasFlag(
  command: { argv: string[] | null; text: string },
  name: "remote-debugging-port" | "user-data-dir",
  value: string,
): boolean {
  // macOS ps flattens argv; a sibling path or a duplicate flag is not ownership proof.
  const values = processCommandFlagValues(command, name);
  return values.length === 1 && values[0] === value;
}

function parseLinuxTcpListenInodesForPort(table: string, port: number): Set<string> {
  const expectedPort = port.toString(16).toUpperCase().padStart(4, "0");
  const inodes = new Set<string>();
  for (const line of table.split(/\r?\n/).slice(1)) {
    const fields = line.trim().split(/\s+/);
    const localAddress = fields[1] ?? "";
    const state = fields[3] ?? "";
    const inode = fields[9] ?? "";
    const localPort = localAddress.split(":").at(-1)?.toUpperCase();
    if (localPort === expectedPort && state === TCP_LISTEN_STATE_HEX && inode) {
      inodes.add(inode);
    }
  }
  return inodes;
}

async function readLinuxTcpListenInodesForPort(port: number): Promise<Set<string>> {
  const inodes = new Set<string>();
  const tables = await Promise.all(
    ["/proc/net/tcp", "/proc/net/tcp6"].map(async (tablePath) => {
      try {
        return await fs.readFile(tablePath, "utf8");
      } catch {
        // Missing proc tables mean this platform cannot prove listener ownership.
        return null;
      }
    }),
  );
  for (const table of tables) {
    if (table === null) {
      continue;
    }
    for (const inode of parseLinuxTcpListenInodesForPort(table, port)) {
      inodes.add(inode);
    }
  }
  return inodes;
}

async function linuxPidOwnsAnySocketInode(pid: number, inodes: Set<string>): Promise<boolean> {
  if (inodes.size === 0) {
    return false;
  }
  let descriptors: string[];
  try {
    descriptors = await fs.readdir(`/proc/${pid}/fd`);
  } catch {
    return false;
  }
  for (let index = 0; index < descriptors.length; index += PROC_FD_SCAN_CONCURRENCY) {
    const batch = descriptors.slice(index, index + PROC_FD_SCAN_CONCURRENCY);
    const targets = await Promise.all(
      batch.map(async (descriptor) => {
        try {
          return await fs.readlink(`/proc/${pid}/fd/${descriptor}`);
        } catch {
          return null;
        }
      }),
    );
    for (const target of targets) {
      if (!target) {
        continue;
      }
      const match = /^socket:\[(?<inode>\d+)\]$/.exec(target);
      if (match?.groups?.inode && inodes.has(match.groups.inode)) {
        return true;
      }
    }
    if (index + PROC_FD_SCAN_CONCURRENCY < descriptors.length) {
      await yieldToEventLoop();
    }
  }
  return false;
}

async function linuxPidListensOnPort(pid: number, port: number): Promise<boolean> {
  return await linuxPidOwnsAnySocketInode(pid, await readLinuxTcpListenInodesForPort(port));
}

async function lsofShowsPidListeningOnPort(pid: number, port: number): Promise<boolean> {
  try {
    const { stdout } = await runExec(
      "lsof",
      ["-nP", "-a", "-p", String(pid), `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"],
      {
        logOutput: false,
        timeoutMs: 1000,
        maxBuffer: 64 * 1024,
      },
    );
    return stdout.split(/\r?\n/).some((line) => line === `p${pid}`);
  } catch {
    return false;
  }
}

export async function pidListensOnPort(pid: number, port: number): Promise<boolean> {
  if (process.platform === "linux") {
    return await linuxPidListensOnPort(pid, port);
  }
  if (process.platform === "darwin") {
    return await lsofShowsPidListeningOnPort(pid, port);
  }
  return false;
}

export async function readPortListenerPids(
  port: number,
  options?: { headlessShellOnly?: boolean },
): Promise<number[]> {
  try {
    if (process.platform === "linux") {
      const inodes = await readLinuxTcpListenInodesForPort(port);
      if (inodes.size === 0) {
        return [];
      }
      const candidatePids = (await fs.readdir("/proc"))
        .filter((entry) => /^\d+$/.test(entry))
        .map(Number);
      const matched = await mapInBoundedBatches(
        candidatePids,
        PROC_SCAN_CONCURRENCY,
        async (pid) => {
          if (options?.headlessShellOnly) {
            const argv = await readLinuxProcessArgv(pid);
            if (!argv || !headlessShellExecutable({ argv, text: argv.join(" ") })) {
              return null;
            }
          }
          return (await linuxPidOwnsAnySocketInode(pid, inodes)) ? pid : null;
        },
      );
      return matched.filter((pid): pid is number => pid !== null);
    }
    if (process.platform === "darwin") {
      const { stdout } = await runExec("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], {
        logOutput: false,
        timeoutMs: 1000,
        maxBuffer: 64 * 1024,
      });
      return [...new Set([...stdout.matchAll(/^p(\d+)$/gm)].map((match) => Number(match[1])))];
    }
  } catch {
    // Discovery failure never proves absence; callers must still probe the port.
  }
  return [];
}

export function isHeadlessShellExecutable(executable: string): boolean {
  return /(?:^|[\\/])(?:chrome-headless-shell|headless_shell)(?:\.exe)?$/i.test(executable);
}

function headlessShellExecutable(command: { argv: string[] | null; text: string }): string | null {
  // Managed launch arguments are flags; preserve spaces in macOS executable paths.
  const executable = command.argv?.[0] ?? command.text.split(/\s--/, 1)[0] ?? "";
  return isHeadlessShellExecutable(executable) ? executable : null;
}

async function readHeadlessShellProfilePids(userDataDir: string): Promise<number[] | null> {
  const pids: number[] = [];
  const addProfileOwner = (pid: number, command: { argv: string[] | null; text: string }) => {
    if (
      headlessShellExecutable(command) &&
      // Ambiguous duplicate flags cannot prove ownership, but must preserve data.
      processCommandFlagValues(command, "user-data-dir").includes(userDataDir) &&
      isPidAlive(pid)
    ) {
      pids.push(pid);
    }
  };
  try {
    if (process.platform === "linux") {
      const candidatePids = (await fs.readdir("/proc"))
        .filter((entry) => /^\d+$/.test(entry))
        .map(Number);
      const scanned = await mapInBoundedBatches(
        candidatePids,
        PROC_SCAN_CONCURRENCY,
        async (pid) => ({ pid, argv: await readLinuxProcessArgv(pid) }),
      );
      for (const { pid, argv } of scanned) {
        if (argv) {
          addProfileOwner(pid, { argv, text: argv.join(" ") });
        }
      }
    } else if (process.platform === "darwin") {
      const { stdout } = await runExec("ps", ["-axww", "-o", "pid=,command="], {
        logOutput: false,
        timeoutMs: 1000,
        // Match the browser MCP census budget for a host-wide argument listing.
        maxBuffer: 4 * 1024 * 1024,
      });
      for (const line of stdout.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line);
        if (match?.[1] && match[2] !== undefined) {
          addProfileOwner(Number(match[1]), { argv: null, text: match[2] });
        }
      }
    }
  } catch {
    return null;
  }
  return pids;
}

export async function headlessShellProfileInUseReason(
  userDataDir: string,
): Promise<string | undefined> {
  const pids = await readHeadlessShellProfilePids(userDataDir);
  if (pids === null) {
    return "Headless shell profile ownership could not be verified";
  }
  return pids.length > 0 ? "A headless shell process still uses the profile data" : undefined;
}

export type ManagedChromeProcessIdentity = {
  pid: number;
  startTime: number;
  commandLine: string;
};

export function sameManagedChromeIdentity(
  a: ManagedChromeProcessIdentity,
  b: ManagedChromeProcessIdentity,
): boolean {
  return a.pid === b.pid && a.commandLine === b.commandLine && a.startTime === b.startTime;
}

export async function readOwnedManagedChromeIdentity(params: {
  pid: number;
  exe: BrowserExecutable;
  profile: ResolvedBrowserProfile;
  userDataDir: string;
  headlessShellOnly?: boolean;
}): Promise<ManagedChromeProcessIdentity | null> {
  if (!isPidAlive(params.pid) || !(await pidListensOnPort(params.pid, params.profile.cdpPort))) {
    return null;
  }
  const command = await readManagedProcessCommandLine(params.pid);
  if (
    !command ||
    (params.headlessShellOnly && !headlessShellExecutable(command)) ||
    !(
      isChromeExecutableFamilyMatch(command.argv?.[0] ?? command.text, params.exe) &&
      processCommandHasFlag(command, "remote-debugging-port", String(params.profile.cdpPort)) &&
      processCommandHasFlag(command, "user-data-dir", params.userDataDir)
    )
  ) {
    return null;
  }
  return {
    pid: params.pid,
    startTime: command.startTime,
    commandLine: command.text,
  };
}

/** A live shell remains owned even when launch discovery changes or its cache is removed. */
export async function readOwnedManagedHeadlessShell(params: {
  pid: number;
  profile: ResolvedBrowserProfile;
  userDataDir: string;
}): Promise<{ exe: BrowserExecutable; identity: ManagedChromeProcessIdentity } | null> {
  const command = await readManagedProcessCommandLine(params.pid);
  const executable = command && headlessShellExecutable(command);
  if (!executable) {
    return null;
  }
  const exe: BrowserExecutable = { kind: "chromium", path: executable };
  const identity = await readOwnedManagedChromeIdentity({
    ...params,
    exe,
    headlessShellOnly: true,
  });
  return identity ? { exe, identity } : null;
}
