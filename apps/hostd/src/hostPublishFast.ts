import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { readSwarmMembersAsync } from "./antigravityWorkerIdentity.ts";
import type { EventsPageResult } from "./unifloEventsResilience.ts";
import { HistoryPageCoalescer, historyCursorKey } from "./unifloHistoryCoalesce.ts";

/** TTL (ms) between async background revalidations of local Antigravity `swarm/members.json`. */
export const SWARM_MEMBERS_ASYNC_TTL_MS = 2_500;
/** Bounded LRU capacity for cached Antigravity swarm member rosters. */
export const SWARM_MEMBERS_ASYNC_CACHE_MAX = 64;
/** Total estimated heap byte cap for Uniflo's live head `eventsCache` (keeps >= 1 newest entry). */
export const UNIFLO_EVENTS_CACHE_MAX_BYTES = 16 * 1024 * 1024;
/** Total estimated heap byte cap for immutable `before`-cursor history pages (keeps >= 1 newest entry). */
export const UNIFLO_HISTORY_CACHE_MAX_BYTES = 16 * 1024 * 1024;

const PER_EVENT_OVERHEAD_BYTES = 256;
const INPUT_ESTIMATE_MAX_DEPTH = 4;
const INPUT_ESTIMATE_MAX_KEYS = 32;
const INPUT_ESTIMATE_MAX_ARRAY = 32;

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Precomputable loopback check so hot loops never allocate `new URL(base)` per agent/RPC. */
export function isLoopbackBaseUrl(base: string): boolean {
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(base).hostname);
  } catch {
    return false;
  }
}

/** Pure graph walk counting verified `/swarm` workers & active workers from an already-loaded roster. */
export function countSwarmWorkersFromMembers(
  parentKey: string,
  members: ReadonlyMap<string, string>,
  childByParent: ReadonlyMap<string, ReadonlyMap<string, "idle" | "work">>,
): [number, number] {
  if (members.size === 0) return [0, 0];
  const seen = new Set<string>([parentKey]);
  let swarmTotal = 0;
  let swarmWorking = 0;
  for (const key of seen) {
    const kids = childByParent.get(key);
    if (!kids) continue;
    for (const [childKey, status] of kids) {
      if (seen.has(childKey)) continue;
      seen.add(childKey);
      if (members.has(childKey)) {
        swarmTotal += 1;
        if (status === "work") swarmWorking += 1;
      }
    }
  }
  return [swarmTotal, swarmWorking];
}

function membersSignature(members: ReadonlyMap<string, string> | null): string {
  if (!members) return "none";
  if (members.size === 0) return "empty";
  return [...members.keys()].sort().join(",");
}

interface SwarmMembersCacheEntry {
  at: number;
  members: Map<string, string> | null;
  sig: string;
}

/**
 * Non-blocking stale-while-revalidate cache for Antigravity `swarm/members.json` counts.
 * Guarantees 0 synchronous FS syscalls during `collect()` / `uniflo.enrich()` while keeping
 * worker counters fresh via single-flight async reads.
 */
export class AntigravitySwarmCountAsyncCache {
  private readonly cache = new Map<string, SwarmMembersCacheEntry>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly loadMembers: (
    parentKey: string,
    source: string | undefined,
  ) => Promise<{ localVerified: boolean; workers: Map<string, string> }>;

  constructor(opts?: {
    ttlMs?: number;
    maxEntries?: number;
    loadMembers?: (
      parentKey: string,
      source: string | undefined,
    ) => Promise<{ localVerified: boolean; workers: Map<string, string> }>;
  }) {
    this.ttlMs = Math.max(50, opts?.ttlMs ?? SWARM_MEMBERS_ASYNC_TTL_MS);
    this.maxEntries = Math.max(1, opts?.maxEntries ?? SWARM_MEMBERS_ASYNC_CACHE_MAX);
    this.loadMembers = opts?.loadMembers ?? ((parentKey, source) => readSwarmMembersAsync(parentKey, source));
  }

