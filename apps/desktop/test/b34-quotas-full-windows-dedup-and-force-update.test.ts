/**
 * Regression suite for `image-19.png` (#284 Item 2):
 * 1. Full multi-window quota rendering (`5h` + `7d`/weekly + secondary model groups + credits)
 *    on every `QuotasAccountSwitcherTray` row instead of collapsing to a single 5h/weekly scalar.
 * 2. True cross-host logical account deduplication (different `hostId`s sharing `canonicalEmailHash`,
 *    revealed owner email, or `accountKey` collapse into 1 logical row with per-host chips while
 *    preserving same-host duplicate slots & distinct-key rows).
 * 3. Single deduplicated privacy eye icon on Tab 2 (`账号与订阅`) — top header eye hides on Tab 2.
 * 4. Guaranteed force-restart auto-update escalation in `maybeAutoUpgradeLocalHost` after bounded
 *    cooldown when blocked solely by background `hc` agents (`agent:working`), plus prominent
 *    「立即强制重启更新」 button on `ToolVersions.tsx`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as Tooltip from "@radix-ui/react-tooltip";
import ts from "typescript";
import {
  computeCanonicalEmailHash,
  type AgentQuotaBar,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import {
  buildAccountQuotaWindowChips,
  formatCompactWindowCountdown,
  mergeCrossHostLogicalAccounts,
} from "../src/lib/accountPoolDisplayModel.ts";
import { clientConfigStore } from "../src/lib/config.ts";
import { localHostIdStore } from "../src/lib/fonts.ts";
import { liveStore } from "../src/lib/store.ts";

const hostUpgradeUrl = new URL("../src/lib/hostUpgrade.ts", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === hostUpgradeUrl && specifier === "./relay") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const rpcCall=(...args)=>globalThis.__b34ForceUpdateRpc(...args)",
      };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "export default '';" };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", shortCircuit: true, source: outputText };
  },
});

const {
  CO_UPGRADE_DEFERRED_FORCE_COOLDOWN_MS,
  dismissHostUpgrade,
  hostUpgradeStore,
  isBusyOnlyBackgroundAgents,
  maybeAutoUpgradeLocalHost,
  resetLocalHostCoUpgradeDedup,
} = await import(hostUpgradeUrl);
const { QuotasAccountSwitcherTray } = await import("../src/components/QuotasAccountSwitcherTray.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { HostToolCard } = await import("../src/views/settings/ToolVersions.tsx");
const { QuotasPane } = await import("../src/views/settings/QuotasPane.tsx");
hook.deregister();

const NOW_MS = Date.UTC(2027, 0, 2, 17, 0, 0);
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const baseConfig = clientConfigStore.get();

function makeAcct(overrides: Partial<RegisteredAccountView> & { id: string }): RegisteredAccountView {
  return {
    provider: "google",
    accountKey: `acct:${overrides.id}`,
    label: "lu***@pocket.example.com",
    maskedEmail: "lu***@pocket.example.com",
    isActive: false,
    switchable: true,
    status: "ok",
    primaryRemainPct: 75,
    lastSeenAt: NOW_MS - 5_000,
    lastProbedAt: NOW_MS - 5_000,
    hostId: "host-mbp",
    hostName: "开发 MacBook",
    ...overrides,
  };
}

describe("b34 Image-19: Full Multi-Window Quotas, Cross-Host Dedup & Single Eye Icon", () => {
  test("buildAccountQuotaWindowChips preserves ALL primary and secondary windows with independent countdowns", () => {
    const bars: AgentQuotaBar[] = [
      { provider: "google", source: "agy", label: "7d · Claude/GPT", usedPct: 12, windowMinutes: 10080, resetAt: NOW_MS + 4 * DAY_MS + 2 * HOUR_MS, focusTier: "secondary" },
      { provider: "google", source: "agy", label: "7d · Gemini", usedPct: 29.1, windowMinutes: 10080, resetAt: NOW_MS + 2 * DAY_MS + HOUR_MS, focusTier: "primary" },
      { provider: "google", source: "agy", label: "5h · Gemini", usedPct: 24.3, windowMinutes: 300, resetAt: NOW_MS + 3 * HOUR_MS + 33 * 60_000, focusTier: "primary" },
      { provider: "google", source: "agy", label: "5h · Claude/GPT", usedPct: 100, windowMinutes: 300, resetAt: NOW_MS + HOUR_MS, focusTier: "secondary" },
    ];
    const chips = buildAccountQuotaWindowChips(bars, NOW_MS, 20);
    assert.equal(chips.length, 4, "must preserve all 4 primary + secondary quota windows");
    assert.deepEqual(
      chips.map((c) => [c.label, c.tier, c.remainText, c.tone, c.resetLabel]),
      [
        ["5h · Gemini", "primary", "75.7%", "ok", "3h33m"],
        ["7d · Gemini", "primary", "70.9%", "ok", "2d1h"],
        ["5h · Claude/GPT", "secondary", "0%", "bad", "1h"],
        ["7d · Claude/GPT", "secondary", "88%", "ok", "4d2h"],
      ],
    );
    assert.equal(formatCompactWindowCountdown(NOW_MS - 1_000, NOW_MS), "已重置");
  });

  test("mergeCrossHostLogicalAccounts collapses cross-host synced accounts into 1 row while keeping same-host duplicates & distinct keys separate", () => {
    const hashOwner = computeCanonicalEmailHash("codex", "owner@pocket.example.com");
    const hostMap = new Map([
      ["host-mbp", { id: "host-mbp", name: "开发 MacBook" }],
      ["host-home", { id: "host-home", name: "家里的 Mac" }],
    ]);

    const codex5h: AgentQuotaBar = { provider: "openai", source: "codex", label: "5h窗口", usedPct: 35, windowMinutes: 300, resetAt: NOW_MS + 2 * HOUR_MS, focusTier: "primary" };
    const codex7d: AgentQuotaBar = { provider: "openai", source: "codex", label: "周额度", usedPct: 100, windowMinutes: 10080, resetAt: NOW_MS + 5 * DAY_MS + 11 * HOUR_MS, focusTier: "primary" };

    const accounts: RegisteredAccountView[] = [
      // Same account synced across 2 different hosts -> MUST merge into 1 logical row!
      makeAcct({ id: "c-mbp", provider: "codex", canonicalEmailHash: hashOwner, isActive: true, hostId: "host-mbp", hostName: "开发 MacBook", quotaBars: [codex5h, codex7d] }),
      makeAcct({ id: "c-home", provider: "codex", canonicalEmailHash: hashOwner, isActive: false, switchable: true, hostId: "host-home", hostName: "家里的 Mac", quotaBars: [codex7d] }),
      // Same-host duplicate slot on host-home -> MUST stay separate so user sees `重复` badge!
      makeAcct({ id: "c-home-dup", provider: "codex", canonicalEmailHash: hashOwner, isActive: false, hostId: "host-home", hostName: "家里的 Mac", duplicateGroupId: "dup-1", duplicateCount: 2 }),
      // Distinct accounts on different hosts (different accountKey, no canonicalEmailHash) -> stay separate!
      makeAcct({ id: "g-1", provider: "google", accountKey: "key-alpha", hostId: "host-mbp", hostName: "开发 MacBook" }),
      makeAcct({ id: "g-2", provider: "google", accountKey: "key-beta", hostId: "host-home", hostName: "家里的 Mac" }),
    ];

    const codexMerged = mergeCrossHostLogicalAccounts(accounts.slice(0, 3), new Map(), hostMap);
    assert.equal(codexMerged.length, 2, "cross-host pair collapses to 1 row; same-host duplicate remains separate");
    assert.equal(codexMerged[0]!.isMergedMultiHost, true);
    assert.equal(codexMerged[0]!.hostBindings.length, 2);
    assert.equal(codexMerged[0]!.mergedQuotaBars.length, 2, "merged row preserves BOTH 5h and weekly windows");
    assert.equal(codexMerged[0]!.switchTargetAccount?.id, "c-home", "standby host remains directly switchable");
    assert.equal(codexMerged[1]!.primaryAccount.id, "c-home-dup");

    const googleMerged = mergeCrossHostLogicalAccounts(accounts.slice(3), new Map(), hostMap);
    assert.equal(googleMerged.length, 2, "distinct accountKeys across hosts must NOT merge");

    // SSR QuotasAccountSwitcherTray renders ALL window chips and merged per-host chips cleanly
    const html = renderToStaticMarkup(
      React.createElement(
        Tooltip.Provider,
        null,
        React.createElement(QuotasAccountSwitcherTray, {
          managedProvider: "codex",
          providerAccounts: accounts.slice(0, 2),
          hostById: hostMap,
          usageHosts: [...hostMap.values()],
          showHostBadge: true,
          countdownNowMs: NOW_MS,
          accountBusyKey: null,
          pendingRemove: null,
          revealedEmails: new Map([["host-mbp:c-mbp", "owner@pocket.example.com"]]),
          privacyMask: false,
          onSwitchAccount: () => {},
          onRecoverAccount: () => {},
          onRequestRemove: () => {},
          onConfirmRemove: () => {},
          onCancelRemove: () => {},
        }),
      ),
    );
    const rowMatches = html.match(/data-testid="quotas-switch-account-row"/g) ?? [];
    assert.equal(rowMatches.length, 1, "cross-host synced Codex renders as 1 logical row");
    assert.ok(html.includes('data-testid="quotas-account-windows"'));
    assert.ok(html.includes("5h窗口"));
    assert.ok(html.includes("周额度"));
    assert.ok(html.includes("65%"));
    assert.ok(html.includes("5d11h"));
    assert.ok(html.includes("开发 MacBook"));
    assert.ok(html.includes("家里的 Mac"));
    assert.ok(html.includes("已同步至 2 台电脑"));
    assert.ok(html.includes("owner@pocket.example.com"));
    assert.ok(html.includes('data-testid="quotas-switch-account-btn"'), "standby host keeps 1-click switch button");
  });

  test("QuotasPane renders header privacy eye icon on Tab 1 and hides duplicate header eye on Tab 2", () => {
    const overviewHtml = renderToStaticMarkup(
      React.createElement(
        Tooltip.Provider,
        null,
        React.createElement(ToastProvider, null, React.createElement(QuotasPane, { initialTab: "overview" })),
      ),
    );
    assert.ok(overviewHtml.includes('data-testid="quotas-header-privacy-mask-btn"'));

    const accountsHtml = renderToStaticMarkup(
      React.createElement(
        Tooltip.Provider,
        null,
        React.createElement(ToastProvider, null, React.createElement(QuotasPane, { initialTab: "accounts" })),
      ),
    );
    assert.equal(
      accountsHtml.includes('data-testid="quotas-header-privacy-mask-btn"'),
      false,
      "Tab 2 must hide the duplicate header eye icon",
    );
    assert.ok(
      accountsHtml.includes('data-testid="quotas-privacy-mask-toggle"'),
      "Tab 2 must keep the single privacy mask toggle inside AccountPoolSyncBar",
    );
  });
});

describe("b34 Image-19: Guaranteed Force-Restart Update Escalation & Prominent ToolVersions Button", () => {
  beforeEach(() => {
    resetLocalHostCoUpgradeDedup();
    (globalThis as Record<string, unknown>).window = {
      __TAURI_INTERNALS__: {},
      __POCKET_APP_VERSION__: "0.3.46-beta.35",
      addEventListener() {},
      removeEventListener() {},
    };
    clientConfigStore.set({
      ...baseConfig,
      loaded: true,
      config: { ...baseConfig.config, update: { ...baseConfig.config.update, autoCheck: true, autoInstall: true } },
    });
    localHostIdStore.set("mac-local");
    liveStore.set((s) => ({
      ...s,
      devices: {
        "mac-local": { id: "mac-local", name: "本机 Mac", kind: "host", platform: "darwin", version: "0.3.46-beta.33", online: true },
      },
    }));
  });

  afterEach(() => {
    resetLocalHostCoUpgradeDedup();
    dismissHostUpgrade("mac-local");
    delete (globalThis as Record<string, unknown>).__b34ForceUpdateRpc;
    delete (globalThis as Record<string, unknown>).window;
    clientConfigStore.set(baseConfig);
    liveStore.set((s) => ({ ...s, devices: {} }));
  });

  test("isBusyOnlyBackgroundAgents distinguishes hc working agents from hostd-owned in-flight work", () => {
    assert.equal(isBusyOnlyBackgroundAgents(["agent:working(1)"]), true);
    assert.equal(isBusyOnlyBackgroundAgents(["agent:working(3)"]), true);
    assert.equal(isBusyOnlyBackgroundAgents([]), false);
    assert.equal(isBusyOnlyBackgroundAgents(undefined), false);
    assert.equal(isBusyOnlyBackgroundAgents(["agent:working(1)", "upload(1)"]), false);
    assert.equal(isBusyOnlyBackgroundAgents(["creatingPtys(1)"]), false);
  });

  test("maybeAutoUpgradeLocalHost escalates to force:true after cooldown when deferred solely by agent:working", async () => {
    let clock = NOW_MS;
    const dispatchedForceFlags: Array<boolean | undefined> = [];
    let hostBusyReasons: string[] = ["agent:working(1)"];

    (globalThis as Record<string, unknown>).__b34ForceUpdateRpc = async (_hostId: string, method: string) => {
      assert.equal(method, "host.info");
      return {
        version: "0.3.46-beta.33",
        tools: { guard: { autoInstall: true, staged: {}, deferred: ["hostd"], busyReasons: hostBusyReasons } },
      };
    };

    const fakeTrigger = async (hostId: string, hostName: string, opts?: { force?: boolean }) => {
      dispatchedForceFlags.push(opts?.force);
      hostUpgradeStore.set((cur) => ({
        ...cur,
        byHost: {
          ...cur.byHost,
          [hostId]: {
            hostId,
            hostName,
            phase: opts?.force ? "done" : "deferred",
            message: opts?.force ? "updated" : "deferred",
            startedAt: clock,
            updatedAt: clock,
            sawOffline: false,
          },
        },
      }));
    };

    // Attempt 1: normal automatic mode (not force yet) -> deferred
    assert.equal(maybeAutoUpgradeLocalHost({ now: () => clock, triggerUpgrade: fakeTrigger as never }), true);
    await turn();
    await turn();
    assert.deepEqual(dispatchedForceFlags, [undefined]);

    // Attempt 2 before 90s cooldown -> still normal automatic (no premature force)
    clock += CO_UPGRADE_DEFERRED_FORCE_COOLDOWN_MS - 1_000;
    assert.equal(maybeAutoUpgradeLocalHost({ now: () => clock, triggerUpgrade: fakeTrigger as never }), true);
    await turn();
    await turn();
    assert.deepEqual(dispatchedForceFlags, [undefined, undefined]);

    // Attempt 3 after 90s cooldown WITH hostd-owned upload busy -> MUST NOT force!
    clock += 2_000;
    hostBusyReasons = ["agent:working(1)", "upload(1)"];
    assert.equal(maybeAutoUpgradeLocalHost({ now: () => clock, triggerUpgrade: fakeTrigger as never }), true);
    await turn();
    await turn();
    assert.deepEqual(dispatchedForceFlags, [undefined, undefined, undefined]);

    // Attempt 4 after cooldown WITH ONLY background hc agent:working(1) -> escalates to force: true!
    hostBusyReasons = ["agent:working(1)"];
    assert.equal(maybeAutoUpgradeLocalHost({ now: () => clock, triggerUpgrade: fakeTrigger as never }), true);
    await turn();
    await turn();
    assert.deepEqual(dispatchedForceFlags, [undefined, undefined, undefined, true]);
  });

  test("HostToolCard prominently exposes '立即强制重启更新' for deferred and outdated hostd", () => {
    const deferredHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(HostToolCard, {
          host: { id: "mac-local", name: "本机 Mac", kind: "host", platform: "darwin", version: "0.3.46-beta.33", online: true },
          isLocalHost: true,
          entry: {
            seq: 1,
            hostVersion: "0.3.46-beta.33",
            tools: {
              latest: { hostd: "0.3.46-beta.35", checkedAt: NOW_MS },
              guard: { autoInstall: true, managedInstall: true, staged: {}, deferred: ["hostd"], busyReasons: ["agent:working(1)"] },
            },
          },
          deviceVersionSeq: 1,
          fleetRunning: false,
          fleetResult: undefined,
          onRefresh: async () => {},
        }),
      ),
    );
    assert.match(deferredHtml, /data-testid="host-force-update-btn-mac-local"/);
    assert.match(deferredHtml, /立即强制重启更新/);

    const outdatedHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(HostToolCard, {
          host: { id: "mac-local", name: "本机 Mac", kind: "host", platform: "darwin", version: "0.3.46-beta.33", online: true },
          isLocalHost: true,
          entry: {
            seq: 2,
            hostVersion: "0.3.46-beta.33",
            tools: {
              latest: { hostd: "0.3.46-beta.35", checkedAt: NOW_MS },
              guard: { autoInstall: true, managedInstall: true, staged: {}, deferred: [] },
            },
          },
          deviceVersionSeq: 2,
          fleetRunning: false,
          fleetResult: undefined,
          onRefresh: async () => {},
        }),
      ),
    );
    assert.match(outdatedHtml, /data-testid="host-force-restart-btn-mac-local"/);
    assert.match(outdatedHtml, /立即强制重启更新/);
  });
});
