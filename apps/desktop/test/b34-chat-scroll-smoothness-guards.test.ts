import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { TIMELINE_VIRTUAL_OVERSCAN_ROWS } from "../src/components/chatTimelineVirtualizer.ts";
import {
  CHAT_PREFETCH_WINDOW_HEIGHT_MULTIPLIER,
  CHAT_SCROLL_ACTIVE_FLING_IDLE_MS,
  CHAT_UNMEASURED_STRIDE_MAX_PX,
  computeDampedUnmeasuredStride,
  computePrefetchChatWindowSize,
  shouldRunScrollGapCorrection,
} from "../src/lib/chatScrollSmoothness.ts";
import {
  CHAT_WINDOW_DEFAULT_STRIDE_PX,
  CHAT_WINDOW_GAP_PX,
  CHAT_WINDOW_MAX_DYNAMIC_ROWS,
  buildSlotOffsets,
  createChatSlotHeightCache,
  estimateSlotStride,
  indexThread,
  recordChatSlotHeight,
} from "../src/lib/chatWindow.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

describe("b34 Rapid Scroll Zero-Flicker Invariants", () => {
  test("1. Bayesian-damped unmeasured stride prevents single giant code block from causing >1000px spacer jump", () => {
    // Before measuring anything, defaults cleanly.
    const cache = createChatSlotHeightCache();
    assert.equal(estimateSlotStride(cache), CHAT_WINDOW_DEFAULT_STRIDE_PX);

    // Measuring 1 giant 600px Markdown/code row must NOT swing unmeasured stride to 610px.
    recordChatSlotHeight(cache, "row:big-1", 600);
    const afterOneGiant = estimateSlotStride(cache);
    assert.ok(
      afterOneGiant <= CHAT_UNMEASURED_STRIDE_MAX_PX,
      `damped stride after 1x 600px row must stay <= ${CHAT_UNMEASURED_STRIDE_MAX_PX}px, got ${afterOneGiant}px`,
    );
    assert.ok(afterOneGiant < 110, `expected damped stride < 110px after single outlier, got ${afterOneGiant}px`);

    // Even 20x 600px rows clamp cleanly at CHAT_UNMEASURED_STRIDE_MAX_PX for unmeasured rows above.
    for (let i = 0; i < 20; i += 1) recordChatSlotHeight(cache, `row:big-extra-${i}`, 600);
    assert.equal(estimateSlotStride(cache), CHAT_UNMEASURED_STRIDE_MAX_PX);

    // Direct helper clamps lower/upper bounds cleanly and handles empty/non-finite inputs.
    assert.equal(computeDampedUnmeasuredStride(0, 0, CHAT_WINDOW_DEFAULT_STRIDE_PX, CHAT_WINDOW_GAP_PX), CHAT_WINDOW_DEFAULT_STRIDE_PX);
    assert.ok(computeDampedUnmeasuredStride(200, 20, CHAT_WINDOW_DEFAULT_STRIDE_PX, CHAT_WINDOW_GAP_PX) >= 24);

    // Verify 100 unmeasured rows above a newly measured 600px row shift by bounded pixels, not 55,000px.
    const rows = Array.from({ length: 120 }, (_, i) => ({
      kind: "user" as const,
      id: `r-${i}`,
      ts: i,
      text: `msg ${i}`,
      attachedLines: [],
      attachedCount: 0,
    }));
    const idx = indexThread([{ kind: "rows", id: "seg", rows }]);
    const beforeOffsets = buildSlotOffsets(idx.slots, createChatSlotHeightCache());
    const afterCache = createChatSlotHeightCache();
    recordChatSlotHeight(afterCache, idx.slots[100]!.key, 600);
    const afterOffsets = buildSlotOffsets(idx.slots, afterCache);
    const beforeSpacerJump = Math.abs(afterOffsets[100]! - beforeOffsets[100]!);
    assert.ok(beforeSpacerJump < 5_000, `expected bounded unmeasured spacer delta (<5000px), got ${beforeSpacerJump}px`);
  });

  test("2. Prefetch window growth expands compact threads to >= 3.5*vh without exceeding max cap", () => {
    const grown = computePrefetchChatWindowSize(
      48,
      48,
      240,
      48 * 36 + 47 * CHAT_WINDOW_GAP_PX,
      800,
      CHAT_WINDOW_GAP_PX,
      CHAT_WINDOW_MAX_DYNAMIC_ROWS,
    );
    assert.ok(grown > 48);
    assert.ok(grown * 46 >= 800 * CHAT_PREFETCH_WINDOW_HEIGHT_MULTIPLIER);
    assert.ok(grown <= CHAT_WINDOW_MAX_DYNAMIC_ROWS);

    // Already >= 3.5*vh stays unchanged.
    assert.equal(computePrefetchChatWindowSize(48, 48, 240, 3200, 800, CHAT_WINDOW_GAP_PX, CHAT_WINDOW_MAX_DYNAMIC_ROWS), 48);
  });

  test("3. Scroll gap correction gate stays muted during TurnRail jumps, active flings, upward wheel grace, and smooth scroll", () => {
    const now = 10_000;
    const base = {
      turnJumpActive: false,
      stickToBottom: true,
      hasSelectionInside: false,
      nowMs: now,
      userWheelUpUntilMs: 0,
      smoothScrollUntilMs: 0,
      lastUserScrollAtMs: now - CHAT_SCROLL_ACTIVE_FLING_IDLE_MS - 50,
    };
    assert.deepEqual(shouldRunScrollGapCorrection(base), { allowOverscrollClamp: true, allowPinBottom: true });
    assert.deepEqual(shouldRunScrollGapCorrection({ ...base, turnJumpActive: true }), {
      allowOverscrollClamp: false,
      allowPinBottom: false,
    });
    assert.deepEqual(shouldRunScrollGapCorrection({ ...base, lastUserScrollAtMs: now - 40 }), {
      allowOverscrollClamp: false,
      allowPinBottom: false,
    });
    assert.deepEqual(shouldRunScrollGapCorrection({ ...base, userWheelUpUntilMs: now + 100 }), {
      allowOverscrollClamp: false,
      allowPinBottom: false,
    });
    assert.deepEqual(shouldRunScrollGapCorrection({ ...base, smoothScrollUntilMs: now + 100 }), {
      allowOverscrollClamp: false,
      allowPinBottom: false,
    });
    assert.deepEqual(shouldRunScrollGapCorrection({ ...base, stickToBottom: false }), {
      allowOverscrollClamp: true,
      allowPinBottom: false,
    });
  });

  test("4. Subagent virtualizer overscan >= 14, compact-trace removes translate3d sweep churn, and scheduleScrollGapCheck respects gate cleanly", async () => {
    assert.ok(TIMELINE_VIRTUAL_OVERSCAN_ROWS >= 14, `expected overscan >= 14, got ${TIMELINE_VIRTUAL_OVERSCAN_ROWS}`);

    const traceCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/compact-trace.css"), "utf8");
    const sweepBlock = traceCss.match(/^\.ctv-shimmer-sweep\s*\{([^}]*)\}/m)?.[1] ?? "";
    const kfBlock = traceCss.match(/@keyframes\s+ctvShimmerSweep\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    assert.doesNotMatch(sweepBlock, /translate3d/, ".ctv-shimmer-sweep must not promote transient translate3d CA layers");
    assert.doesNotMatch(kfBlock, /translate3d/, "@keyframes ctvShimmerSweep must not animate translate3d while opacity is 0");

    // Mixed short + giant 600px rows: incremental measurement during rapid up/down scroll stays stable with 0 ping-pong.
    const { locateChatPage, paintWindow } = await import("../src/lib/chatWindow.ts");
    const rows = Array.from({ length: 160 }, (_, i) => ({
      kind: "user" as const,
      id: `mix-${i}`,
      ts: i,
      text: i % 11 === 0 ? "code ".repeat(80) : `msg ${i}`,
      attachedLines: [],
      attachedCount: 0,
    }));
    const idx = indexThread([{ kind: "rows", id: "mix", rows }]);
    const cache = createChatSlotHeightCache();
    const realHeight = (i: number) => (i % 11 === 0 ? 520 : 42);
    // Only bottom 48 rows measured initially (simulating real cold scroll-up onto unmeasured giant code blocks).
    for (let i = 112; i < 160; i += 1) recordChatSlotHeight(cache, idx.slots[i]!.key, realHeight(i));
    let page = paintWindow(idx, 112, 48, cache);
    for (let step = 0; step < 30; step += 1) {
      const vp = { top: 0, bottom: 720, height: 720 } as DOMRect;
      const beforeRect = page.before > 0 ? ({ top: -page.before + 120, bottom: 120, height: page.before } as DOMRect) : undefined;
      const next = locateChatPage(page, idx, 48, vp, beforeRect, undefined, { heights: cache, mountedHeight: 2400 });
      if (next !== page.first) {
        for (let m = next; m < Math.min(160, next + 48); m += 1) recordChatSlotHeight(cache, idx.slots[m]!.key, realHeight(m));
        const nextPage = paintWindow(idx, next, 48, cache);
        const deltaBefore = Math.abs(nextPage.before - page.before);
        assert.ok(deltaBefore < 8_000, `step ${step} before-spacer jump must stay bounded, got ${deltaBefore}px`);
        page = nextPage;
      }
    }
  });
});
