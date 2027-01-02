import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatRow } from "../src/lib/chatFold";
import {
  buildChatTurnRailItems,
  collapseTurnPreview,
  formatTurnClock,
  sanitizeTurnPreviewText,
} from "../src/lib/chatTurnRailSummary";
import { runRendererProbe } from "./_v0347Renderer.mjs";

function posixPath(...segments: string[]): string {
  return `/${segments.join("/")}`;
}

function winPath(drive: string, ...segments: string[]): string {
  return `${drive}:\\${segments.join("\\")}`;
}

test("sanitizeTurnPreviewText strips local POSIX/file/Windows paths into concise tags and prioritizes user prose", () => {
  const macImagePath = posixPath("Users", "demo", "Desktop", "image-17.png");
  const macSpacedPath = posixPath("Users", "demo", "Library", "Application Support", "Pocket", "Screen Shot.png");
  const winImagePath = winPath("C", "Users", "demo", "App Data", "capture.webp");
  const filePdfUrl = `file://${posixPath("tmp", "demo", "report.pdf")}`;
  const videoPath = `@${posixPath("var", "tmp", "walkthrough.mp4")}`;

  const q1 = sanitizeTurnPreviewText(`${macImagePath}\n为什么右侧轮次目录只显示了一半？`);
  assert.equal(q1.attachmentCount, 1);
  assert.ok(!q1.text.includes(posixPath("Users", "demo")), `raw POSIX path leaked: ${q1.text}`);
  assert.ok(q1.text.startsWith("为什么右侧轮次目录只显示了一半？"), `prose should come first: ${q1.text}`);
  assert.ok(q1.text.includes("[图片: image-17.png]"), `expected image tag: ${q1.text}`);

  const q2 = sanitizeTurnPreviewText(`帮我看一下 ${macSpacedPath} 和 ${winImagePath}`);
  assert.equal(q2.attachmentCount, 2);
  assert.ok(!q2.text.includes("Application Support"), `spaced POSIX dir leaked: ${q2.text}`);
  assert.ok(!q2.text.includes("App Data"), `spaced Windows dir leaked: ${q2.text}`);
  assert.ok(q2.text.includes("[图片: Screen Shot.png]"), q2.text);
  assert.ok(q2.text.includes("[图片: capture.webp]"), q2.text);

  const q3 = sanitizeTurnPreviewText(`${filePdfUrl} ${videoPath}`);
  assert.equal(q3.attachmentCount, 2);
  assert.ok(q3.text.includes("[文件: report.pdf]"), q3.text);
  assert.ok(q3.text.includes("[视频: walkthrough.mp4]"), q3.text);

  const urlKept = sanitizeTurnPreviewText("查看 https://pocket.example.com/docs/1/2 以及 Chat/Terminal 模式");
  assert.equal(urlKept.attachmentCount, 0);
  assert.equal(urlKept.text, "查看 https://pocket.example.com/docs/1/2 以及 Chat/Terminal 模式");

  const emptyWithAttached = collapseTurnPreview("", 96, "空消息", 2);
  assert.equal(emptyWithAttached.preview, "[2 个附件]");
  assert.equal(emptyWithAttached.attachmentCount, 2);
});

