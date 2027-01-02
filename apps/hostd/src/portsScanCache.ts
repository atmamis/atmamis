/**
 * TTL-cached `ps` process-table snapshot and idle-agent listening-port scan cache.
 *
 * Keeps `ports.ts` under its strict line-count ratchet while eliminating repeated
 * `ps -axo` (~41 ms) and macOS `lsof -iTCP:LISTEN` (~60 ms) forks across coalesced
 * reads and idle periodic scans when no live agent PIDs or CWDs changed.
 */

import type { Agent, AgentListeningPort } from "@herdr-pocket/protocol";
import type { ProcessInfo } from "./processHelpers.ts";

/** Short shared TTL (2s) for full `ps -axo` process table snapshots across callers. */
export const PS_SNAPSHOT_TTL_MS = 2_000;

/** Idle-agent listening-port scan reuse window (15s -> >=75% fewer periodic `lsof`/`ps` forks). */
export const IDLE_PORT_SCAN_TTL_MS = 15_000;

interface ProcessTableCacheEntry {
  at: number;
  table: Map<number, ProcessInfo>;
}

const processTableCache = new Map<NodeJS.Platform, ProcessTableCacheEntry>();
const processTableInFlight = new Map<NodeJS.Platform, Promise<Map<number, ProcessInfo>>>();

function cloneProcessTable(src: ReadonlyMap<number, ProcessInfo>): Map<number, ProcessInfo> {
  const out = new Map<number, ProcessInfo>();
  for (const [pid, info] of src) out.set(pid, { ...info });
  return out;
}

/**
 * Returns a shared TTL-cached full process table (`ps -axo`) for `plat`, coalescing
 * concurrent callers into one subprocess fork. Returns `null` when bypassed or when
 * a requested `targetPid` is missing from the cached snapshot (so newly spawned PIDs
 * are never missed).
 */
export async function getSharedProcessTable(
  plat: NodeJS.Platform,
  fetchFresh: () => Promise<Map<number, ProcessInfo>>,
  opts?: { targetPid?: number; ttlMs?: number; nowMs?: number; bypassCache?: boolean },
): Promise<Map<number, ProcessInfo>> {
  const ttlMs = opts?.ttlMs ?? PS_SNAPSHOT_TTL_MS;
  const nowMs = opts?.nowMs ?? Date.now();
  if (!opts?.bypassCache && ttlMs > 0) {
    const cached = processTableCache.get(plat);
    if (cached && nowMs - cached.at < ttlMs) {
      if (!opts?.targetPid || cached.table.has(opts.targetPid)) {
        return cloneProcessTable(cached.table);
      }
    }
  }

  let pending = !opts?.bypassCache ? processTableInFlight.get(plat) : undefined;
  if (!pending) {
    pending = fetchFresh()
      .then((table) => {
        if (table.size > 0) {
          processTableCache.set(plat, { at: opts?.nowMs ?? Date.now(), table: cloneProcessTable(table) });
        }
        return table;
      })
      .finally(() => {
        if (processTableInFlight.get(plat) === pending) {
          processTableInFlight.delete(plat);
        }
      });
    if (!opts?.bypassCache) {
      processTableInFlight.set(plat, pending);
    }
  }
  return cloneProcessTable(await pending);
}

export function clearProcessTableCache(): void {
  processTableCache.clear();
  processTableInFlight.clear();
}

export interface PortTerminalSigInput {
  address: string;
  pid?: number;
  cwd?: string | null;
  tty?: string | null;
  foreground?: { pid?: number; cwd?: string | null } | null;
}

interface IdlePortScanCacheEntry {
  at: number;
  sig: string;
  result: Map<string, AgentListeningPort[]>;
}

let idlePortScanCache: IdlePortScanCacheEntry | null = null;

function clonePortScanResult(src: ReadonlyMap<string, AgentListeningPort[]>): Map<string, AgentListeningPort[]> {
  const out = new Map<string, AgentListeningPort[]>();
  for (const [k, list] of src) out.set(k, list.map((entry) => ({ ...entry })));
  return out;
}

/**
 * Computes a deterministic signature of all live agents + terminals + excluded ports.
 * Returns `null` if ANY agent is actively `"working"`, forcing an immediate live scan
 * so newly launched dev servers are discovered without delay.
 */
export function buildIdlePortScanSignature(
  agents: readonly Agent[],
  terminals: ReadonlyMap<string, PortTerminalSigInput>,
  plat: NodeJS.Platform,
  selfPid: number,
  excludedPorts?: ReadonlySet<number>,
): string | null {
  const rows: string[] = new Array(agents.length);
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    if (a.status === "working") return null;
    const t = terminals.get(a.localId);
    rows[i] = `${a.key}|${a.localId}|${a.status}|${a.programPid ?? ""}|${a.cwd ?? ""}|${t?.pid ?? ""}|${t?.foreground?.pid ?? ""}|${t?.tty ?? ""}|${t?.foreground?.cwd ?? ""}|${t?.cwd ?? ""}`;
  }
  rows.sort();
  const excluded = excludedPorts && excludedPorts.size > 0 ? [...excludedPorts].sort((a, b) => a - b).join(",") : "";
  return `${plat}#${selfPid}#${excluded}#${rows.join(";")}`;
}

export function getCachedIdlePortScan(
  sig: string | null,
  nowMs: number,
  ttlMs = IDLE_PORT_SCAN_TTL_MS,
): Map<string, AgentListeningPort[]> | null {
  if (!sig || !idlePortScanCache) return null;
  if (idlePortScanCache.sig !== sig) return null;
  if (nowMs - idlePortScanCache.at >= ttlMs) return null;
  return clonePortScanResult(idlePortScanCache.result);
}

export function storeIdlePortScan(
  sig: string | null,
  nowMs: number,
  result: ReadonlyMap<string, AgentListeningPort[]>,
): void {
  if (!sig) {
    idlePortScanCache = null;
    return;
  }
  idlePortScanCache = {
    at: nowMs,
    sig,
    result: clonePortScanResult(result),
  };
}

export function invalidateIdlePortScanCache(): void {
  idlePortScanCache = null;
}
