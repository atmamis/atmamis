import type { HostToolId } from "@herdr-pocket/protocol";

/**
 * Default bounded wait before a deferred `hostd` self-update escalates to safe `allowBusy: true`
 * restart when blocked solely by independent `hc` working agents (`agent:working(...)`), which
 * run in separate OS processes and survive a `hostd` restart intact.
 */
export const DEFAULT_HOSTD_DEFERRED_FORCE_GRACE_MS = 60_000;

const INDEPENDENT_AGENT_BUSY_RE = /^agent:working\(\d+\)$/;

/**
 * True ONLY when `reasons` is non-empty AND every active busy reason is an independent `hc`
 * working agent (zero `hostd`-owned in-flight work: no `pty:creating`, `terminal:sending`,
 * `session:waking`, `upload:active`, `control_rpc:*`, or `tool_update:*`).
 */
export function isOnlyIndependentAgentBusy(reasons: readonly string[] | undefined): boolean {
  if (!Array.isArray(reasons) || reasons.length === 0) return false;
  return reasons.every((reason) => typeof reason === "string" && INDEPENDENT_AGENT_BUSY_RE.test(reason.trim()));
}

/**
 * Tracks first-deferred timestamps for queued updates and decides when a long-deferred `hostd`
 * update may safely escalate to `allowBusy: true` during `retryDeferred()`.
 */
export class HostdDeferredTracker {
  private readonly since = new Map<HostToolId, number>();
  private readonly graceMs: number;

  constructor(graceMs: number = DEFAULT_HOSTD_DEFERRED_FORCE_GRACE_MS) {
    this.graceMs = Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : DEFAULT_HOSTD_DEFERRED_FORCE_GRACE_MS;
  }

  markDeferred(id: HostToolId, nowMs: number): void {
    if (!this.since.has(id)) this.since.set(id, nowMs);
  }

  clear(id: HostToolId): void {
    this.since.delete(id);
  }

  deferredSince(id: HostToolId): number | undefined {
    return this.since.get(id);
  }

  shouldEscalateHostd(nowMs: number, reasons: readonly string[] | undefined): boolean {
    const startedAt = this.since.get("hostd");
    if (startedAt === undefined) return false;
    if (nowMs - startedAt < this.graceMs) return false;
    return isOnlyIndependentAgentBusy(reasons);
  }
}

export function formatHostdUpdateError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || "");
  if (/not a release install|git checkout|findLayout/i.test(raw)) {
    return "当前主机以源码/非标准目录运行，不支持远程自更新，请在该电脑更新后重启";
  }
  if (/another update is running|\.update\.lock/i.test(raw)) {
    return "该电脑已有升级任务正在进行，请稍候等待重连";
  }
  if (/can't write to|EACCES|EPERM/i.test(raw)) {
    return `安装目录无写入权限：${raw}`;
  }
  if (/timeout|timed out|ETIMEDOUT|aborted/i.test(raw)) {
    return "下载更新包超时，请检查该电脑网络后重试";
  }
  if (/sha256|checksum|mismatch/i.test(raw)) {
    return `安装包校验失败：${raw}`;
  }
  return raw || "后台服务自更新失败";
}

export function progressMessageFromUpdateLog(line: string): string | null {
  const clean = line.trim();
  if (!clean) return null;
  const dlMatch = /^downloading\s+(\d+(?:\.\d+)+(?:-[\w.]+)?)/i.exec(clean);
  if (dlMatch) return `正在下载 v${dlMatch[1]} 安装包…`;
  if (/^downloading\b/i.test(clean)) return "正在下载新版本安装包…";
  if (/^installed\s+(\d+(?:\.\d+)+(?:-[\w.]+)?)/i.test(clean)) {
    const v = /^installed\s+(\d+(?:\.\d+)+(?:-[\w.]+)?)/i.exec(clean)?.[1];
    return v ? `已校验并安装 v${v}，准备重启守护进程…` : "已校验并安装新版本，准备重启守护进程…";
  }
  if (/mirror|fallback|retry/i.test(clean)) return "正在切换更新源下载…";
  return null;
}
