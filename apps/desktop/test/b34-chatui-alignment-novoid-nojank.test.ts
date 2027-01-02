import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import ts from "typescript";
import { runRendererProbe } from "./_v0347Renderer.mjs";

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

test("CollabBotDirectStage resolveDirectBusyLabel surfaces live activity/phase + elapsed duration without emoji", async () => {
  const { resolveDirectBusyLabel } = await import("../src/components/CollabBotDirectStage.tsx");
  assert.equal(resolveDirectBusyLabel(undefined, false, 0), null);
  assert.equal(resolveDirectBusyLabel(undefined, true, 0), "正在思考");
  assert.equal(resolveDirectBusyLabel(undefined, true, 2), "正在思考");
  assert.equal(resolveDirectBusyLabel(undefined, true, 12), "正在思考 · 12s");
  assert.equal(
    resolveDirectBusyLabel(
      { roomId: "r1", runId: "u1", botId: "b1", sourceSequence: 1, runRevision: 1, revision: 1, phase: "reading_project" },
      true,
      65,
    ),
    "正在核对项目进度 · 1分5秒",
  );
  assert.equal(
    resolveDirectBusyLabel(
      {
        roomId: "r1",
        runId: "u1",
        botId: "b1",
        sourceSequence: 1,
        runRevision: 1,
        revision: 2,
        phase: "thinking",
        activity: "正在检查项目进展",
      } as never,
      true,
      19,
    ),
    "正在检查项目进展 · 19s",
  );
});