  /**
   * Pure in-memory read for hot `enrich()` loops. Schedules a single-flight async refresh
   * whenever missing or stale and invokes `onChange()` only when the worker set changes.
   */
  peekAndRefresh(
    parentKey: string,
    parentSource: string | undefined,
    childByParent: ReadonlyMap<string, ReadonlyMap<string, "idle" | "work">>,
    onChange?: () => void,
    nowMs = Date.now(),
  ): [number, number] | undefined {
    if (!parentSource || !parentKey.startsWith("antigravity:") || !childByParent.has(parentKey)) return undefined;
    const cacheKey = `${parentKey}\0${parentSource}`;
    const cached = this.cache.get(cacheKey);
    if (!cached || nowMs - cached.at >= this.ttlMs) {
      if (!this.inflight.has(cacheKey)) {
        const job = this.loadMembers(parentKey, parentSource)
          .then((res) => {
            const members = res.localVerified ? res.workers : null;
            const sig = membersSignature(members);
            const prev = this.cache.get(cacheKey);
            const changed = !prev ? members !== null : prev.sig !== sig;
            this.cache.delete(cacheKey);
            this.cache.set(cacheKey, { at: Date.now(), members, sig });
            while (this.cache.size > this.maxEntries) {
              const oldest = this.cache.keys().next().value;
              if (oldest === undefined) break;
              this.cache.delete(oldest);
            }
            if (changed) onChange?.();
          })
          .catch(() => {
            const prev = this.cache.get(cacheKey);
            this.cache.delete(cacheKey);
            this.cache.set(cacheKey, { at: Date.now(), members: prev?.members ?? null, sig: prev?.sig ?? "none" });
          })
          .finally(() => {
            if (this.inflight.get(cacheKey) === job) this.inflight.delete(cacheKey);
          });
        this.inflight.set(cacheKey, job);
      }
    }
    if (!cached?.members) return undefined;
    return countSwarmWorkersFromMembers(parentKey, cached.members, childByParent);
  }

  /** Test/benchmark helper awaiting any currently queued background member refreshes. */
  async flushInflight(): Promise<void> {
    if (this.inflight.size === 0) return;
    await Promise.allSettled([...this.inflight.values()]);
  }

  clear(): void {
    this.cache.clear();
    this.inflight.clear();
  }
}

// ---------------------------------------------------------------------------
// Fast Structural Agent Differ & Single-Pass Wire Frame Serializer
// ---------------------------------------------------------------------------

function hasCustomToJson(val: object): boolean {
  return typeof (val as { toJSON?: unknown }).toJSON === "function";
}

function jsonPrimitiveEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") {
    return !Number.isFinite(a) && !Number.isFinite(b);
  }
  return false;
}

/**
 * Exact JSON-equivalence comparator matching `JSON.stringify(x, (k, v) => k === "updatedAt" ? 0 : v)`
 * without allocating strings or invoking a V8 JS replacer callback.
 */
function deepJsonEqualIgnoringUpdatedAt(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return jsonPrimitiveEqual(a, b);
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      const av = a[i] === undefined ? null : a[i];
      const bv = b[i] === undefined ? null : b[i];
      if (!deepJsonEqualIgnoringUpdatedAt(av, bv)) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  if (hasCustomToJson(a) || hasCustomToJson(b)) return false;

  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  let definedA = 0;
  for (const k in recA) {
    if (!Object.prototype.hasOwnProperty.call(recA, k)) continue;
    const av = recA[k];
    if (av === undefined || typeof av === "function" || typeof av === "symbol") continue;
    definedA += 1;
    if (k === "updatedAt") {
      const bv = recB[k];
      if (bv === undefined || typeof bv === "function" || typeof bv === "symbol") return false;
      continue;
    }
    const bv = recB[k];
    if (bv === undefined || typeof bv === "function" || typeof bv === "symbol") return false;
    if (!deepJsonEqualIgnoringUpdatedAt(av, bv)) return false;
  }
  let definedB = 0;
  for (const k in recB) {
    if (!Object.prototype.hasOwnProperty.call(recB, k)) continue;
    const bv = recB[k];
    if (bv === undefined || typeof bv === "function" || typeof bv === "symbol") continue;
    definedB += 1;
  }
  return definedA === definedB;
}

