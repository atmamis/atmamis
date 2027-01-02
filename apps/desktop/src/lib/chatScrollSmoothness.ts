/**
 * Rapid-scroll smoothness & zero-flicker invariants for ChatUI (`useChatWindow`, `chatWindow`,
 * and `AgentsView`).
 *
 * Eliminates the 4 WKWebView / Chromium rapid alternating scroll-flicker mechanisms:
 * 1. Bayesian-damped unmeasured slot stride estimation so measuring a single tall code block
 *    never swings `page.before` by thousands of pixels in one frame.
 * 2. Expanded prefetch buffer (`3.5 * vh`) and wider shift trigger so fast trackpad flings
 *    advance the mounted window smoothly BEFORE exposing blank spacers.
 * 3. Strict separation between active user scroll frames (capture-only, zero `scrollTop` yanks)
 *    and DOM-mutation layout/resize frames (single-pass anchor restore with echo suppression).
 * 4. Turn-jump gate (`turnJumpActive`) pausing window shifts, auto-pin reconciliation, and
 *    120ms bottom-gap timers while `ChatTurnRail` executes a smooth or cross-window jump.
 */

/** Prior pseudo-observations anchoring unmeasured row stride against single-block height spikes. */
export const CHAT_UNMEASURED_STRIDE_PRIOR_WEIGHT = 12;
/** Lower clamp (px) for damped unmeasured slot stride (matches compact row + gap). */
export const CHAT_UNMEASURED_STRIDE_MIN_PX = 24;
/** Upper clamp (px) for damped unmeasured slot stride so tall code blocks never inflate unmeasured spacers. */
export const CHAT_UNMEASURED_STRIDE_MAX_PX = 140;
/** Prefetch mounted height target relative to viewport height during active scrolling. */
export const CHAT_PREFETCH_WINDOW_HEIGHT_MULTIPLIER = 3.5;
/** Active fling quiet window (ms) before delayed bottom-gap settlement may touch `scrollTop`. */
export const CHAT_SCROLL_ACTIVE_FLING_IDLE_MS = 180;

/**
 * Computes a Bayesian-damped, bounded stride estimate for UNMEASURED slots.
 * Prevents measuring 1–2 large Markdown/code rows (300–600px) from swinging the entire
 * unmeasured `page.before` spacer by thousands of pixels on a single scroll frame.
 */
export function computeDampedUnmeasuredStride(
  measuredSum: number,
  measuredCount: number,
  defaultStridePx: number,
  gapPx: number,
): number {
  if (!Number.isFinite(measuredCount) || measuredCount <= 0 || !Number.isFinite(measuredSum)) {
    return defaultStridePx;
  }
  const priorSum = CHAT_UNMEASURED_STRIDE_PRIOR_WEIGHT * defaultStridePx;
  const observedTotalWithGaps = measuredSum + measuredCount * gapPx;
  const blended = Math.round((priorSum + observedTotalWithGaps) / (CHAT_UNMEASURED_STRIDE_PRIOR_WEIGHT + measuredCount));
  return Math.max(CHAT_UNMEASURED_STRIDE_MIN_PX, Math.min(CHAT_UNMEASURED_STRIDE_MAX_PX, blended));
}

/**
 * Computes an expanded mounted row count for `useChatWindow` so rapid trackpad flings have
 * `>= 3.5 * vh` of pre-mounted content above/below the viewport before hitting a virtual spacer.
 */
export function computePrefetchChatWindowSize(
  currentSize: number,
  mountedCount: number,
  totalSlots: number,
  mountedHeightPx: number,
  viewportHeightPx: number,
  gapPx: number,
  maxDynamicRows: number,
): number {
  if (
    viewportHeightPx <= 0 ||
    mountedHeightPx <= 0 ||
    mountedCount <= 0 ||
    currentSize >= totalSlots ||
    mountedHeightPx >= viewportHeightPx * CHAT_PREFETCH_WINDOW_HEIGHT_MULTIPLIER
  ) {
    return currentSize;
  }
  const avgStride = Math.max(
    CHAT_UNMEASURED_STRIDE_MIN_PX,
    (mountedHeightPx + gapPx) / mountedCount,
  );
  const needed = Math.ceil((viewportHeightPx * CHAT_PREFETCH_WINDOW_HEIGHT_MULTIPLIER) / avgStride);
  const cap = Math.min(totalSlots, maxDynamicRows);
  return Math.max(currentSize, Math.min(cap, needed));
}

export interface ScrollGapCorrectionGateInput {
  turnJumpActive: boolean;
  stickToBottom: boolean;
  hasSelectionInside: boolean;
  nowMs: number;
  userWheelUpUntilMs: number;
  smoothScrollUntilMs: number;
  lastUserScrollAtMs: number;
}

/**
 * Returns whether the delayed 120ms layout-gap check is permitted to clamp/pin `scrollTop`.
 * Never runs during TurnRail jumps, active fling gestures, upward wheel grace, or smooth scroll.
 */
export function shouldRunScrollGapCorrection(input: ScrollGapCorrectionGateInput): {
  allowOverscrollClamp: boolean;
  allowPinBottom: boolean;
} {
  if (input.turnJumpActive) {
    return { allowOverscrollClamp: false, allowPinBottom: false };
  }
  const inActiveFling = input.nowMs - input.lastUserScrollAtMs < CHAT_SCROLL_ACTIVE_FLING_IDLE_MS;
  const inWheelUpGrace = input.nowMs < input.userWheelUpUntilMs;
  const inSmoothScroll = input.nowMs < input.smoothScrollUntilMs;
  if (inActiveFling || inWheelUpGrace || inSmoothScroll) {
    return { allowOverscrollClamp: false, allowPinBottom: false };
  }
  return {
    allowOverscrollClamp: true,
    allowPinBottom: input.stickToBottom && !input.hasSelectionInside,
  };
}

/** Schedules the delayed post-layout gap settlement timer gated by `shouldRunScrollGapCorrection`. */
export function scheduleScrollGapCheck(opts: {
  delayMs: number;
  slopPx: number;
  getScrollEl: () => HTMLDivElement | null;
  readGate: (el: HTMLDivElement) => ScrollGapCorrectionGateInput;
  computeOverscroll: (scrollTop: number, scrollHeight: number, clientHeight: number) => number;
  clampAndPinBottom: (el: HTMLDivElement) => void;
  onReportGap: () => void;
}): () => void {
  let gapRaf = 0;
  const gapTimer = window.setTimeout(() => {
    gapRaf = requestAnimationFrame(() => {
      gapRaf = 0;
      const cur = opts.getScrollEl();
      if (cur && cur.clientHeight > 0) {
        const gate = shouldRunScrollGapCorrection(opts.readGate(cur));
        const overscroll = opts.computeOverscroll(cur.scrollTop, cur.scrollHeight, cur.clientHeight);
        if (gate.allowOverscrollClamp && overscroll > opts.slopPx) {
          opts.clampAndPinBottom(cur);
        } else if (gate.allowPinBottom && Math.max(0, cur.scrollHeight - cur.scrollTop - cur.clientHeight) > 0) {
          opts.clampAndPinBottom(cur);
        }
      }
      opts.onReportGap();
    });
  }, opts.delayMs);
  return () => {
    window.clearTimeout(gapTimer);
    if (gapRaf) cancelAnimationFrame(gapRaf);
  };
}
