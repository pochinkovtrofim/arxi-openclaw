/**
 * Private temporary file helper for tool output spillover.
 *
 * Creates owner-only log files without reusing predictable names.
 */
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, open, realpath, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { finished } from "node:stream/promises";
import type { SandboxFsBridge } from "../../sandbox/fs-bridge.types.js";
import { getSandboxInputStager } from "../../sandbox/input-staging.js";

export type SpillOwner = { agentId: string; sessionKey: string };

const MAX_OWN_SPILL_FILES = 64;
const MAX_OWN_SPILL_BYTES = 32 * 1024 * 1024;

// Process-local exact paths only: restart or cap eviction makes old notices unreadable.
const ownSpillFiles = new Map<string, Map<string, number>>();

function ownerSpillBytes(files: Map<string, number>): number {
  let total = 0;
  for (const size of files.values()) {
    total += size;
  }
  return total;
}

function enforceOwnerSpillCaps(files: Map<string, number>, protectedPath: string): string[] {
  const evicted: string[] = [];
  for (const candidate of files.keys()) {
    if (files.size <= MAX_OWN_SPILL_FILES && ownerSpillBytes(files) <= MAX_OWN_SPILL_BYTES) {
      break;
    }
    if (candidate === protectedPath && files.size === 1) {
      break;
    }
    if (candidate === protectedPath) {
      continue;
    }
    files.delete(candidate);
    evicted.push(candidate);
  }
  return evicted;
}

export async function recordOwnSpillFile(
  owner: SpillOwner,
  filePath: string,
  bytes = 0,
): Promise<void> {
  const resolved = await realpath(filePath);
  const safeBytes = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
  const key = JSON.stringify([owner.agentId, owner.sessionKey]);
  const files = ownSpillFiles.get(key) ?? new Map<string, number>();
  files.delete(resolved);
  files.set(resolved, safeBytes);
  const evicted = enforceOwnerSpillCaps(files, resolved);
  // Registration, not reads, refreshes owner recency.
  ownSpillFiles.delete(key);
  ownSpillFiles.set(key, files);
  if (ownSpillFiles.size > 256) {
    ownSpillFiles.delete(ownSpillFiles.keys().next().value!);
  }
  if (evicted.length > 0) {
    await Promise.all(evicted.map((oldPath) => unlink(oldPath).catch(() => undefined)));
  }
}

export async function resolveOwnSpillFile(
  owner: SpillOwner,
  filePath: string,
): Promise<string | undefined> {
  try {
    const resolved = await realpath(filePath);
    if (!ownSpillFiles.get(JSON.stringify([owner.agentId, owner.sessionKey]))?.has(resolved)) {
      return undefined;
    }
    const stat = await lstat(resolved);
    // A same-uid local process can still swap between this check and open.
    return stat.isFile() && (typeof process.getuid !== "function" || stat.uid === process.getuid())
      ? resolved
      : undefined;
  } catch {
    return undefined;
  }
}

export type PrivateTempFileOptions = {
  sandbox?: { root?: string; bridge?: SandboxFsBridge };
  assertCurrent?: () => void;
  signal?: AbortSignal;
  owner?: SpillOwner;
};

export async function writePrivateTempFile(
  prefix: string,
  content: string,
  options?: PrivateTempFileOptions,
): Promise<string> {
  options?.assertCurrent?.();
  if (options?.sandbox) {
    const { root, bridge } = options.sandbox;
    if (!root || !bridge) {
      throw new Error("Sandbox output context is unavailable");
    }
    const stageInput = getSandboxInputStager(bridge);
    if (!stageInput) {
      throw new Error("Sandbox does not support private output staging");
    }
    return stageInput({
      prefix,
      content,
      signal: options.signal,
      assertCurrent: () => options.assertCurrent?.(),
    });
  }
  const { capturePathRemovalGuardAsync, removePathWithinRoot } =
    await import("../../../infra/fs-safe-remove.js");
  const filePath = createPrivateTempFilePath(prefix);
  const assertRoot = await capturePathRemovalGuardAsync(tmpdir());
  if (!assertRoot) {
    throw new Error("Private output directory is unavailable");
  }
  // An unsuccessful exclusive open never grants custody of an existing path.
  const file = await open(filePath, "wx", 0o600);
  let assertFile: (() => void) | undefined;
  const cleanup = async () => {
    if (!assertFile) {
      return;
    }
    await removePathWithinRoot({
      rootDir: tmpdir(),
      relativePath: basename(filePath),
      assertBeforeMutation: () => {
        assertRoot();
        assertFile?.();
      },
    });
  };
  try {
    assertFile = await capturePathRemovalGuardAsync(filePath);
    if (!assertFile) {
      throw new Error("Private output disappeared during creation");
    }
    if (options?.owner) {
      await recordOwnSpillFile(options.owner, filePath, Buffer.byteLength(content, "utf8"));
    }
    await file.writeFile(content);
    await file.close();
  } catch (error) {
    // Preserve the operation's error even if best-effort removal also fails.
    await file.close().catch(() => undefined);
    await cleanup().catch(() => undefined);
    throw error;
  }
  options?.assertCurrent?.();
  return filePath;
}

/** Streamed private temp file: the same location and retention as writePrivateTempFile. */
export type PrivateTempFileStream = {
  readonly path: string;
  /** Bytes written; never more than the stream's maxBytes. */
  readonly bytes: number;
  /** Later writes were discarded at maxBytes. */
  readonly limitReached: boolean;
  write: (text: string) => void;
  /** Resolves true when every accepted byte is on disk. */
  close: () => Promise<boolean>;
  remove: () => Promise<void>;
};

/** Host-only: opens one owner-only temp file for ordered appends up to maxBytes. */
export function openPrivateTempFileStream(
  prefix: string,
  maxBytes: number,
  options?: { owner?: SpillOwner },
): PrivateTempFileStream {
  const path = createPrivateTempFilePath(prefix);
  // An exclusive open never grants custody of an existing path.
  const stream = createWriteStream(path, { flags: "wx", mode: 0o600 });
  const { promise: registered, resolve: resolveRegistered } = Promise.withResolvers<boolean>();
  let bytes = 0;
  stream.once("open", () => {
    if (!options?.owner) {
      resolveRegistered(true);
      return;
    }
    void recordOwnSpillFile(options.owner, path, 0).then(
      () => resolveRegistered(true),
      () => resolveRegistered(false),
    );
  });
  stream.once("error", () => resolveRegistered(false));
  const done = Promise.all([
    finished(stream).then(
      () => true,
      () => false,
    ),
    registered,
  ]).then(async ([written, admitted]) => {
    if (written && admitted && options?.owner && bytes > 0) {
      await recordOwnSpillFile(options.owner, path, bytes).catch(() => undefined);
    }
    return written && admitted;
  });
  let limitReached = false;
  return {
    path,
    get bytes() {
      return bytes;
    },
    get limitReached() {
      return limitReached;
    },
    write(text) {
      if (limitReached || stream.writableEnded || stream.destroyed) {
        return;
      }
      let data = Buffer.from(text);
      if (bytes + data.length > maxBytes) {
        data = data.subarray(0, maxBytes - bytes);
        limitReached = true;
      }
      bytes += data.length;
      stream.write(data);
    },
    close() {
      stream.end();
      return done;
    },
    async remove() {
      stream.end();
      await done;
      await unlink(path).catch(() => undefined);
    },
  };
}

function createPrivateTempFilePath(prefix: string): string {
  const id = randomBytes(8).toString("hex");
  return join(tmpdir(), `${prefix}-${id}.log`);
}