/** Public helper comparing two `Agent` snapshots ignoring `updatedAt` churn with zero allocations. */
export function agentFieldsEqualIgnoringUpdatedAt(a: Agent, b: Agent): boolean {
  return deepJsonEqualIgnoringUpdatedAt(a, b);
}

interface CachedAgentEntry {
  agent: Agent;
  wireJson: string;
  wireUpdatedAt: number | undefined;
}

/**
 * Per-key structural differ + cached wire JSON fragment assembler for `agents` snapshots.
 *
 * Replaces `WeakMap<Agent, string>` (which missed 100% when `collectSnapshot()` created fresh
 * `{ ...a }` objects) and eliminates BOTH the slow JS replacer callback and double `JSON.stringify`
 * between `snapshotJSON` and `sendJSON`.
 */
export class FastAgentSnapshotDiffer {
  private bySlot = new Map<string, CachedAgentEntry>();
  private lastSlots: string[] = [];
  private initialized = false;

  private evaluate(agents: readonly Agent[], buildFrame: boolean): { changed: boolean; frameJson: string | null } {
    const n = agents.length;
    let changed = !this.initialized || n !== this.lastSlots.length;
    const seenKeys = new Set<string>();
    const nextSlots = new Array<string>(n);
    const matchedEntries = new Array<CachedAgentEntry | null>(n);

    for (let i = 0; i < n; i += 1) {
      const a = agents[i]!;
      const slot = seenKeys.has(a.key) ? `${a.key}\0#${i}` : a.key;
      seenKeys.add(slot);
      nextSlots[i] = slot;
      if (!changed && this.lastSlots[i] !== slot) changed = true;
      const prev = this.bySlot.get(slot);
      if (prev && agentFieldsEqualIgnoringUpdatedAt(prev.agent, a)) {
        matchedEntries[i] = prev;
      } else {
        matchedEntries[i] = null;
        changed = true;
      }
    }

    if (!changed) return { changed: false, frameJson: null };

    const nextBySlot = new Map<string, CachedAgentEntry>();
    const wireParts = buildFrame ? new Array<string>(n) : null;
    for (let i = 0; i < n; i += 1) {
      const a = agents[i]!;
      const slot = nextSlots[i]!;
      const reused = matchedEntries[i];
      let wireJson: string;
      if (reused && reused.wireUpdatedAt === a.updatedAt && reused.wireJson.length > 0) {
        wireJson = reused.wireJson;
      } else if (buildFrame) {
        wireJson = JSON.stringify(a);
      } else {
        wireJson = "";
      }
      nextBySlot.set(slot, { agent: a, wireJson, wireUpdatedAt: a.updatedAt });
      if (wireParts) wireParts[i] = wireJson;
    }

    this.bySlot = nextBySlot;
    this.lastSlots = nextSlots;
    this.initialized = true;
    return {
      changed: true,
      frameJson: wireParts ? `{"type":"agents","agents":[${wireParts.join(",")}]}` : null,
    };
  }

  hasChanged(agents: readonly Agent[]): boolean {
    return this.evaluate(agents, false).changed;
  }

  /**
   * Returns the complete serialized `{"type":"agents","agents":[...]}` wire frame when the roster
   * meaningfully changed (ignoring `updatedAt`-only churn), or `null` when unchanged.
   */
  diffAndBuildAgentsFrameJson(agents: readonly Agent[]): string | null {
    return this.evaluate(agents, true).frameJson;
  }

  reset(): void {
    this.bySlot.clear();
    this.lastSlots = [];
    this.initialized = false;
  }
}

// ---------------------------------------------------------------------------
// O(1) Live Root Session Index (eliminates 300-item `.filter()` per SSE frame)
// ---------------------------------------------------------------------------

export interface LiveRootSessionLike {
  key: string;
  updated_at: number;
}

/**
 * Maintains an index map over Uniflo's descending-`updated_at` root session array so
 * `applyLiveSession()` updates existing sessions in O(1) (zero array allocations) and inserts
 * new roots via binary search instead of allocating a 300-item `.filter()` copy on every SSE tick.
 */
export class LiveRootSessionIndex<T extends LiveRootSessionLike> {
  private indexByKey = new Map<string, number>();
  private tracked: T[] | null = null;