test("buildChatTurnRailItems captures HH:MM timeLabel, toolCount, attachmentCount, and independent user/peer numbering", () => {
  const sampleTs = new Date(2026, 4, 15, 9, 5, 0).getTime();
  assert.equal(formatTurnClock(sampleTs), "09:05");
  assert.equal(formatTurnClock(undefined), "");

  const shotPath = posixPath("workspace", "demo", "image-17.png");
  const rows: ChatRow[] = [
    { kind: "user", id: "u1", ts: sampleTs, text: `${shotPath} 修复滚动抖动`, attachedCount: 1 },
    { kind: "tool", id: "t1", ts: sampleTs + 1, name: "read_file", status: "done" } as ChatRow,
    { kind: "assistant", id: "a1", ts: sampleTs + 2, text: "已定位到窗口切换与模糊层重绘。" },
    {
      kind: "peer",
      id: "p1",
      ts: sampleTs + 3,
      peer: {
        id: "peer:1",
        alias: "QA 助手",
        sender: { host: "local", agent: "local:qa" },
      },
      messages: [{ id: "pm1", ts: sampleTs + 3, text: "已完成回归校验" }],
    } as ChatRow,
    { kind: "user", id: "u2", ts: sampleTs + 60_000, text: "再补一个目录弹窗" },
  ];

  const items = buildChatTurnRailItems(rows);
  assert.equal(items.length, 3);
  assert.equal(items[0]!.counterText, "1/2 轮");
  assert.equal(items[0]!.timeLabel, "09:05");
  assert.equal(items[0]!.attachmentCount, 1);
  assert.equal(items[0]!.toolCount, 1);
  assert.equal(items[0]!.preview, "修复滚动抖动 [图片: image-17.png]");
  assert.equal(items[0]!.responsePreview, "已定位到窗口切换与模糊层重绘。");

  assert.equal(items[1]!.kind, "peer");
  assert.equal(items[1]!.counterText, "协作 1/1");
  assert.equal(items[1]!.label, "协作 · QA 助手");

  assert.equal(items[2]!.counterText, "2/2 轮");
  assert.equal(items[2]!.timeLabel, "09:06");
});

