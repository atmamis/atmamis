/**
 * Pure display-model helpers for `QuotasAccountSwitcherTray`:
 * 1. Full multi-window quota chip extraction (`buildAccountQuotaWindowChips`) rendering EVERY
 *    quota window on an account (`5h`, `7d`/weekly, secondary model groups, credits) instead of
 *    collapsing to a single primary percentage.
 * 2. Cross-host logical account deduplication (`mergeCrossHostLogicalAccounts`) collapsing
 *    identical accounts synced across different devices into 1 logical row with per-host status
 *    chips while keeping same-host duplicate slots independent for 1-click dedup.
 */

import type { AgentQuotaBar, RegisteredAccountView } from "@herdr-pocket/protocol";
import { revealedEmailKey } from "./accountPoolSyncClient";
import type { HostQuotaTarget } from "./hostQuotasStore";
import { fmtPctClean } from "./turnTelemetry";

const DEFAULT_WARN_REMAINING_PCT = 20;
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const MINUTES_PER_DAY = MINUTES_PER_HOUR * HOURS_PER_DAY;
const MIN_BAR_VISIBLE_PCT = 4;

export interface AccountQuotaWindowChip {
  key: string;
  label: string;
  remainPct: number;
  remainText: string;
  fillPct: number;
  resetLabel?: string;
  tone: "ok" | "warn" | "bad";
  tier: "primary" | "secondary";
  note?: string;
}

export interface LogicalHostBinding {
  hostId: string;
  hostName: string;
  isActive: boolean;
  switchable: boolean;
  account: RegisteredAccountView;
}

export interface LogicalAccountDisplayRow {
  rowKey: string;
  primaryAccount: RegisteredAccountView;
  switchTargetAccount: RegisteredAccountView | null;
  hostBindings: LogicalHostBinding[];
  mergedQuotaBars: AgentQuotaBar[];
  isActiveAnywhere: boolean;
  isActiveAll: boolean;
  isMergedMultiHost: boolean;
}

function clampPct(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(100, Math.round(raw * 10) / 10));
}

/** Formats a compact live countdown relative to `nowMs` (`3h33m`, `5d11h`, `28m`, `已重置`). */
export function formatCompactWindowCountdown(resetAt: number | undefined, nowMs: number): string | undefined {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= 0) return undefined;
  const diffMs = resetAt - nowMs;
  if (diffMs <= 0) return "已重置";
  const totalMins = Math.max(1, Math.ceil(diffMs / MS_PER_MINUTE));
  if (totalMins < MINUTES_PER_HOUR) return `${totalMins}m`;
  if (totalMins < MINUTES_PER_DAY) {
    const h = Math.floor(totalMins / MINUTES_PER_HOUR);
    const m = totalMins % MINUTES_PER_HOUR;
    return m > 0 ? `${h}h${m}m` : `${h}h`;
  }
  const d = Math.floor(totalMins / MINUTES_PER_DAY);
  const remH = Math.floor((totalMins % MINUTES_PER_DAY) / MINUTES_PER_HOUR);
  return remH > 0 ? `${d}d${remH}h` : `${d}d`;
}

function barIdentityKey(bar: AgentQuotaBar): string {
  const label = (bar.label ?? "").trim().toLowerCase();
  const win = typeof bar.windowMinutes === "number" && Number.isFinite(bar.windowMinutes) ? bar.windowMinutes : "";
  const tier = bar.focusTier === "secondary" ? "secondary" : "primary";
  return `${tier}|${label}|${win}`;
}

/**
 * Builds crisp, ordered display chips for EVERY quota window stored on an account
 * (`5h`, `7d`/weekly, secondary model groups like `Claude/GPT` / `Opus` / `Sonnet`, credits).
 * Primary windows appear first (short -> long), followed by secondary model/group windows.
 */
export function buildAccountQuotaWindowChips(
  bars: readonly AgentQuotaBar[] | undefined,
  nowMs: number,
  warnRemainingPct = DEFAULT_WARN_REMAINING_PCT,
): AccountQuotaWindowChip[] {
  if (!Array.isArray(bars) || bars.length === 0) return [];
  const deduped = new Map<string, AgentQuotaBar>();
  for (const bar of bars) {
    if (!bar || typeof bar.usedPct !== "number" || !Number.isFinite(bar.usedPct)) continue;
    const key = barIdentityKey(bar);
    const prev = deduped.get(key);
    if (!prev || bar.usedPct > prev.usedPct) {
      deduped.set(key, bar);
    }
  }
  const ordered = [...deduped.values()].sort((a, b) => {
    const ta = a.focusTier === "secondary" ? 1 : 0;
    const tb = b.focusTier === "secondary" ? 1 : 0;
    if (ta !== tb) return ta - tb;
    const wa = typeof a.windowMinutes === "number" && Number.isFinite(a.windowMinutes) ? a.windowMinutes : Number.MAX_SAFE_INTEGER;
    const wb = typeof b.windowMinutes === "number" && Number.isFinite(b.windowMinutes) ? b.windowMinutes : Number.MAX_SAFE_INTEGER;
    if (wa !== wb) return wa - wb;
    return (a.label ?? "").localeCompare(b.label ?? "");
  });

  return ordered.map((bar, idx) => {
    const remainPct = clampPct(100 - bar.usedPct);
    const tone: "ok" | "warn" | "bad" = remainPct <= 0 ? "bad" : remainPct <= warnRemainingPct ? "warn" : "ok";
    const tier: "primary" | "secondary" = bar.focusTier === "secondary" ? "secondary" : "primary";
    const resetLabel = formatCompactWindowCountdown(bar.resetAt, nowMs);
    const label = (bar.label ?? "").trim() || (bar.windowMinutes ? `${Math.round(bar.windowMinutes / 60)}h` : `窗口 ${idx + 1}`);
    const note = typeof bar.note === "string" && bar.note.trim() ? bar.note.trim() : undefined;
    return {
      key: `${barIdentityKey(bar)}#${idx}`,
      label,
      remainPct,
      remainText: remainPct <= 0 ? "0%" : fmtPctClean(remainPct),
      fillPct: remainPct > 0 ? Math.max(MIN_BAR_VISIBLE_PCT, Math.min(100, remainPct)) : 0,
      ...(resetLabel ? { resetLabel } : {}),
      tone,
      tier,
      ...(note ? { note } : {}),
    };
  });
}

