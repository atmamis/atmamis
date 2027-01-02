/**
 * Event-driven (`fs.watch` + async `fs/promises.stat`) quota-auth stamp memoizer
 * and stamp-keyed parsed auth-file cache.
 *
 * Eliminates repeated synchronous `statSync` / `openSync` / `readSync` / `JSON.parse`
 * main-thread stalls across Antigravity (4 paths), Pi, and Codex auth metadata probes
 * while preserving immediate change invalidation via directory watchers and TTL refresh.
 */

import { statSync, watch, type FSWatcher, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";

/** Async background re-verification TTL (1.5s) as a safety net alongside `fs.watch`. */
export const USAGE_AUTH_WATCH_TTL_MS = 1_500;

/** Bound for parsed small-JSON auth cache entries so memory stays negligible. */
const MAX_AUTH_PARSE_CACHE_ENTRIES = 24;

export interface FileStampRecord {
  stamp: string;
  mtimeMs: number;
  changedMs: number;
}

/** Formats an allocation-minimal file stamp from a `fs.Stats` object (`dev:ino:ctime:mtime:size`). */
export function formatStatsStamp(filePath: string, st: Stats | undefined): FileStampRecord {
  if (st?.isFile()) {
    return {
      stamp: `${filePath}\0${st.dev}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`,
      mtimeMs: st.mtimeMs,
      changedMs: st.ctimeMs,
    };
  }
  return { stamp: `${filePath}\0-`, mtimeMs: 0, changedMs: 0 };
}

/** Reads a single file's synchronous metadata stamp without `JSON.stringify` overhead. */
export function readFileStampSync(filePath: string): FileStampRecord {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    return formatStatsStamp(filePath, st);
  } catch {
    return { stamp: `${filePath}\0!`, mtimeMs: 0, changedMs: 0 };
  }
}

/** Reads multiple files' combined stamp asynchronously via `fs/promises.stat`. */
async function readMultiFileStampAsync(paths: readonly string[]): Promise<string> {
  const parts = await Promise.all(
    paths.map(async (p) => {
      try {
        const st = await stat(p);
        return st.isFile() ? `${p}:${st.dev}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}` : `${p}:-`;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        return code === "ENOENT" || code === "ENOTDIR" ? `${p}:-` : `${p}:!`;
      }
    }),
  );
  return parts.join("|");
}

function readMultiFileStampSync(paths: readonly string[]): string {
  const parts: string[] = new Array(paths.length);
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i]!;
    try {
      const st = statSync(p, { throwIfNoEntry: false });
      parts[i] = st?.isFile() ? `${p}:${st.dev}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}` : `${p}:-`;
    } catch {
      parts[i] = `${p}:!`;
    }
  }
  return parts.join("|");
}

/**
 * Watches a fixed set of auth file paths via unref'd `fs.watch` on their parent directories
 * plus a `1.5s` async `fs/promises.stat` refresh floor.
 *
 * - First read (or path-set switch, e.g. `HOME`/`CODEX_HOME` env change, or explicit `force`)
 *   synchronously seeds the stamp once so initial discovery is immediately authoritative.
 * - Warm calls within `ttlMs` when no watch event has dirtied the group return in O(1) with
 *   **0 synchronous filesystem syscalls**.
 * - After `ttlMs` or any `fs.watch` event, triggers a single non-blocking async `stat()` refresh
 *   and invokes `onChange` whenever the combined stamp changes.
 */
export class WatchedAuthStampGroup {
  private readonly ttlMs: number;
  private readonly onChange?: () => void;
  private pathKey = "";
  private paths: readonly string[] = [];
  private stamp: string | undefined;
  private checkedAt = 0;
  private dirty = false;
  private refreshing = false;
  private watchers: FSWatcher[] = [];

  constructor(opts?: { ttlMs?: number; onChange?: () => void }) {
    this.ttlMs = Math.max(100, Math.floor(opts?.ttlMs ?? USAGE_AUTH_WATCH_TTL_MS));
    this.onChange = opts?.onChange;
  }

  /** Returns the current memoized stamp with 0 sync syscalls on warm hits. */
  get(paths: readonly string[], opts?: { forceSync?: boolean; nowMs?: number }): string {
    return this.getByKey(paths.join("\0"), () => paths, opts);
  }