  sync(sessions: T[]): void {
    this.tracked = sessions;
    this.indexByKey.clear();
    for (let i = 0; i < sessions.length; i += 1) {
      this.indexByKey.set(sessions[i]!.key, i);
    }
  }

  private ensureSynced(sessions: T[]): void {
    if (this.tracked === sessions && this.indexByKey.size === sessions.length) return;
    this.sync(sessions);
  }

  remove(sessions: T[], key: string): boolean {
    this.ensureSynced(sessions);
    const idx = this.indexByKey.get(key);
    if (idx === undefined) return false;
    sessions.splice(idx, 1);
    this.indexByKey.delete(key);
    for (let i = idx; i < sessions.length; i += 1) {
      this.indexByKey.set(sessions[i]!.key, i);
    }
    return true;
  }

  upsert(
    sessions: T[],
    session: T,
    maxSessions = 300,
  ): { isNewRoot: boolean; prevSession: T | undefined; moved: boolean } {
    this.ensureSynced(sessions);
    let existingIdx = this.indexByKey.get(session.key);
    if (existingIdx !== undefined && sessions[existingIdx]?.key !== session.key) {
      this.sync(sessions);
      existingIdx = this.indexByKey.get(session.key);
    }

    if (existingIdx !== undefined) {
      const prevSession = sessions[existingIdx]!;
      const atExactSortedSlot =
        (existingIdx === 0 || sessions[existingIdx - 1]!.updated_at > session.updated_at) &&
        (existingIdx === sessions.length - 1 || session.updated_at >= sessions[existingIdx + 1]!.updated_at);
      if (atExactSortedSlot) {
        sessions[existingIdx] = session;
        return { isNewRoot: false, prevSession, moved: false };
      }

      if (existingIdx > 0 && sessions[existingIdx - 1]!.updated_at <= session.updated_at) {
        // Binary search `[0, existingIdx)` for first slot with `updated_at <= session.updated_at`.
        let lo = 0;
        let hi = existingIdx;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (sessions[mid]!.updated_at <= session.updated_at) hi = mid;
          else lo = mid + 1;
        }
        const target = lo;
        for (let j = existingIdx; j > target; j -= 1) {
          const shifted = sessions[j - 1]!;
          sessions[j] = shifted;
          this.indexByKey.set(shifted.key, j);
        }
        sessions[target] = session;
        this.indexByKey.set(session.key, target);
        return { isNewRoot: false, prevSession, moved: target !== existingIdx };
      }

      // Moved downward: binary search `(existingIdx, sessions.length)` for first `updated_at <= session.updated_at`.
      let lo = existingIdx + 1;
      let hi = sessions.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sessions[mid]!.updated_at <= session.updated_at) hi = mid;
        else lo = mid + 1;
      }
      const target = lo - 1;
      for (let j = existingIdx; j < target; j += 1) {
        const shifted = sessions[j + 1]!;
        sessions[j] = shifted;
        this.indexByKey.set(shifted.key, j);
      }
      sessions[target] = session;
      this.indexByKey.set(session.key, target);
      return { isNewRoot: false, prevSession, moved: target !== existingIdx };
    }

    // New root: binary search `[0, sessions.length)` for first slot with `updated_at <= session.updated_at`.
    let lo = 0;
    let hi = sessions.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sessions[mid]!.updated_at <= session.updated_at) hi = mid;
      else lo = mid + 1;
    }
    const target = lo;
    if (target >= maxSessions) {
      return { isNewRoot: true, prevSession: undefined, moved: false };
    }
    if (sessions.length >= maxSessions) {
      const evicted = sessions[maxSessions - 1]!;
      this.indexByKey.delete(evicted.key);
      for (let j = maxSessions - 1; j > target; j -= 1) {
        const shifted = sessions[j - 1]!;
        sessions[j] = shifted;
        this.indexByKey.set(shifted.key, j);
      }
      sessions[target] = session;
      this.indexByKey.set(session.key, target);
    } else {
      sessions.push(session);
      for (let j = sessions.length - 1; j > target; j -= 1) {
        const shifted = sessions[j - 1]!;
        sessions[j] = shifted;
        this.indexByKey.set(shifted.key, j);
      }
      sessions[target] = session;
      this.indexByKey.set(session.key, target);
    }
    return { isNewRoot: true, prevSession: undefined, moved: true };
  }
}