function resolveCrossHostLogicalKey(
  acct: RegisteredAccountView,
  revealedMap: ReadonlyMap<string, string>,
): string | null {
  const hash = acct.canonicalEmailHash?.trim();
  if (hash) return `ch:${acct.provider}:${hash}`;
  const revealed =
    revealedMap.get(revealedEmailKey(acct.hostId, acct.id)) ??
    revealedMap.get(revealedEmailKey("", acct.id));
  if (revealed?.trim()) return `em:${acct.provider}:${revealed.trim().toLowerCase()}`;
  const key = acct.accountKey?.trim();
  if (key) return `ak:${acct.provider}:${key}`;
  return null;
}

function mergeQuotaBarsAcrossHosts(accounts: readonly RegisteredAccountView[]): AgentQuotaBar[] {
  const sortedByFreshness = [...accounts].sort(
    (a, b) => (b.lastProbedAt ?? b.lastSeenAt ?? 0) - (a.lastProbedAt ?? a.lastSeenAt ?? 0),
  );
  const byKey = new Map<string, AgentQuotaBar>();
  for (const acct of sortedByFreshness) {
    for (const bar of acct.quotaBars ?? []) {
      if (!bar || typeof bar.usedPct !== "number" || !Number.isFinite(bar.usedPct)) continue;
      const k = barIdentityKey(bar);
      if (!byKey.has(k)) byKey.set(k, bar);
    }
  }
  return [...byKey.values()];
}

function pickRepresentativeAccount(bindings: readonly LogicalHostBinding[]): RegisteredAccountView {
  const sorted = [...bindings].sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    const barsA = a.account.quotaBars?.length ?? 0;
    const barsB = b.account.quotaBars?.length ?? 0;
    if (barsA !== barsB) return barsB - barsA;
    return (b.account.lastProbedAt ?? b.account.lastSeenAt ?? 0) - (a.account.lastProbedAt ?? a.account.lastSeenAt ?? 0);
  });
  return sorted[0]!.account;
}

/**
 * Collapses accounts from **different** `hostId`s that represent the exact same logical account
 * (same `canonicalEmailHash`, decrypted owner email, or `accountKey`) into 1 logical display row.
 *
 * Invariants:
 * - Same-host duplicate slots are NEVER merged here, so duplicate badges & 1-click dedup stay intact.
 * - Distinct accounts (different `accountKey` without a shared `canonicalEmailHash`/email) stay separate.
 */
export function mergeCrossHostLogicalAccounts(
  orderedAccounts: readonly RegisteredAccountView[],
  revealedMap: ReadonlyMap<string, string>,
  hostById: ReadonlyMap<string, HostQuotaTarget>,
): LogicalAccountDisplayRow[] {
  interface MutableGroup {
    logicalKey: string | null;
    hostIds: Set<string>;
    bindings: LogicalHostBinding[];
  }
  const groups: MutableGroup[] = [];

  for (const acct of orderedAccounts) {
    const hostId = (acct.hostId ?? "").trim();
    const hostName = (acct.hostName || (hostId ? hostById.get(hostId)?.name : undefined) || hostId).trim();
    const logicalKey = hostId ? resolveCrossHostLogicalKey(acct, revealedMap) : null;
    const binding: LogicalHostBinding = {
      hostId,
      hostName,
      isActive: Boolean(acct.isActive),
      switchable: Boolean(acct.switchable),
      account: acct,
    };

    const existing = logicalKey
      ? groups.find((g) => g.logicalKey === logicalKey && !g.hostIds.has(hostId))
      : undefined;
    if (existing) {
      existing.hostIds.add(hostId);
      existing.bindings.push(binding);
    } else {
      const hostIds = new Set<string>();
      if (hostId) hostIds.add(hostId);
      groups.push({ logicalKey, hostIds, bindings: [binding] });
    }
  }

  return groups.map((g) => {
    const primaryAccount = pickRepresentativeAccount(g.bindings);
    const mergedQuotaBars = mergeQuotaBarsAcrossHosts(g.bindings.map((b) => b.account));
    const isActiveAnywhere = g.bindings.some((b) => b.isActive);
    const isActiveAll = g.bindings.every((b) => b.isActive);
    const standbyBinding = g.bindings.find((b) => !b.isActive && b.switchable) ?? g.bindings.find((b) => !b.isActive);
    const rowKey = g.bindings.length > 1
      ? `merged:${g.logicalKey ?? primaryAccount.id}:${g.bindings.map((b) => b.hostId).sort().join(",")}`
      : `${primaryAccount.hostId ?? ""}:${primaryAccount.id}`;
    return {
      rowKey,
      primaryAccount,
      switchTargetAccount: standbyBinding ? standbyBinding.account : null,
      hostBindings: g.bindings,
      mergedQuotaBars,
      isActiveAnywhere,
      isActiveAll,
      isMergedMultiHost: g.bindings.length > 1,
    };
  });
}
