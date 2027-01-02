import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { afterEach, describe, test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { HostTools } from "@herdr-pocket/protocol";
import {
  describeHostGuard,
  isStaleFailedHostdReceipt,
  shouldShowToolNewerBadge,
} from "../src/views/settings/toolVersionsModel.ts";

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

const { dismissHostUpgrade, hostUpgradeStore, resetLocalHostCoUpgradeDedup } = await import(
  "../src/lib/hostUpgrade.ts"
);
const { HostToolCard } = await import("../src/views/settings/ToolVersions.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");

afterEach(() => {
  resetLocalHostCoUpgradeDedup();
  for (const id of Object.keys(hostUpgradeStore.get().byHost)) dismissHostUpgrade(id);
});

describe("ToolVersions stale failed-receipt suppression & newer-version badge visibility", () => {
  test("isStaleFailedHostdReceipt & describeHostGuard suppress stale failed receipt once live host reaches >= toVersion", () => {
    const staleTools: HostTools = {
      latest: { hostd: "0.3.46-beta.34" },
      guard: {
        autoInstall: true,
        staged: {},
        deferred: [],
        hostd: {
          id: "handoff-b32",
          fromVersion: "0.3.46-beta.31",
          toVersion: "0.3.46-beta.32",
          status: "failed",
        },
      },
    };

    // Exact image-16 case: host is already healthy on 0.3.46-beta.32 -> stale failed-to-beta.32 banner suppressed.
    assert.equal(isStaleFailedHostdReceipt(staleTools.guard!.hostd, "0.3.46-beta.32"), true);
    assert.equal(describeHostGuard(staleTools, "0.3.46-beta.32").hostdReceipt, null);
    assert.equal(describeHostGuard(staleTools, "v0.3.46-beta.34").hostdReceipt, null);

    // Genuine failure: host still stuck on older 0.3.46-beta.31 -> keep red failure banner.
    assert.equal(isStaleFailedHostdReceipt(staleTools.guard!.hostd, "0.3.46-beta.31"), false);
    const genuine = describeHostGuard(staleTools, "0.3.46-beta.31");
    assert.equal(genuine.hostdReceipt?.tone, "err");
    assert.equal(genuine.hostdReceipt?.label, "重启失败");

    // Backwards compatibility when liveHostVersion is omitted: preserves raw receipt.
    assert.equal(describeHostGuard(staleTools).hostdReceipt?.label, "重启失败");

    // Rolled-back and pending-rollback receipts must NEVER be suppressed even if live version matches.
    const rolledBackTools: HostTools = {
      ...staleTools,
      guard: {
        ...staleTools.guard!,
        hostd: { ...staleTools.guard!.hostd!, status: "rolled_back" },
      },
    };
    assert.equal(describeHostGuard(rolledBackTools, "0.3.46-beta.32").hostdReceipt?.tone, "err");

    const pendingRollbackTools: HostTools = {
      ...staleTools,
      guard: {
        ...staleTools.guard!,
        hostd: { ...staleTools.guard!.hostd!, status: "failed", rollbackPending: true },
      },
    };
    assert.equal(describeHostGuard(pendingRollbackTools, "0.3.46-beta.32").hostdReceipt?.tone, "warn");
  });

  test("shouldShowToolNewerBadge keeps newer indicator visible unless active, queued, or already staged to >= newer", () => {
    assert.equal(
      shouldShowToolNewerBadge({ active: false, queued: false, newer: "0.3.46-beta.34", stagedVersion: null }),
      true,
    );
    assert.equal(
      shouldShowToolNewerBadge({ active: false, queued: false, newer: "0.3.46-beta.34", stagedVersion: "0.3.46-beta.33" }),
      true,
    );
    assert.equal(
      shouldShowToolNewerBadge({ active: false, queued: false, newer: "0.3.46-beta.34", stagedVersion: "0.3.46-beta.34" }),
      false,
    );
    assert.equal(
      shouldShowToolNewerBadge({ active: true, queued: false, newer: "0.3.46-beta.34", stagedVersion: null }),
      false,
    );
    assert.equal(
      shouldShowToolNewerBadge({ active: false, queued: true, newer: "0.3.46-beta.34", stagedVersion: null }),
      false,
    );
    assert.equal(
      shouldShowToolNewerBadge({ active: false, queued: false, newer: null, stagedVersion: null }),
      false,
    );
  });

  test("HostToolCard renders 可更新到 0.3.46-beta.34 alongside failed/deferred terminal badges and hides stale failed receipt on beta.32", () => {
    const tools: HostTools = {
      hc: "0.1.23",
      uniflo: "0.2.19",
      latest: { hostd: "0.3.46-beta.34", hc: "0.1.23", uniflo: "0.2.19" },
      guard: {
        autoInstall: true,
        staged: {},
        deferred: [],
        hostd: {
          id: "handoff-b32",
          fromVersion: "0.3.46-beta.31",
          toVersion: "0.3.46-beta.32",
          status: "failed",
        },
      },
    };
    const host = {
      id: "host-home",
      name: "Demo Mac",
      kind: "host" as const,
      online: true,
      platform: "darwin",
      version: "0.3.46-beta.32",
      lastSeen: 1_700_000_000_000,
    };

    for (const phase of ["failed", "deferred"] as const) {
      hostUpgradeStore.set({
        byHost: {
          [host.id]: {
            hostId: host.id,
            hostName: host.name,
            phase,
            fromVersion: "0.3.46-beta.32",
            targetVersion: "0.3.46-beta.34",
            message: phase === "failed" ? "后台更新失败，请重试" : "繁忙已推迟，空闲后自动重试",
            startedAt: 1,
            updatedAt: 2,
            sawOffline: false,
            settledSeq: 1,
          },
        },
      });
      const html = renderToStaticMarkup(
        h(
          ToastProvider,
          null,
          h(HostToolCard, {
            host,
            entry: { tools, hostVersion: "0.3.46-beta.32", seq: 2 },
            deviceVersionSeq: 2,
            isLocalHost: false,
            onRefresh: async () => {},
          }),
        ),
      );

      assert.ok(
        html.includes("可更新到 0.3.46-beta.34"),
        `phase=${phase}: must still display 可更新到 0.3.46-beta.34 alongside terminal status`,
      );
      assert.ok(
        html.includes(phase === "failed" ? "失败" : "已延后"),
        `phase=${phase}: must preserve terminal status badge`,
      );
      assert.equal(
        html.includes("重启失败"),
        false,
        `phase=${phase}: stale failed-to-beta.32 watchdog receipt must be suppressed when host runs beta.32`,
      );
    }

    // Control: when host is still on older beta.31 (< toVersion beta.32), 重启失败 MUST remain visible.
    const stillOlderHtml = renderToStaticMarkup(
      h(
        ToastProvider,
        null,
        h(HostToolCard, {
          host: { ...host, version: "0.3.46-beta.31" },
          entry: { tools, hostVersion: "0.3.46-beta.31", seq: 2 },
          deviceVersionSeq: 2,
          isLocalHost: false,
          onRefresh: async () => {},
        }),
      ),
    );
    assert.ok(stillOlderHtml.includes("重启失败"), "genuine failed receipt on older beta.31 must remain visible");
    assert.ok(stillOlderHtml.includes("可更新到 0.3.46-beta.34"));
  });
});
