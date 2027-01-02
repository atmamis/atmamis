/**
 * B34 Mobile Regression Suite:
 * 1. `<MobileFeishuBotCard />` unbound state exposes upfront `work_group_oncall` group strategy
 *    and `allowPeerDm` colleague-DM switch across Light & Dark themes and sends both flags to
 *    `POST /v1/assistant/feishu/provision/begin`.
 * 2. `<MobileFeishuBotCard />` bound state renders `allowPeerDm` toggle and PATCHes cleanly.
 * 3. `<EmptyMemoryState />` renders clean Light & Dark surface + accessible action button with
 *    zero native-module crashes (`expo-linear-gradient` / `pocket.tsx` decoupled).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { FeishuBotIdentityView } from "../src/lib/feishuBotBindings.ts";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_B34_MOBILE_INIT_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

installMobileTsxHooks({
  namespace: "hp-b34-mobile-feishu-init",
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Pressable = makeHost("Pressable");
      export const Image = makeHost("Image");
      export const StyleSheet = { hairlineWidth: 1, create: (s) => s };
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const Linking = { openURL: async () => {} };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "react-native-qrcode-svg": `
      import { createElement } from "react";
      export default function QRCode(props) { return createElement("QRCodeSvg", props); }
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "expo-haptics": `export async function selectionAsync() {} export async function impactAsync() {}`,
    "./pocket": `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
      export function PocketSwitch(props) { return createElement("PocketSwitch", props); }
      export function PocketActionSheet(props) { return props?.visible ? createElement("PocketActionSheet", props) : null; }
      export function PocketDialog(props) { return props?.visible ? createElement("PocketDialog", props) : null; }
    `,
    "../lib/store": `
      export const useSettings = (sel) => sel({ server: "https://pocket.example.com", themeMode: "light" });
      useSettings.getState = () => ({ server: "https://pocket.example.com", themeMode: "light" });
    `,
    "../lib/auth": `export async function loadToken() { return "tok_b34_mobile_test"; }`,
    "../theme/theme": `
      import { makePalette } from "../src/theme/tokens.ts";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
  },
});

const { MobileFeishuBotCard } = await import("../src/components/MobileFeishuBotCard.tsx");
const { EmptyMemoryState } = await import("../src/components/EmptyMemoryState.tsx");
const EMOJI_RE = /\p{Extended_Pictographic}/u;

describe("B34 Mobile Feishu upfront init policy & EmptyMemoryState zero-native-dep hardening", () => {
  test("MobileFeishuBotCard unbound state defaults to work_group_oncall + allowPeerDm switch and forwards both in provision request across Light & Dark", async () => {
    const RenderCard = MobileFeishuBotCard as unknown as (p: Record<string, unknown>) => unknown;
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const bodies: Array<Record<string, unknown>> = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.endsWith("/v1/assistant/feishu/provision/begin")) {
          bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              ok: true,
              attempt: {
                id: "sp_mob_b34",
                platform: "feishu",
                status: "pending",
                qrUrl: "https://open.feishu.cn/page/launcher?attempt=sp_mob_b34",
                instruction: "扫码确认",
                createdAt: Date.now(),
                expiresAt: Date.now() + 300_000,
                targetKind: "main",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, bindings: [], roomPolicies: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      const props = {
        targetKind: "main",
        assistantName: "小羊",
        initialBinding: null,
        apiOptions: { serverOverride: "https://pocket.example.com", tokenOverride: "tok_test", demoMode: false, fetchImpl },
      };
      const initialTree = host.render(RenderCard, props);
      const initialText = collectText(initialTree);
      assert.equal(EMOJI_RE.test(initialText), false, `dark=${dark}: zero emoji`);
      assert.ok(initialText.includes("允许其他同事私聊"), `dark=${dark}: must expose upfront allowPeerDm option`);
      assert.ok(initialText.includes("工作群值守"), `dark=${dark}: must default main init strategy to work_group_oncall`);

      const peerToggle = findNodes(initialTree, (n) => n.props.testID === "mobile-feishu-init-peer-dm-switch")[0];
      assert.ok(peerToggle, "expected upfront mobile-feishu-init-peer-dm-switch");
      assert.equal((peerToggle.props.accessibilityState as { checked?: boolean })?.checked, false);
      (peerToggle.props.onPress as () => void)();

      const toggledTree = host.render(RenderCard, props);
      const provBtn = findNodes(toggledTree, (n) => n.tag === "PocketButton" && n.props.a11y === "为该助理申请飞书 Bot")[0];
      assert.ok(provBtn, "expected provision PocketButton");
      (provBtn.props.onPress as () => void)();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.equal(bodies.length, 1);
      assert.equal(bodies[0]!.scenario, "work_group_oncall");
      assert.equal(bodies[0]!.allowPeerDm, true);
    }
  });

  test("MobileFeishuBotCard bound state toggles allowPeerDm via PATCH", async () => {
    host.reset();
    host.setDark(false);
    const patchedBodies: Array<Record<string, unknown>> = [];
    const bound: FeishuBotIdentityView = {
      bindingId: "fb_mob_b34",
      bindingVersion: 1,
      targetKind: "main",
      connectorId: "conn_mob_b34",
      region: "feishu",
      appIdHint: "cli_***01",
      botOpenId: "ou_bot_mob",
      feishuName: "小羊",
      assistantName: "小羊",
      syncStates: ["in_sync"],
      groupMsgCapability: "full",
      defaultScenario: "work_group_oncall",
      allowPeerDm: false,
      pureLlmReplyEnabled: false,
      botToBotThreadEnabled: false,
      maxBotChainDepth: 3,
      status: "active",
      consoleUrl: "https://open.feishu.cn/app/cli_test/baseinfo",
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        patchedBodies.push(body);
        return new Response(JSON.stringify({ ok: true, binding: { ...bound, ...body } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, bindings: [bound], roomPolicies: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const RenderCard = MobileFeishuBotCard as unknown as (p: Record<string, unknown>) => unknown;
    const tree = host.render(RenderCard, {
      targetKind: "main",
      assistantName: "小羊",
      initialBinding: bound,
      apiOptions: { serverOverride: "https://pocket.example.com", tokenOverride: "tok_test", demoMode: false, fetchImpl },
    });
    const peerSwitch = findNodes(tree, (n) => n.props.testID === "mobile-feishu-peer-dm-switch")[0];
    assert.ok(peerSwitch, "expected bound mobile-feishu-peer-dm-switch");
    await (peerSwitch.props.onPress as () => Promise<void>)();
    assert.equal(patchedBodies.length, 1);
    assert.equal(patchedBodies[0]!.allowPeerDm, true);
  });

  test("EmptyMemoryState renders clean Light & Dark card and triggers onAction without native-module imports", () => {
    const RenderEmpty = EmptyMemoryState as unknown as (p: Record<string, unknown>) => unknown;
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      let clicks = 0;
      const tree = host.render(RenderEmpty, {
        title: "暂无记忆",
        body: "点击下方按钮新建第一条记忆",
        actionLabel: "新建记忆",
        onAction: () => { clicks += 1; },
      });
      const text = collectText(tree);
      assert.equal(EMOJI_RE.test(text), false);
      assert.ok(text.includes("暂无记忆") && text.includes("新建记忆"));
      const btn = findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "新建记忆")[0];
      assert.ok(btn, "expected accessible action button");
      (btn.props.onPress as () => void)();
      assert.equal(clicks, 1);
    }
  });
});
