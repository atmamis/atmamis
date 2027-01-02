import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  FEISHU_ALL_BOT_TENANT_SCOPES,
  FEISHU_BASE_BOT_TENANT_SCOPES,
  FEISHU_BOT_REQUIRED_CALLBACKS,
  FEISHU_BOT_TO_BOT_TENANT_SCOPES,
  computeCanonicalEmailHash,
  sanitizeRegisteredAccountView,
  type AccountSwitchManualActionItem,
  type AccountSwitchReceiptFields,
  type AccountSwitchScope,
  type FeishuBotIdentityView,
} from "../src/index.ts";
import {
  ACCOUNT_SYNC_AAD_DOMAIN,
  buildAccountSyncAadString,
  type AccountSwitchReceiptFields as ReexportedReceiptFields,
  type AccountSwitchScope as ReexportedSwitchScope,
} from "../src/accountPoolSync.ts";
import {
  assertZeroSecretRegisteredAccountView,
  type AccountSwitchResult,
} from "../src/accountRegistry.ts";

describe("b34 protocol SSOT: Feishu one-shot scopes & acyclic accountPoolSync/accountRegistry exports", () => {
  test("FEISHU_ALL_BOT_TENANT_SCOPES includes all required base + bot-to-bot scopes and card.action.trigger callback", () => {
    const baseSet = new Set<string>(FEISHU_BASE_BOT_TENANT_SCOPES);
    const botSet = new Set<string>(FEISHU_BOT_TO_BOT_TENANT_SCOPES);
    const allSet = new Set<string>(FEISHU_ALL_BOT_TENANT_SCOPES);

    assert.equal(allSet.size, FEISHU_ALL_BOT_TENANT_SCOPES.length, "scope list must have zero duplicates");
    assert.equal(allSet.size, baseSet.size + botSet.size, "FEISHU_ALL_BOT_TENANT_SCOPES must equal base + bot-to-bot union");
    for (const req of [
      "im:message",
      "im:message.group_msg",
      "im:message:send_as_bot",
      "im:message:update",
      "im:message.p2p_msg:readonly",
      "im:message.group_at_msg:readonly",
      "im:message.reactions:read",
      "im:message.reactions:write_only",
      "im:resource",
      "im:chat:read",
      "im:chat:readonly",
      "im:chat.members:read",
      "im:chat.members:write_only",
      "contact:user.base:readonly",
      "im:message.group_msg.include_bot:read",
      "im:message.group_at_msg.include_bot:readonly",
    ]) {
      assert.ok(allSet.has(req), `FEISHU_ALL_BOT_TENANT_SCOPES missing required scope: ${req}`);
    }
    assert.deepEqual([...FEISHU_BOT_REQUIRED_CALLBACKS], ["card.action.trigger"]);

    const viewSample: Pick<FeishuBotIdentityView, "defaultScenario" | "allowPeerDm"> = {
      defaultScenario: "work_group_oncall",
      allowPeerDm: true,
    };
    assert.equal(viewSample.defaultScenario, "work_group_oncall");
    assert.equal(viewSample.allowPeerDm, true);
  });

  test("AccountSwitchScope & AccountSwitchReceiptFields stay acyclic across accountRegistry.ts and accountPoolSync.ts", () => {
    const scopes: readonly AccountSwitchScope[] = [
      "quota_stuck_only",
      "stuck_and_idle",
      "all_provider_agents",
      "credentials_only",
    ];
    const reexportedScope: ReexportedSwitchScope = scopes[1]!;
    assert.equal(reexportedScope, "stuck_and_idle");

    const manualItem: AccountSwitchManualActionItem = {
      reason: "codex_managed_daemon_active",
      hint: "restart daemon",
    };
    const receipt: AccountSwitchReceiptFields & ReexportedReceiptFields = {
      verifiedLiveIdentity: true,
      runningAgentsAffected: 2,
      restartedAgentKeys: ["host1/hc:t1"],
      stillOnOldAccountKeys: ["host1/hc:t2"],
      manualActionRequired: [manualItem],
      keychainAclBlocked: false,
    };
    const switchResult: AccountSwitchResult = {
      ok: true,
      provider: "google",
      activeAccountId: "slot-1",
      rolledBack: false,
      ...receipt,
    };
    assert.equal(switchResult.verifiedLiveIdentity, true);
    assert.equal(switchResult.runningAgentsAffected, 2);

    const canonicalHash = computeCanonicalEmailHash("google", "Owner.One@Example.com");
    const sanitized = sanitizeRegisteredAccountView({
      id: "slot-1",
      provider: "google",
      accountKey: canonicalHash,
      canonicalEmailHash: canonicalHash,
      identityHint: "example · #1234",
      label: "主号",
      maskedEmail: "ow***@example.com",
      isActive: true,
      switchable: true,
      status: "ok",
      lastSeenAt: 1,
    });
    assert.deepEqual(assertZeroSecretRegisteredAccountView(sanitized).violations, []);
    assert.equal(
      buildAccountSyncAadString({ sourceHostId: "host-a", targetHostId: "host-b", sessionId: "sess-1" }),
      `${ACCOUNT_SYNC_AAD_DOMAIN}|host-a|host-b|sess-1`,
    );
  });
});
