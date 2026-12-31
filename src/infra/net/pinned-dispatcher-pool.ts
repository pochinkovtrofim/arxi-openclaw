import { channel } from "node:diagnostics_channel";
import type { Dispatcher } from "undici";
import {
  getModelTransportContext,
  withModelTransportContext,
} from "../../llm/model-transport-context.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { resolveOutboundHttpFamily, withOutboundHttpFamily } from "./outbound-http-body-metrics.js";
import { closeDispatcher } from "./ssrf.js";

const PROVIDER_DISPATCHER_POOL_MAX_ENTRIES = 16;
const PROVIDER_DISPATCHER_POOL_IDLE_TTL_MS = 60_000;
const requestCreated = channel("undici:request:create");

export type PinnedDispatcherLease = {
  dispatcher: Dispatcher;
  reused: boolean;
  release: () => Promise<void>;
};

type PinnedDispatcherPoolEntry = {
  key: string;
  dispatcher: Dispatcher;
  activeLeases: number;
  createdAtMs: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  closePromise?: Promise<void>;
};

type PinnedDispatcherPoolOptions = {
  /** Entries kept for reuse; default 16. */
  maxEntries?: number;
  /** How long an unleased entry stays reusable; default 60 s. */
  idleTtlMs?: number;
  /** New requests stop reusing an entry this old; it drains and is replaced. */
  maxAgeMs?: number;
  /**
   * In-flight requests one entry may carry. A further request gets no lease and
   * uses a one-shot dispatcher, so a pooled request never queues behind a stream.
   */
  maxActiveLeases?: number;
  /**
   * Also reuse trusted env-proxy dispatchers. A proxy tunnel can have its own
   * lifetime, so an owner opting in sets maxAgeMs below it.
   */
  envProxyTunnels?: boolean;
};

/**
 * Bounded cache of reusable DNS-pinned (or opted-in env-proxy) dispatchers.
 *
 * Callers must perform fresh DNS and SSRF validation before every acquisition
 * and include the resulting origin, address set or proxy route, and connection
 * policy in the key.
 */
export class PinnedDispatcherPool {
  private readonly entries = new Map<string, PinnedDispatcherPoolEntry>();
  private readonly maxEntries: number;
  readonly idleTtlMs: number;
  readonly maxActiveLeases: number | undefined;
  readonly envProxyTunnels: boolean;
  private readonly maxAgeMs: number | undefined;
  private closed = false;

  constructor(options: PinnedDispatcherPoolOptions = {}) {
    this.maxEntries = options.maxEntries ?? PROVIDER_DISPATCHER_POOL_MAX_ENTRIES;
    this.idleTtlMs = options.idleTtlMs ?? PROVIDER_DISPATCHER_POOL_IDLE_TTL_MS;
    this.maxAgeMs = options.maxAgeMs;
    this.maxActiveLeases = options.maxActiveLeases;
    this.envProxyTunnels = options.envProxyTunnels === true;
  }

  acquire(params: {
    key: string;
    createDispatcher: () => Dispatcher;
  }): PinnedDispatcherLease | undefined {
    if (this.closed) {
      return undefined;
    }

    const existing = this.entries.get(params.key);
    if (
      existing &&
      this.maxAgeMs !== undefined &&
      Date.now() - existing.createdAtMs >= this.maxAgeMs
    ) {
      // Active leases keep their transport; only new requests move to the replacement.
      this.retireEntry(existing);
    } else if (existing) {
      if (this.maxActiveLeases !== undefined && existing.activeLeases >= this.maxActiveLeases) {
        return undefined;
      }
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = undefined;
      }
      existing.activeLeases += 1;
      this.entries.delete(existing.key);
      this.entries.set(existing.key, existing);
      return this.createLease(existing, true);
    }

    if (this.entries.size >= this.maxEntries) {
      const idleEntry = [...this.entries.values()].find((entry) => entry.activeLeases === 0);
      if (idleEntry) {
        this.retireEntry(idleEntry);
      }
    }
    if (this.entries.size >= this.maxEntries) {
      // Never evict a live stream merely to satisfy the reusable-cache cap.
      return undefined;
    }

    const dispatcher = params.createDispatcher();
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    dispatcher.dispatch = (options, handler) => {
      const family = resolveOutboundHttpFamily();
      const transport = requestCreated.hasSubscribers ? getModelTransportContext() : undefined;
      const identity = transport && {
        requestId: transport.requestId,
        runId: transport.runId,
        sessionKey: transport.sessionKey,
      };
      const send = () => withOutboundHttpFamily(family, () => dispatch(options, handler));
      return runInDetachedAsyncContext(() =>
        identity ? withModelTransportContext(identity, send) : send(),
      );
    };
    const entry: PinnedDispatcherPoolEntry = {
      key: params.key,
      dispatcher,
      activeLeases: 1,
      createdAtMs: Date.now(),
    };
    this.entries.set(entry.key, entry);
    return this.createLease(entry, false);
  }

  /**
   * Moves every new request to fresh connections, for when the peer behind
   * pooled idle sockets may have been replaced. Active leases keep their transport.
   */
  retireAll(): void {
    for (const entry of this.entries.values()) {
      this.retireEntry(entry);
    }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(
      entries.map((entry) => {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
        return this.startClose(entry);
      }),
    );
  }

  private createLease(entry: PinnedDispatcherPoolEntry, reused: boolean): PinnedDispatcherLease {
    let released = false;
    return {
      dispatcher: entry.dispatcher,
      reused,
      release: async () => {
        if (released) {
          return;
        }
        released = true;
        entry.activeLeases -= 1;
        if (entry.activeLeases > 0) {
          return;
        }
        if (this.closed || this.entries.get(entry.key) !== entry) {
          await this.startClose(entry);
          return;
        }
        entry.idleTimer = runInDetachedAsyncContext(() =>
          setTimeout(() => this.retireEntry(entry), this.idleTtlMs),
        ).unref();
      },
    };
  }

  private retireEntry(entry: PinnedDispatcherPoolEntry): void {
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
    if (entry.activeLeases === 0) {
      void this.startClose(entry);
    }
  }

  private startClose(entry: PinnedDispatcherPoolEntry): Promise<void> {
    entry.closePromise ??= runInDetachedAsyncContext(() => closeDispatcher(entry.dispatcher));
    return entry.closePromise;
  }
}

/**
 * Caller-owned pool that reuses one trusted env-proxy tunnel per origin across its
 * own guarded fetches. Pass it only on those fetches and close it with its owner.
 */
export function createEnvProxyTunnelPool(options: {
  maxEntries: number;
  idleTtlMs: number;
  maxAgeMs: number;
  maxActiveLeases: number;
}): PinnedDispatcherPool {
  return new PinnedDispatcherPool({ ...options, envProxyTunnels: true });
}