const browserEntry = String.raw`
import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useChatWindow } from "/src/lib/useChatWindow.ts";
import { ChatTurnRail } from "/src/components/ChatTurnRail.tsx";
import { CHAT_MEASURED_TAIL_ROWS as TAIL } from "/src/lib/chatLayoutTelemetry.ts";
import "/src/styles/chat-tools.css";

const h = React.createElement;
const root = createRoot(document.getElementById("test"));
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const paint = async (n = 2) => {
  for (let i = 0; i < n; i += 1) await frame();
};

const sampleBaseTs = new Date(2026, 4, 15, 10, 0, 0).getTime();
const rawShotPath = ["", "Users", "demo", "Desktop", "image-17.png"].join("/");
const initialRows = Array.from({ length: TAIL * 3 }, (_, i) => ({
  kind: "user",
  id: "turn" + i,
  ts: sampleBaseTs + i * 60_000,
  text: i === 0 ? rawShotPath + " 检查轮次目录和跳转平滑度" : "第 " + (i + 1) + " 轮排查记录",
}));

const probe = {
  loadOlderCalls: 0,
  beforeJumpCalls: 0,
  jumpStartCalls: 0,
  jumpEndCalls: 0,
  scroller: null,
};

function SingleTurnProbe({ hasOlder }) {
  const scrollerRef = useRef(null);
  const singleRow = useMemo(
    () => [{ kind: "user", id: "solo", ts: sampleBaseTs, text: "当前最新一轮" }],
    [],
  );
  return h(
    "div",
    { className: "chat-scroll-wrap has-turn-rail", style: { position: "relative", width: "100%", height: "100%" } },
    h(ChatTurnRail, {
      rows: singleRow,
      scrollRef: scrollerRef,
      hasOlderHistory: hasOlder,
      onLoadOlderHistory: () => {},
    }),
    h("div", { ref: scrollerRef, style: { height: "100%", overflow: "auto" } }),
  );
}

function Harness() {
  const [rows, setRows] = useState(initialRows);
  const [hasOlder, setHasOlder] = useState(true);
  const [bottom, setBottom] = useState(true);
  const scrollerRef = useRef(null);
  const segments = useMemo(() => [{ kind: "rows", id: "run", rows }], [rows]);
  const { page, before, after, reveal } = useChatWindow(segments, "turn-rail-e2e", bottom, undefined, true, scrollerRef);

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    probe.scroller = el;
    if (bottom && el) el.scrollTop = el.scrollHeight;
  }, [bottom, rows.length]);

  const spacer = (prop, ref) =>
    page[prop] ? h("div", { ref, "data-chat-spacer": prop, style: { height: page[prop] } }) : null;

  return h(
    "div",
    {
      className: "chat-scroll-wrap has-turn-rail",
      style: {
        position: "relative",
        width: "100%",
        height: "100%",
        containerType: "inline-size",
        background: "#fff",
        "--surface": "#ffffff",
        "--surface-2": "#f4f4f6",
        "--ink": "#18181b",
        "--muted": "#52525b",
        "--faint": "#71717a",
        "--divider": "#e4e4e7",
        "--accent-text": "#d9467b",
        "--accent-soft": "rgba(217, 70, 123, 0.16)",
        "--shadow": "0 8px 24px rgba(0,0,0,0.12)",
      },
    },
    h(ChatTurnRail, {
      rows,
      scrollRef: scrollerRef,
      preceding: page.preceding,
      hasOlderHistory: hasOlder,
      onLoadOlderHistory: () => {
        probe.loadOlderCalls += 1;
        setHasOlder(false);
        setRows((prev) => [
          { kind: "user", id: "older-1", ts: sampleBaseTs - 120_000, text: "更早轮次 A" },
          { kind: "user", id: "older-2", ts: sampleBaseTs - 60_000, text: "更早轮次 B" },
          ...prev,
        ]);
      },
      onRevealTurn: reveal,
      onBeforeJump: () => {
        probe.beforeJumpCalls += 1;
        setBottom(false);
      },
      onJumpStart: () => {
        probe.jumpStartCalls += 1;
      },
      onJumpEnd: () => {
        probe.jumpEndCalls += 1;
      },
    }),
    h(
      "div",
      {
        ref: scrollerRef,
        className: "chat-scroll",
        style: { height: "100%", overflow: "auto", overflowAnchor: "none", paddingRight: "32px" },
      },
      h(
        "div",
        { className: "t3-chat-column", style: { display: "block", padding: 0 } },
        spacer("before", before),
        page.segments[0].rows.map((row) =>
          h("div", { key: row.id, "data-turn-row-id": row.id, style: { height: 76 } }, row.text),
        ),
        spacer("after", after),
      ),
    ),
  );
}

window.run = async () => {
  // 0. Single-turn visibility contract: hidden when hasOlder=false, shown with load-older when hasOlder=true.
  flushSync(() => root.render(h(SingleTurnProbe, { hasOlder: false })));
  await paint(1);
  const singleWithoutOlder = Boolean(document.querySelector('[data-testid="chat-turn-rail"]'));
  flushSync(() => root.render(h(SingleTurnProbe, { hasOlder: true })));
  await paint(1);
  const singleWithOlder = Boolean(document.querySelector('[data-testid="chat-turn-rail"]'));
  const singleTriggerTitle =
    document.querySelector('[data-testid="chat-turn-rail-directory-trigger"]')?.getAttribute("title") || "";

  flushSync(() => root.render(h(Harness)));
  await paint(3);

  // Scroll rail track to top so turn0's tick is visible for real mouse hover in step 1.
  const track = document.querySelector(".chat-turn-rail-track");
  track.scrollTop = 0;
  await paint(2);
  const firstTick = document.querySelector(".chat-turn-tick");
  const rect = firstTick.getBoundingClientRect();
  return {
    singleWithoutOlder,
    singleWithOlder,
    singleTriggerTitle,
    tickX: rect.left + rect.width / 2,
    tickY: rect.top + rect.height / 2,
    tickHit: firstTick.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)),
  };
};

window.finishTurnRailE2E = async () => {
  await paint(2);
  const preview = document.querySelector('[data-testid="chat-turn-preview"]');
  const previewText = preview ? preview.textContent : "";
  const previewBackdrop = preview ? getComputedStyle(preview).backdropFilter : "missing";

  // 2. Open directory popover, check viewport bounds, sanitized items, and load-older action.
  const trigger = document.querySelector('[data-testid="chat-turn-rail-directory-trigger"]');
  const trigRect = trigger.getBoundingClientRect();
  const triggerHit = trigger.contains(
    document.elementFromPoint(trigRect.left + trigRect.width / 2, trigRect.top + trigRect.height / 2),
  );
  trigger.click();
  await paint(2);
  const dir = document.querySelector('[data-testid="chat-turn-rail-directory"]');
  const dirRect = dir.getBoundingClientRect();
  const dirInsideViewport =
    dirRect.left >= 0 &&
    dirRect.top >= 0 &&
    dirRect.right <= window.innerWidth &&
    dirRect.bottom <= window.innerHeight;
  const countBeforeLoad = dir.querySelectorAll('[data-testid="chat-turn-dir-item"]').length;
  const firstItemText = dir.querySelector('[data-testid="chat-turn-dir-item"]').textContent || "";

  const loadOlderBtn = dir.querySelector('[data-testid="chat-turn-rail-load-older-btn"]');
  loadOlderBtn.click();
  await paint(2);
  const countAfterLoad = document.querySelectorAll('[data-testid="chat-turn-dir-item"]').length;
  const loadBtnStillVisible = Boolean(document.querySelector('[data-testid="chat-turn-rail-load-older-btn"]'));

  // 3. Bidirectional close via Escape + reopen + click outside.
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await paint(1);
  const closedByEsc = !document.querySelector('[data-testid="chat-turn-rail-directory"]');
  trigger.click();
  await paint(1);
  const reopened = Boolean(document.querySelector('[data-testid="chat-turn-rail-directory"]'));
  document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  await paint(1);
  const closedByOutside = !document.querySelector('[data-testid="chat-turn-rail-directory"]');

  // 4. Cross-window single-step zero-flash jump to turn0 via directory click.
  trigger.click();
  await paint(1);
  const scroller = probe.scroller;
  const wasTurn0Mounted = Boolean(scroller.querySelector('[data-turn-row-id="turn0"]'));
  const turn0Item = document.querySelector('[data-testid="chat-turn-dir-item"][data-turn-id="turn0"]');
  turn0Item.click();
  const turn0MountedImmediately = Boolean(scroller.querySelector('[data-turn-row-id="turn0"]'));
  const scrollTopRightAfterClick = scroller.scrollTop;
  const highlightedImmediately = Boolean(
    scroller.querySelector('[data-turn-row-id="turn0"].is-turn-jump-highlight'),
  );
  await paint(4);
  const scrollTopAfterFrames = scroller.scrollTop;
  const crossWindowSnapDriftPx = Math.abs(scrollTopAfterFrames - scrollTopRightAfterClick);
  const turn0Top = scroller.querySelector('[data-turn-row-id="turn0"]').getBoundingClientRect().top;
  const scrollerTop = scroller.getBoundingClientRect().top;
  const crossWindowJumpBalanced = probe.jumpStartCalls === probe.jumpEndCalls;

  // 5. In-window smooth jump + immediate cancel on user wheel input.
  const nearbyId = "turn" + Math.min(12, TAIL - 2);
  trigger.click();
  await paint(1);
  const nearbyItem = document.querySelector('[data-testid="chat-turn-dir-item"][data-turn-id="' + nearbyId + '"]');
  const startBeforeInWindow = probe.jumpStartCalls;
  nearbyItem.click();
  await frame();
  scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 60, bubbles: true }));
  await paint(2);
  const canceledCleanly =
    probe.jumpStartCalls === startBeforeInWindow + 1 && probe.jumpEndCalls === probe.jumpStartCalls;

  return {
    triggerHit,
    previewText,
    previewBackdrop,
    rawLeakInPreview: previewText.includes(rawShotPath),
    rawLeakInDirectory: firstItemText.includes(rawShotPath),
    dirInsideViewport,
    countBeforeLoad,
    countAfterLoad,
    loadOlderCalls: probe.loadOlderCalls,
    loadBtnStillVisible,
    closedByEsc,
    reopened,
    closedByOutside,
    wasTurn0Mounted,
    turn0MountedImmediately,
    highlightedImmediately,
    crossWindowSnapDriftPx,
    turn0OffsetFromScrollerTop: Math.round(turn0Top - scrollerTop),
    crossWindowJumpBalanced,
    canceledCleanly,
    beforeJumpCalls: probe.beforeJumpCalls,
  };
};
`;