// ---------------------------------------------------------------------------
// Fast Byte Estimation & Byte-Budget LRU Eviction for Uniflo Events Caches
// ---------------------------------------------------------------------------

function estimateUnknownBytes(value: unknown, depth: number): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return value.length * 2;
  if (typeof value === "number" || typeof value === "boolean") return 8;
  if (depth >= INPUT_ESTIMATE_MAX_DEPTH || typeof value !== "object") return 32;
  if (Array.isArray(value)) {
    const cap = Math.min(value.length, INPUT_ESTIMATE_MAX_ARRAY);
    let total = 32;
    for (let i = 0; i < cap; i += 1) total += estimateUnknownBytes(value[i], depth + 1);
    if (value.length > cap) total = Math.round((total / Math.max(1, cap)) * value.length);
    return total;
  }
  const rec = value as Record<string, unknown>;
  let total = 48;
  let seen = 0;
  for (const k in rec) {
    if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
    total += k.length * 2 + estimateUnknownBytes(rec[k], depth + 1);
    seen += 1;
    if (seen >= INPUT_ESTIMATE_MAX_KEYS) break;
  }
  return total;
}

/** Estimates retained heap bytes for a cached `EventsPageResult` without `JSON.stringify`. */
export function estimateEventsPageBytes(page: { events: readonly ConvEvent[] }): number {
  let bytes = 128;
  const list = page.events;
  for (let i = 0; i < list.length; i += 1) {
    const ev = list[i] as ConvEvent & Record<string, unknown>;
    bytes += PER_EVENT_OVERHEAD_BYTES;
    if (typeof ev.text === "string") bytes += ev.text.length * 2;
    if (typeof ev.reasoning === "string") bytes += ev.reasoning.length * 2;
    if (typeof ev.summary === "string") bytes += ev.summary.length * 2;
    if (typeof ev.output === "string") bytes += ev.output.length * 2;
    if (ev.input !== undefined) bytes += estimateUnknownBytes(ev.input, 0);
  }
  return bytes;
}

export interface ByteTrackedEventsCacheEntry {
  at: number;
  limit: number;
  result: EventsPageResult;
  history?: { token: symbol; revision?: string };
  bytes?: number;
}

/**
 * Inserts `entry` into Uniflo's live `eventsCache` Map and enforces BOTH entry-count AND
 * heap-byte LRU limits while always retaining the single newest inserted entry.
 */
export function putByteBoundedEventsCache<T extends ByteTrackedEventsCacheEntry>(
  map: Map<string, T>,
  key: string,
  entry: T,
  currentTotalBytes: number,
  maxEntries: number,
  maxBytes = UNIFLO_EVENTS_CACHE_MAX_BYTES,
): number {
  let total = Math.max(0, currentTotalBytes);
  const existing = map.get(key);
  if (existing) {
    total = Math.max(0, total - (existing.bytes ?? 0));
    map.delete(key);
  }
  const bytes = entry.bytes ?? estimateEventsPageBytes(entry.result);
  entry.bytes = bytes;
  map.set(key, entry);
  total += bytes;

  while (map.size > maxEntries || (total > maxBytes && map.size > 1)) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = map.get(oldestKey);
    map.delete(oldestKey);
    total = Math.max(0, total - (oldest?.bytes ?? 0));
  }
  return total;
}

/** Removes all keys matching `prefix` from `eventsCache` and returns the updated byte sum. */
export function deleteByteBoundedEventsCachePrefix<T extends ByteTrackedEventsCacheEntry>(
  map: Map<string, T>,
  prefix: string,
  currentTotalBytes: number,
): number {
  let total = Math.max(0, currentTotalBytes);
  for (const k of [...map.keys()]) {
    if (!k.startsWith(prefix)) continue;
    const removed = map.get(k);
    map.delete(k);
    total = Math.max(0, total - (removed?.bytes ?? 0));
  }
  return total;
}