  /** Allocation-free O(1) warm-hit variant keyed by a precomputed path-set identifier (0 join/array allocs). */
  getByKey(key: string, resolvePaths: () => readonly string[], opts?: { forceSync?: boolean; nowMs?: number }): string {
    const nowMs = opts?.nowMs ?? Date.now();
    if (
      key === this.pathKey &&
      !opts?.forceSync &&
      this.stamp !== undefined &&
      !this.dirty &&
      nowMs - this.checkedAt < this.ttlMs
    ) {
      return this.stamp;
    }

    if (key !== this.pathKey) {
      const paths = resolvePaths();
      this.closeWatchers();
      this.pathKey = key;
      this.paths = [...paths];
      this.stamp = undefined;
      this.dirty = false;
      this.checkedAt = 0;
      this.attachWatchers(paths);
    }

    if (opts?.forceSync || this.stamp === undefined) {
      const next = readMultiFileStampSync(this.paths);
      const changed = this.stamp !== undefined && next !== this.stamp;
      this.stamp = next;
      this.checkedAt = nowMs;
      this.dirty = false;
      if (changed) this.onChange?.();
      return next;
    }

    if (this.dirty || nowMs - this.checkedAt >= this.ttlMs) {
      this.triggerAsyncRefresh(key);
    }
    return this.stamp;
  }

  /** Marks cached stamp stale so the next read refreshes immediately or asynchronously. */
  invalidate(opts?: { dropStamp?: boolean }): void {
    this.dirty = true;
    this.checkedAt = 0;
    if (opts?.dropStamp) this.stamp = undefined;
  }

  /** Closes all active watchers and clears cached state (for test cleanup / shutdown). */
  reset(): void {
    this.closeWatchers();
    this.pathKey = "";
    this.paths = [];
    this.stamp = undefined;
    this.checkedAt = 0;
    this.dirty = false;
    this.refreshing = false;
  }

  /** Returns true when at least one unref'd directory watcher is active. */
  get watcherCount(): number {
    return this.watchers.length;
  }

  private triggerAsyncRefresh(expectedKey: string): void {
    if (this.refreshing || expectedKey !== this.pathKey) return;
    this.refreshing = true;
    const targets = this.paths;
    void readMultiFileStampAsync(targets)
      .then((next) => {
        if (this.pathKey !== expectedKey) return;
        const prev = this.stamp;
        this.stamp = next;
        this.checkedAt = Date.now();
        this.dirty = false;
        if (prev !== undefined && next !== prev) {
          this.onChange?.();
        }
      })
      .catch(() => {
        /* keep last known stamp on transient async stat failure */
      })
      .finally(() => {
        this.refreshing = false;
      });
  }

  private attachWatchers(paths: readonly string[]): void {
    const dirs = new Set<string>();
    for (const p of paths) {
      const d = dirname(p);
      if (d) dirs.add(d);
    }
    for (const dir of dirs) {
      this.tryWatchDir(dir) || this.tryWatchDir(dirname(dir));
    }
  }

  private tryWatchDir(dir: string): boolean {
    if (!dir) return false;
    try {
      const watcher = watch(dir, { persistent: false }, () => {
        this.dirty = true;
        this.triggerAsyncRefresh(this.pathKey);
      });
      watcher.unref?.();
      watcher.on("error", () => {
        try { watcher.close(); } catch { /* ignore */ }
        this.watchers = this.watchers.filter((w) => w !== watcher);
      });
      this.watchers.push(watcher);
      return true;
    } catch {
      return false;
    }
  }

  private closeWatchers(): void {
    for (const w of this.watchers) {
      try { w.close(); } catch { /* ignore */ }
    }
    this.watchers = [];
  }
}

interface ParsedAuthCacheEntry<T> {
  stamp: string;
  value: T;
}

/**
 * Bounded stamp-validated cache for parsed local OAuth/credential metadata (`usageRead` hot path).
 * Avoids repeated synchronous `openSync` + `readSync` + `JSON.parse` when the backing file's
 * `(dev, ino, ctimeMs, mtimeMs, size)` is unchanged, while re-reading immediately on any mutation.
 */
export class StampValidatedAuthCache<T> {
  private readonly entries = new Map<string, ParsedAuthCacheEntry<T>>();

  getOrRead(filePath: string, readFn: (path: string) => T): T {
    const currentStamp = readFileStampSync(filePath).stamp;
    const hit = this.entries.get(filePath);
    if (hit && hit.stamp === currentStamp) {
      return hit.value;
    }
    const value = readFn(filePath);
    if (this.entries.has(filePath)) this.entries.delete(filePath);
    this.entries.set(filePath, { stamp: currentStamp, value });
    while (this.entries.size > MAX_AUTH_PARSE_CACHE_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}