test("ChatTurnRail browser E2E: single-turn older-history gate, sanitized hover/directory, zero blur-layer, load-older, bidirectional close, and single-step smooth jump", async (t) => {
  await runRendererProbe(
    t,
    {
      entry: browserEntry,
      entries: ["src/components/ChatTurnRail.tsx", "src/lib/useChatWindow.ts"],
    },
    async (page) => {
      const setup = await page.evalJson("window.run()");
      assert.equal(setup.singleWithoutOlder, false, "single-turn without older history should stay hidden");
      assert.equal(setup.singleWithOlder, true, "single-turn with older history must render rail + directory trigger");
      assert.ok(setup.singleTriggerTitle.includes("还有更早轮次可加载"), setup.singleTriggerTitle);
      assert.equal(setup.tickHit, true, "first tick must pass elementFromPoint hit-test");

      // Dispatch genuine browser mouse hover onto the first tick.
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: setup.tickX, y: setup.tickY });
      const res = await page.evalJson("window.finishTurnRailE2E()");

      assert.equal(res.triggerHit, true, "directory trigger must pass elementFromPoint hit-test");
      assert.equal(res.rawLeakInPreview, false, `raw path leaked into hover preview: ${res.previewText}`);
      assert.ok(res.previewText.includes("[图片: image-17.png]"), `preview=${JSON.stringify(res.previewText)}`);
      assert.ok(res.previewText.includes("检查轮次目录和跳转平滑度"), `preview=${JSON.stringify(res.previewText)}`);
      assert.ok(res.previewText.includes("还有更早轮次"), `preview=${JSON.stringify(res.previewText)}`);
      assert.equal(res.previewBackdrop, "none", "hover preview must not use backdrop-filter blur");

      assert.equal(res.dirInsideViewport, true, `directory clipped viewport: ${JSON.stringify(res)}`);
      assert.equal(res.rawLeakInDirectory, false, "raw path leaked into directory row");
      assert.equal(res.loadOlderCalls, 1);
      assert.equal(res.countAfterLoad, res.countBeforeLoad + 2);
      assert.equal(res.loadBtnStillVisible, false);

      assert.equal(res.closedByEsc, true);
      assert.equal(res.reopened, true);
      assert.equal(res.closedByOutside, true);

      assert.equal(res.wasTurn0Mounted, false, "turn0 should start outside the virtualized window");
      assert.equal(res.turn0MountedImmediately, true, "cross-window jump must synchronously reveal target row");
      assert.equal(res.highlightedImmediately, true, "target row should pulse highlight without layout jump");
      assert.ok(
        res.crossWindowSnapDriftPx <= 1,
        `expected zero post-settle snap-back, got ${res.crossWindowSnapDriftPx}px`,
      );
      assert.ok(
        res.turn0OffsetFromScrollerTop >= 0 && res.turn0OffsetFromScrollerTop <= 48,
        `expected turn0 near top inset, got ${res.turn0OffsetFromScrollerTop}px`,
      );
      assert.equal(res.crossWindowJumpBalanced, true);
      assert.equal(res.canceledCleanly, true);
      assert.ok(res.beforeJumpCalls >= 2);
    },
  );
});
