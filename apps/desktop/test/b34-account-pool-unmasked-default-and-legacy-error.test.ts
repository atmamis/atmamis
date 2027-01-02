/**
 * Regression suite for `image-18.png` (#276):
 * 1. Owner account pool defaults to unmasked (`privacyMask === false`), auto-revealing
 *    in-memory emails across both switcher trays and overview/ledger account labels.
 * 2. Legacy `hostd` `unknown method accounts.sync.*` / `accounts.dedup` / `accounts.revealLabels`
 *    errors translate cleanly into actionable Chinese upgrade guidance without leaking raw RPC names
 *    or throwing noisy banners on `revealLabels`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as Tooltip from "@radix-ui/react-tooltip";
import ts from "typescript";
import {
  sealAccountRevealLabels,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import {
  dedupAllHostsAccounts,
  formatAccountPoolRpcError,
  getLegacyRevealUnsupportedHosts,
  getPrivacyMaskEnabled,
  getRevealedAccountEmail,
  parseLegacyAccountPoolRpcError,
  resetAccountPoolSyncStateForTest,
  resolveAccountDisplayIdentity,
  resolveUnmaskedAccountLabel,
  revealOwnerAccountEmails,
  setPrivacyMaskEnabled,
  syncProviderPoolAcrossHosts,
  syncSingleAccountAndSwitch,
} from "../src/lib/accountPoolSyncClient.ts";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "export default '';" };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", shortCircuit: true, source: outputText };
  },
});

const { AccountPoolSyncBar } = await import("../src/components/quotas/AccountPoolSyncBar.tsx");
const { QuotasAccountSwitcherTray } = await import("../src/components/QuotasAccountSwitcherTray.tsx");

const NOW_MS = Date.UTC(2027, 0, 2, 16, 0, 0);

function makeAccount(overrides: Partial<RegisteredAccountView> & { id: string }): RegisteredAccountView {
  return {
    provider: "codex",
    accountKey: `key:${overrides.id}`,
    label: "ow***@pocket.example.com",
    maskedEmail: "ow***@pocket.example.com",
    isActive: true,
    switchable: true,
    status: "ok",
    primaryRemainPct: 82,
    lastSeenAt: NOW_MS - 5_000,
    hostId: "host-mbp",
    hostName: "开发 MacBook",
    ...overrides,
  };
}

describe("b34 Account Pool: Default Unmasked Owner Emails & Legacy Hostd Error Translation", () => {
  test("defaults to privacyMask=false and unmasks both switcher identities and overview/ledger account labels", async () => {
    resetAccountPoolSyncStateForTest();
    assert.equal(getPrivacyMaskEnabled(), false, "owner view must default to unmasked");

    const host = { id: "host-mbp", name: "开发 MacBook" };
    const revealedCount = await revealOwnerAccountEmails([host], {
      rpcCallImpl: async (hostId, method, params) => {
        assert.equal(method, "accounts.revealLabels");
        const p = params as { sessionId: string; viewerPublicKeyB64: string };
        return {
          ok: true,
          hostId,
          sessionId: p.sessionId,
          sealed: sealAccountRevealLabels({
            hostId,
            sessionId: p.sessionId,
            viewerPublicKeyB64: p.viewerPublicKeyB64,
            payload: {
              v: 1,
              hostId,
              revealedAt: NOW_MS,
              emailsByAccountId: { "acct-1": "owner.primary@pocket.example.com" },
            },
          }),
          revealedCount: 1,
        };
      },
    });

    assert.equal(revealedCount, 1);
    assert.equal(getRevealedAccountEmail("host-mbp", "acct-1"), "owner.primary@pocket.example.com");

    const acct = makeAccount({ id: "acct-1", identityHint: "尾号 4x · #1209" });
    const revealedMap = new Map<string, string>([["host-mbp:acct-1", "owner.primary@pocket.example.com"]]);

    // Default unmasked identity & overview/ledger label resolution
    const clearId = resolveAccountDisplayIdentity(acct, revealedMap, false);
    assert.equal(clearId.primaryText, "owner.primary@pocket.example.com");
    assert.equal(clearId.isRevealed, true);

    assert.equal(
      resolveUnmaskedAccountLabel("ow***@pocket.example.com", [acct], revealedMap, false),
      "owner.primary@pocket.example.com",
    );
    assert.equal(
      resolveUnmaskedAccountLabel("ow***@pocket.example.com", [acct], revealedMap, true),
      "ow***@pocket.example.com",
      "privacyMask=true must restore masked email on overview/ledger labels",
    );

    // SSR QuotasAccountSwitcherTray renders full email by default and masks when privacyMask=true
    const commonProps = {
      managedProvider: "codex" as const,
      providerAccounts: [acct],
      hostById: new Map([[host.id, host]]),
      usageHosts: [host],
      showHostBadge: false,
      countdownNowMs: NOW_MS,
      accountBusyKey: null,
      pendingRemove: null,
      revealedEmails: revealedMap,
      onSwitchAccount: () => {},
      onRecoverAccount: () => {},
      onRequestRemove: () => {},
      onConfirmRemove: () => {},
      onCancelRemove: () => {},
    };
    const wrap = (node: React.ReactElement) => React.createElement(Tooltip.Provider, null, node);
    const clearHtml = renderToStaticMarkup(wrap(React.createElement(QuotasAccountSwitcherTray, { ...commonProps, privacyMask: false })));
    assert.ok(clearHtml.includes("owner.primary@pocket.example.com"));
    assert.ok(clearHtml.includes('data-revealed="true"'));

    const maskedHtml = renderToStaticMarkup(wrap(React.createElement(QuotasAccountSwitcherTray, { ...commonProps, privacyMask: true })));
    assert.equal(maskedHtml.includes("owner.primary@pocket.example.com"), false);
    assert.ok(maskedHtml.includes("ow***@pocket.example.com"));
    assert.ok(maskedHtml.includes('data-revealed="false"'));

    setPrivacyMaskEnabled(false);
    resetAccountPoolSyncStateForTest();
  });

  test("translates unknown method accounts.sync.* and accounts.dedup into actionable Chinese upgrade copy", async () => {
    resetAccountPoolSyncStateForTest();
    const hostMbp = { id: "host-mbp", name: "开发 MacBook" };
    const hostHome = { id: "host-home", name: "家里的 Mac" };

    // Unit parsing check
    const parsed = parseLegacyAccountPoolRpcError(new Error("unknown method accounts.sync.beginReceive"));
    assert.equal(parsed.isLegacy, true);
    assert.equal(parsed.method, "accounts.sync.beginReceive");

    const exportFmt = formatAccountPoolRpcError(new Error("unknown method accounts.sync.exportSealed"), {
      sourceHostName: "开发 MacBook",
      targetHostName: "家里的 Mac",
      action: "sync",
    });
    assert.equal(exportFmt.isLegacy, true);
    assert.match(exportFmt.message, /「开发 MacBook」的后台版本较旧/);
    assert.equal(/unknown method/i.test(exportFmt.message), false);

    // Multi-host sync where target `家里的 Mac` is running an older hostd without `accounts.sync.beginReceive`
    const syncSummary = await syncProviderPoolAcrossHosts([hostMbp, hostHome], {
      accounts: [makeAccount({ id: "a1", hostId: "host-mbp", hostName: "开发 MacBook", switchable: true })],
      rpcCallImpl: async (hostId, method) => {
        if (hostId === "host-home" && method === "accounts.sync.beginReceive") {
          throw new Error("unknown method accounts.sync.beginReceive");
        }
        return { ok: true };
      },
    });
    assert.equal(syncSummary.ok, false);
    assert.equal(syncSummary.errors.length, 1);
    assert.match(syncSummary.errors[0]!, /「家里的 Mac」的后台版本较旧/);
    assert.match(syncSummary.errors[0]!, /「更新」页/);
    assert.equal(/unknown method/i.test(syncSummary.errors[0]!), false);

    // Single-account cross-host pull also returns clean Chinese upgrade guidance
    const pullRes = await syncSingleAccountAndSwitch(
      hostMbp,
      hostHome,
      makeAccount({ id: "a1", hostId: "host-mbp" }),
      undefined,
      {
        rpcCallImpl: async (_hostId, method) => {
          throw new Error(`unknown method ${method}`);
        },
      },
    );
    assert.equal(pullRes.ok, false);
    assert.match(pullRes.error ?? "", /「家里的 Mac」的后台版本较旧/);
    assert.equal(/unknown method/i.test(pullRes.error ?? ""), false);

    // Dedup on legacy hostd returns friendly Chinese upgrade copy
    const dedupRes = await dedupAllHostsAccounts([hostHome], undefined, {
      rpcCallImpl: async () => {
        throw new Error("unknown method accounts.dedup");
      },
    });
    assert.equal(dedupRes.ok, false);
    assert.match(dedupRes.errors[0]!, /「家里的 Mac」的后台版本较旧/);
    assert.match(dedupRes.errors[0]!, /合并重复账号/);
    assert.equal(/unknown method/i.test(dedupRes.errors[0]!), false);

    resetAccountPoolSyncStateForTest();
  });

  test("accounts.revealLabels unknown method fails silently and surfaces a subtle non-scary upgrade hint in AccountPoolSyncBar", async () => {
    resetAccountPoolSyncStateForTest();
    const oldHost = { id: "host-home", name: "家里的 Mac" };

    const count = await revealOwnerAccountEmails([oldHost], {
      rpcCallImpl: async () => {
        throw new Error("unknown method accounts.revealLabels");
      },
    });
    assert.equal(count, 0, "legacy hostd without revealLabels must fail silently");
    assert.equal(getLegacyRevealUnsupportedHosts().get("host-home"), "家里的 Mac");

    // AccountPoolSyncBar shows subtle upgrade hint in unmasked mode and hides it when privacyMask=true
    const barProps = {
      onlineHostCount: 2,
      syncedAccountCount: 0,
      duplicateSlotCount: 0,
      deduping: false,
      syncingPool: false,
      hasAnyRevealedEmail: false,
      onTogglePrivacyMask: () => {},
      onDedupAll: () => {},
      onSyncPoolAll: () => {},
    };
    const clearBarHtml = renderToStaticMarkup(React.createElement(AccountPoolSyncBar, { ...barProps, privacyMask: false }));
    assert.ok(clearBarHtml.includes('data-testid="quotas-legacy-reveal-hint"'));
    assert.ok(clearBarHtml.includes("升级「家里的 Mac」后台后可显示完整邮箱"));
    assert.equal(/unknown method/i.test(clearBarHtml), false);

    const maskedBarHtml = renderToStaticMarkup(React.createElement(AccountPoolSyncBar, { ...barProps, privacyMask: true }));
    assert.equal(maskedBarHtml.includes('data-testid="quotas-legacy-reveal-hint"'), false);

    // Once hostd upgrades and accounts.revealLabels succeeds, legacy hint clears automatically
    const upgradedCount = await revealOwnerAccountEmails([oldHost], {
      rpcCallImpl: async (hostId, method, params) => {
        assert.equal(method, "accounts.revealLabels");
        const p = params as { sessionId: string; viewerPublicKeyB64: string };
        return {
          ok: true,
          hostId,
          sessionId: p.sessionId,
          sealed: sealAccountRevealLabels({
            hostId,
            sessionId: p.sessionId,
            viewerPublicKeyB64: p.viewerPublicKeyB64,
            payload: { v: 1, hostId, revealedAt: NOW_MS, emailsByAccountId: { "a1": "home@pocket.example.com" } },
          }),
          revealedCount: 1,
        };
      },
    });
    assert.equal(upgradedCount, 1);
    assert.equal(getLegacyRevealUnsupportedHosts().size, 0);

    const upgradedBarHtml = renderToStaticMarkup(React.createElement(AccountPoolSyncBar, { ...barProps, privacyMask: false, hasAnyRevealedEmail: true }));
    assert.equal(upgradedBarHtml.includes('data-testid="quotas-legacy-reveal-hint"'), false);

    resetAccountPoolSyncStateForTest();
  });
});