/**
 * Byte-budgeted wrapper around `HistoryPageCoalescer` capping immutable `before`-cursor page
 * cache retention to `maxBytes` (default 16 MiB) while preserving exact cursor coalescing semantics.
 */
export class BoundedHistoryPageCoalescer {
  private readonly inner: HistoryPageCoalescer;
  private readonly entryBytes = new Map<string, number>();
  private readonly maxBytes: number;
  private totalCachedBytes = 0;

  constructor(maxEntries: number, maxBytes = UNIFLO_HISTORY_CACHE_MAX_BYTES) {
    this.inner = new HistoryPageCoalescer(maxEntries);
    this.maxBytes = Math.max(1024, maxBytes);
  }

  get totalBytes(): number {
    return this.totalCachedBytes;
  }

  get entryCount(): number {
    return this.entryBytes.size;
  }

  getCached(sessionKey: string, before: string, requestedLimit: number): EventsPageResult | null {
    const hit = this.inner.getCached(sessionKey, before, requestedLimit);
    if (hit) {
      const k = historyCursorKey(sessionKey, before);
      const b = this.entryBytes.get(k);
      if (b !== undefined) {
        this.entryBytes.delete(k);
        this.entryBytes.set(k, b);
      }
    }
    return hit;
  }

  getInflight(sessionKey: string, before: string, requestedLimit: number): Promise<EventsPageResult> | null {
    return this.inner.getInflight(sessionKey, before, requestedLimit);
  }

  setInflight(sessionKey: string, before: string, limit: number, promise: Promise<EventsPageResult>): void {
    this.inner.setInflight(sessionKey, before, limit, promise);
  }

  isCurrentInflight(sessionKey: string, before: string, promise: Promise<EventsPageResult> | undefined): boolean {
    return this.inner.isCurrentInflight(sessionKey, before, promise);
  }

  clearInflight(sessionKey: string, before: string, promise: Promise<EventsPageResult>): void {
    this.inner.clearInflight(sessionKey, before, promise);
  }

  putCached(sessionKey: string, before: string, limit: number, result: EventsPageResult): void {
    this.inner.putCached(sessionKey, before, limit, result);
    const key = historyCursorKey(sessionKey, before);
    const prevBytes = this.entryBytes.get(key);
    if (prevBytes !== undefined) {
      this.totalCachedBytes = Math.max(0, this.totalCachedBytes - prevBytes);
      this.entryBytes.delete(key);
    }
    const bytes = estimateEventsPageBytes(result);
    this.entryBytes.set(key, bytes);
    this.totalCachedBytes += bytes;

    // Mirror eviction on the inner Map when total cached bytes exceed the byte budget.
    const innerCache = (this.inner as unknown as { cache: Map<string, unknown> }).cache;
    // Sync any count-based evictions done by inner.putCached first.
    for (const trackedKey of [...this.entryBytes.keys()]) {
      if (!innerCache.has(trackedKey)) {
        this.totalCachedBytes = Math.max(0, this.totalCachedBytes - (this.entryBytes.get(trackedKey) ?? 0));
        this.entryBytes.delete(trackedKey);
      }
    }
    while (this.totalCachedBytes > this.maxBytes && this.entryBytes.size > 1) {
      const oldestKey = this.entryBytes.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestBytes = this.entryBytes.get(oldestKey) ?? 0;
      this.entryBytes.delete(oldestKey);
      innerCache.delete(oldestKey);
      this.totalCachedBytes = Math.max(0, this.totalCachedBytes - oldestBytes);
    }
  }

  deleteForSession(sessionKey: string): void {
    this.inner.deleteForSession(sessionKey);
    const prefix = `${sessionKey}\0`;
    for (const k of [...this.entryBytes.keys()]) {
      if (!k.startsWith(prefix)) continue;
      this.totalCachedBytes = Math.max(0, this.totalCachedBytes - (this.entryBytes.get(k) ?? 0));
      this.entryBytes.delete(k);
    }
  }

  clear(): void {
    this.inner.clear();
    this.entryBytes.clear();
    this.totalCachedBytes = 0;
  }
}
