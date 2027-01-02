import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  resetPerfTelemetryForTest,
  startDesktopPerfTelemetry,
} from "../src/lib/perfTelemetry.ts";
import {
  CONTINUOUS_RAF_SLEEP_JUMP_GUARD_MS,
  TIMER_DRIFT_POLL_INTERVAL_MS,
  startTimerDriftLongTaskDetector,
} from "../src/lib/perfTelemetrySamplers.ts";
import {
  getMermaidDiagramRenderer,
  registerMermaidDiagramRenderer,
  subscribeMermaidDiagramRenderer,
  useMermaidDiagramRenderer,
} from "../src/lib/mermaidRendererRegistry.ts";

test("startDesktopPerfTelemetry never spins a continuous requestAnimationFrame loop when longTaskSupported === false", (t) => {
  resetPerfTelemetryForTest();
  let rafCalls = 0;
  let nextTimerId = 1;
  const activeIntervals = new Set<number>();
  const activeTimeouts = new Set<number>();
  const browser = Object.assign(new EventTarget(), {
    innerWidth: 1440,
    innerHeight: 900,
    setTimeout() {
      const id = nextTimerId++;
      activeTimeouts.add(id);
      return id;
    },
    clearTimeout(id: number) {
      activeTimeouts.delete(id);
    },
    setInterval() {
      const id = nextTimerId++;
      activeIntervals.add(id);
      return id;
    },
    clearInterval(id: number) {
      activeIntervals.delete(id);
    },
  });

  const globals = {
    window: browser,
    PerformanceObserver: { supportedEntryTypes: ["mark", "measure"] },
    requestAnimationFrame() {
      rafCalls += 1;
      return rafCalls;
    },
    cancelAnimationFrame() {},
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() =>
      old ? Object.defineProperty(globalThis, key, old) : Reflect.deleteProperty(globalThis, key),
    );
  }

  const stop = startDesktopPerfTelemetry();
  try {
    assert.equal(rafCalls, 0, "startup must schedule zero continuous RAF frames on WKWebView");
    browser.dispatchEvent(new Event("pointerdown"));
    browser.dispatchEvent(new Event("keydown"));
    browser.dispatchEvent(new Event("wheel"));
    browser.dispatchEvent(new Event("focus"));
    assert.equal(
      rafCalls,
      0,
      "user input and focus events must not spin an always-on 120Hz RAF loop",
    );
  } finally {
    stop();
    resetPerfTelemetryForTest();
  }
  assert.equal(activeIntervals.size, 0, "all telemetry intervals must clear cleanly on stop");
  assert.equal(activeTimeouts.size, 0, "all telemetry timeouts must clear cleanly on stop");
});

test("startTimerDriftLongTaskDetector measures >=50ms/>=100ms/>=250ms stalls, ignores sleep jumps, and pauses to 0Hz when idle", () => {
  let active = true;
  let clockMs = 1_000;
  let tickCb: (() => void) | null = null;
  let intervalArmed = false;
  let clearedCount = 0;

  const detector = startTimerDriftLongTaskDetector({
    isActive: () => active,
    intervalMs: TIMER_DRIFT_POLL_INTERVAL_MS,
    now: () => clockMs,
    setIntervalFn: (cb) => {
      tickCb = cb;
      intervalArmed = true;
      return 42;
    },
    clearIntervalFn: () => {
      intervalArmed = false;
      clearedCount += 1;
    },
  });

  assert.equal(intervalArmed, true);
  assert.ok(tickCb, "timer-drift interval should register callback");

  // 1) Normal tick (0ms drift)
  clockMs += TIMER_DRIFT_POLL_INTERVAL_MS;
  tickCb();
  // 2) 65ms stall (>=50ms)
  clockMs += TIMER_DRIFT_POLL_INTERVAL_MS + 65;
  tickCb();
  // 3) 140ms stall (>=50ms, >=100ms)
  clockMs += TIMER_DRIFT_POLL_INTERVAL_MS + 140;
  tickCb();
  // 4) 320ms stall (>=50ms, >=100ms, >=250ms)
  clockMs += TIMER_DRIFT_POLL_INTERVAL_MS + 320;
  tickCb();
  // 5) OS sleep jump (ignored)
  clockMs += TIMER_DRIFT_POLL_INTERVAL_MS + CONTINUOUS_RAF_SLEEP_JUMP_GUARD_MS + 500;
  tickCb();

  const snap = detector.drain();
  assert.equal(snap.continuousSampledFrames, 4);
  assert.equal(snap.continuousLongFrames50ms, 3);
  assert.equal(snap.continuousLongFrames100ms, 2);
  assert.equal(snap.continuousLongFrames250ms, 1);
  assert.equal(snap.continuousMaxFrameMs, 320);

  // Idle pause immediately clears the interval (0Hz wakeups when idle).
  active = false;
  tickCb();
  assert.equal(intervalArmed, false, "detector must pause interval to 0Hz once inactive");
  assert.ok(clearedCount >= 1);

  detector.stop();
  assert.equal(detector.drain().continuousSampledFrames, 0);
});

test("mermaidRendererRegistry hoists a stable module-level subscribe function with zero re-subscribe churn", () => {
  assert.equal(typeof subscribeMermaidDiagramRenderer, "function");
  let notified = 0;
  const off = subscribeMermaidDiagramRenderer(() => {
    notified += 1;
  });
  const prev = getMermaidDiagramRenderer();
  const ProbeRenderer = ({ code }: { code: string }) => h("pre", null, code);
  try {
    registerMermaidDiagramRenderer(ProbeRenderer);
    assert.equal(notified, 1);
    function Consumer() {
      const Renderer = useMermaidDiagramRenderer();
      return Renderer ? h(Renderer, { code: "graph TD;A-->B" }) : null;
    }
    const html = renderToStaticMarkup(h(Consumer));
    assert.ok(html.includes("graph TD;A--&gt;B"));
  } finally {
    off();
    if (prev) registerMermaidDiagramRenderer(prev);
  }
});