test("Real Chromium E2E: user bubbles flush-right (<=4px), zero blank spacer void, zero nested virtualizer in useChatWindow, single shared ResizeObserver & zero append listener churn", async (t) => {
  const entry = String.raw`
import { createElement as h, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/chat-tools.css";

const { ToastProvider } = await import("/src/components/PocketUI.tsx");
const { ChatTimelineRows } = await import("/src/components/ChatTimeline.tsx");
const { useChatWindow } = await import("/src/lib/useChatWindow.ts");

function makeRows(prefix, total) {
  const out = [];
  for (let i = 0; i < total; i += 1) {
    if (i % 2 === 0) {
      out.push({
        kind: "user",
        id: prefix + "-u-" + i,
        text: "仓库是私有的吗？而且我这个好像不依赖omp吧 #" + i,
        ts: 1_700_000_000_000 + i * 1000,
        pos: String(i),
        attachedLines: [],
        attachedCount: 0,
      });
    } else {
      out.push({
        kind: "assistant",
        id: prefix + "-a-" + i,
        text: "回复 #" + i + "：已核对仓库可见性与依赖结构，包含 **Markdown** 与 \`code_" + i + "\`。",
        ts: 1_700_000_000_000 + i * 1000,
        pos: String(i),
      });
    }
  }
  return out;
}

const waitFrames = (n = 3) =>
  new Promise((resolve) => {
    const step = (left) => {
      if (left <= 0) resolve();
      else requestAnimationFrame(() => step(left - 1));
    };
    step(n);
  });

function measureUserRightDeltas(scroller, col) {
  const colRect = col.getBoundingClientRect();
  const scrollRect = scroller.getBoundingClientRect();
  const userRows = Array.from(col.querySelectorAll(".bubble-row.user"));
  const visibleRows = [];
  for (const row of userRows) {
    const rowRect = row.getBoundingClientRect();
    if (rowRect.width <= 0 || rowRect.height <= 0) continue;
    const bubble = row.querySelector(".bubble.user") || row;
    const bubbleRect = bubble.getBoundingClientRect();
    const inView = rowRect.bottom > scrollRect.top && rowRect.top < scrollRect.bottom;
    visibleRows.push({
      inView,
      rowRightDelta: Math.abs(rowRect.right - colRect.right),
      bubbleRightDelta: Math.abs(bubbleRect.right - colRect.right),
      colRight: Math.round(colRect.right),
      bubbleRight: Math.round(bubbleRect.right),
      rowWidth: Math.round(rowRect.width),
      colWidth: Math.round(colRect.width),
    });
  }
  return visibleRows;
}

function countVisibleContentRows(scroller, col) {
  const sr = scroller.getBoundingClientRect();
  const nodes = Array.from(col.querySelectorAll(".bubble-row"));
  let count = 0;
  for (const n of nodes) {
    const r = n.getBoundingClientRect();
    if (r.height > 0 && r.bottom > sr.top + 2 && r.top < sr.bottom - 2) count += 1;
  }
  return count;
}

function AgentsWindowedHarness({ rows, scope }) {
  const scrollRef = useRef(null);
  const segments = useMemo(() => [{ kind: "rows", id: "seg-main", rows }], [rows]);
  const [atBottom, setAtBottom] = useState(true);
  const { page, before, after, shift } = useChatWindow(segments, scope, atBottom, undefined, true, scrollRef);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && atBottom) {
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    }
  }, [atBottom, page, scope]);

  return h(
    ToastProvider,
    null,
    h(
      "div",
      {
        ref: scrollRef,
        id: "agents-scroller",
        className: "chat-scroll",
        style: { height: "560px", width: "900px", overflowY: "auto", position: "relative", padding: "12px 24px" },
        onScroll: (e) => {
          const el = e.currentTarget;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          const nextBottom = dist < 48;
          setAtBottom(nextBottom);
          if (!nextBottom) shift(el);
        },
      },
      h(
        "div",
        { id: "agents-col", className: "t3-chat-column", "data-chat-windowed": "true" },
        page.before > 0
          ? h("div", { ref: before, "data-chat-spacer": "before", style: { height: page.before, flex: "none" } })
          : null,
        page.segments.map((seg) =>
          h(ChatTimelineRows, {
            key: seg.id,
            rows: seg.rows,
            subs: [],
            isWorking: false,
            isVisible: true,
            isTailSegment: page.tail,
            virtualize: false,
            sessionScopeKey: scope,
            agentKey: scope,
          }),
        ),
        page.after > 0
          ? h("div", { ref: after, "data-chat-spacer": "after", style: { height: page.after, flex: "none" } })
          : null,
      ),
    ),
  );
}

window.run = async () => {
  const host = document.getElementById("test");
  host.innerHTML = "";

  // Case 1: Short (<40 rows) non-virtualized ChatTimelineRows
  const shortMount = document.createElement("div");
  host.appendChild(shortMount);
  const shortRoot = createRoot(shortMount);
  flushSync(() => {
    shortRoot.render(
      h(
        ToastProvider,
        null,
        h(
          "div",
          { id: "short-scroller", className: "chat-scroll", style: { height: "560px", width: "900px", overflowY: "auto", padding: "12px 24px" } },
          h(
            "div",
            { id: "short-col", className: "t3-chat-column" },
            h(ChatTimelineRows, {
              rows: makeRows("short", 12),
              subs: [],
              isWorking: false,
              isVisible: true,
              isTailSegment: true,
              sessionScopeKey: "short",
              agentKey: "short",
            }),
          ),
        ),
      ),
    );
  });
  await waitFrames(2);
  const shortScroller = document.getElementById("short-scroller");
  const shortCol = document.getElementById("short-col");
  const shortDeltas = measureUserRightDeltas(shortScroller, shortCol);
  shortRoot.unmount();

  // Case 2: Standalone long (100 rows, virtualize={true}) with ResizeObserver & scroll listener instrumentation
  const NativeRO = window.ResizeObserver;
  let roConstructCount = 0;
  window.ResizeObserver = class InstrumentedRO extends NativeRO {
    constructor(cb) {
      roConstructCount += 1;
      super(cb);
    }
  };
  let scrollListenerAdds = 0;
  const origAdd = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (type === "scroll" && this instanceof HTMLElement && this.id === "long-scroller") {
      scrollListenerAdds += 1;
    }
    return origAdd.call(this, type, listener, options);
  };

  let longStats;
  try {
    host.innerHTML = "";
    const longMount = document.createElement("div");
    host.appendChild(longMount);
    const longRoot = createRoot(longMount);
    const baseLongRows = makeRows("long", 100);
    const renderLong = (rows) => {
      flushSync(() => {
        longRoot.render(
          h(
            ToastProvider,
            null,
            h(
              "div",
              { id: "long-scroller", className: "chat-scroll", style: { height: "560px", width: "900px", overflowY: "auto", padding: "12px 24px" } },
              h(
                "div",
                { id: "long-col", className: "t3-chat-column" },
                h(ChatTimelineRows, {
                  rows,
                  subs: [],
                  isWorking: false,
                  isVisible: true,
                  isTailSegment: true,
                  virtualize: true,
                  sessionScopeKey: "long",
                  agentKey: "long",
                }),
              ),
            ),
          ),
        );
      });
    };

    renderLong(baseLongRows);
    const longScroller = document.getElementById("long-scroller");
    const longCol = document.getElementById("long-col");
    const longInitialEnd = Number(longCol.querySelector('[data-testid="chat-timeline-virtual-window"]')?.getAttribute("data-virtual-end") ?? "-1");
    // Pin to bottom immediately after mount (before any scroll event has fired): tail rows MUST already be visible!
    longScroller.scrollTop = Math.max(0, longScroller.scrollHeight - longScroller.clientHeight);
    const longVisibleImmediatelyAfterPin = countVisibleContentRows(longScroller, longCol);
    longScroller.dispatchEvent(new Event("scroll"));
    await waitFrames(4);
    const longVisibleAfterPinSettle = countVisibleContentRows(longScroller, longCol);
    const longDeltas = measureUserRightDeltas(longScroller, longCol);

    const scrollAddsBeforeAppends = scrollListenerAdds;
    const roCountBeforeAppends = roConstructCount;
    // Append 5 live rows and assert zero scroll-listener teardown/re-add and zero extra ResizeObserver allocations
    let growing = baseLongRows;
    for (let k = 0; k < 5; k += 1) {
      growing = [
        ...growing,
        {
          kind: k % 2 === 0 ? "user" : "assistant",
          id: "long-live-" + k,
          text: "新增流式消息 #" + k,
          ts: 1_700_000_500_000 + k * 1000,
          pos: String(100 + k),
          ...(k % 2 === 0 ? { attachedLines: [], attachedCount: 0 } : {}),
        },
      ];
      renderLong(growing);
    }
    await waitFrames(3);
    const scrollAddsDeltaOnAppends = scrollListenerAdds - scrollAddsBeforeAppends;
    const roCountAfterAppends = roConstructCount;

    // Scroll smoothly across the entire timeline and verify zero blank frames
    let minVisibleDuringScroll = longVisibleAfterPinSettle;
    const maxScroll = Math.max(1, longScroller.scrollHeight - longScroller.clientHeight);
    for (const frac of [0.8, 0.55, 0.3, 0.1, 0]) {
      longScroller.scrollTop = Math.round(maxScroll * frac);
      longScroller.dispatchEvent(new Event("scroll"));
      await waitFrames(3);
      minVisibleDuringScroll = Math.min(minVisibleDuringScroll, countVisibleContentRows(longScroller, longCol));
    }
    const longTopHasRowZero = Boolean(longCol.querySelector('[data-virtual-row-index="0"]'));
    longRoot.unmount();

    longStats = {
      longInitialEnd,
      longVisibleImmediatelyAfterPin,
      longVisibleAfterPinSettle,
      longMinVisibleDuringScroll: minVisibleDuringScroll,
      longTopHasRowZero,
      longMaxDelta: Math.max(0, ...longDeltas.map((d) => d.bubbleRightDelta)),
      longSample: longDeltas[0] ?? null,
      roCountBeforeAppends,
      roCountAfterAppends,
      scrollAddsDeltaOnAppends,
    };
  } finally {
    window.ResizeObserver = NativeRO;
    EventTarget.prototype.addEventListener = origAdd;
  }

  // Case 3: AgentsView topology (useChatWindow + ChatTimelineRows virtualize={false}) on 140 rows
  host.innerHTML = "";
  const agentsMount = document.createElement("div");
  host.appendChild(agentsMount);
  const agentsRoot = createRoot(agentsMount);
  flushSync(() => {
    agentsRoot.render(h(AgentsWindowedHarness, { rows: makeRows("agents", 140), scope: "agents-140" }));
  });
  await waitFrames(4);
  const agentsScroller = document.getElementById("agents-scroller");
  const agentsCol = document.getElementById("agents-col");
  const nestedVirtualWindows = agentsCol.querySelectorAll('[data-testid="chat-timeline-virtual-window"]').length;
  const directBubbleChildren = agentsCol.querySelectorAll(":scope > .bubble-row").length;
  const agentsVisibleAtBottom = countVisibleContentRows(agentsScroller, agentsCol);
  const agentsDeltas = measureUserRightDeltas(agentsScroller, agentsCol);
  agentsScroller.scrollTop = Math.max(0, agentsScroller.scrollTop - 1200);
  agentsScroller.dispatchEvent(new Event("scroll"));
  await waitFrames(4);
  const agentsVisibleAfterScrollUp = countVisibleContentRows(agentsScroller, agentsCol);
  const agentsDeltasAfterScrollUp = measureUserRightDeltas(agentsScroller, agentsCol);
  agentsRoot.unmount();

  return {
    shortMaxDelta: Math.max(0, ...shortDeltas.map((d) => d.bubbleRightDelta)),
    shortCount: shortDeltas.length,
    ...longStats,
    nestedVirtualWindows,
    directBubbleChildren,
    agentsVisibleAtBottom,
    agentsVisibleAfterScrollUp,
    agentsMaxDelta: Math.max(0, ...agentsDeltas.map((d) => d.bubbleRightDelta)),
    agentsScrollUpMaxDelta: Math.max(0, ...agentsDeltasAfterScrollUp.map((d) => d.bubbleRightDelta)),
  };
};
`;

  await runRendererProbe(
    t,
    {
      entry,
      entries: [
        "src/components/ChatTimeline.tsx",
        "src/components/chatTimelineVirtualizer.ts",
        "src/components/PocketUI.tsx",
        "src/lib/useChatWindow.ts",
      ],
    },
    async (page) => {
      await page.send("Emulation.setDeviceMetricsOverride", {
        width: 1200,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const out = (await page.evalJson("window.run()")) as Record<string, unknown>;
      assert.ok((out.shortCount as number) >= 4, "short timeline should render user rows");
      assert.ok(
        (out.shortMaxDelta as number) <= 4,
        `short non-virtualized user bubble must align flush-right (<=4px), got ${out.shortMaxDelta}px`,
      );
      assert.equal(
        out.longInitialEnd,
        99,
        `standalone virtualized timeline must keep tail row 99 anchored before first scroll event, got ${out.longInitialEnd}`,
      );
      assert.ok(
        (out.longVisibleImmediatelyAfterPin as number) >= 2,
        `standalone virtualized timeline must show >=2 rows immediately upon bottom pin (zero blank flash), got ${out.longVisibleImmediatelyAfterPin}`,
      );
      assert.ok(
        (out.longVisibleAfterPinSettle as number) >= 2,
        `standalone virtualized timeline must show >=2 rows after settle, got ${out.longVisibleAfterPinSettle}`,
      );
      assert.ok(
        (out.longMinVisibleDuringScroll as number) >= 2,
        `standalone virtualized timeline must never go blank during scrolling, min visible=${out.longMinVisibleDuringScroll}`,
      );
      assert.equal(out.longTopHasRowZero, true, "scrolling to top must mount row 0");
      assert.ok(
        (out.longMaxDelta as number) <= 4,
        `standalone virtualized user bubble must align flush-right (<=4px), got ${out.longMaxDelta}px (sample=${JSON.stringify(out.longSample)})`,
      );
      assert.ok(
        (out.roCountAfterAppends as number) <= 2,
        `expected at most 2 ResizeObservers total (1 scrollEl + 1 shared rows observer), got ${out.roCountAfterAppends}`,
      );
      assert.equal(
        out.scrollAddsDeltaOnAppends,
        0,
        `appending streaming rows must not tear down / re-attach scroll listener, got ${out.scrollAddsDeltaOnAppends} extra adds`,
      );
      assert.equal(
        out.nestedVirtualWindows,
        0,
        "AgentsView useChatWindow must never nest a second .chat-virtual-window inside .t3-chat-column",
      );
      assert.ok(
        (out.directBubbleChildren as number) >= 20,
        `useChatWindow requires direct .bubble-row children inside .t3-chat-column, got ${out.directBubbleChildren}`,
      );
      assert.ok(
        (out.agentsVisibleAtBottom as number) >= 2,
        `AgentsView windowed timeline must display rows at bottom, got ${out.agentsVisibleAtBottom}`,
      );
      assert.ok(
        (out.agentsVisibleAfterScrollUp as number) >= 2,
        `AgentsView windowed timeline must display rows after scrolling up, got ${out.agentsVisibleAfterScrollUp}`,
      );
      assert.ok(
        (out.agentsMaxDelta as number) <= 4,
        `AgentsView windowed user bubble must align flush-right (<=4px), got ${out.agentsMaxDelta}px`,
      );
      assert.ok(
        (out.agentsScrollUpMaxDelta as number) <= 4,
        `AgentsView windowed user bubble after scroll up must align flush-right (<=4px), got ${out.agentsScrollUpMaxDelta}px`,
      );
    },
  );
});
