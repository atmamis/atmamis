/**
 * Permanent Full-App Page Crawler & Zero-Crash QA Gate (`v0.3.46-beta.34`).
 *
 * Boots the real compiled `<App />` production bundle (matching what Tauri loads)
 * against a live loopback HTTP + WebSocket Mock Relay in real headless Chromium across
 * Desktop (`1440x900` Light + Dark) and Mobile H5 (`390x844` Light + Dark), plus an
 * unminified Vite dev deep crash-guard pass (producing exact React component stacks on
 * any regression).
 *
 * Zero-tolerance assertions on EVERY screen, tab, sub-tab, drawer, popover, and modal:
 * - 0 React ErrorBoundary renders (`界面渲染出错` / `Minified React error` / `Maximum update depth`)
 * - 0 uncaught `pageerror` exceptions
 * - 0 `console.error` messages
 * - 0 blank/collapsed screens (`document.body.innerText.trim().length > 0`)
 * - Visible Agent ChatUI rows + smooth scroll + flush-right user bubble alignment (`<= 4px`)
 * - Non-main Project Assistant -> Companion Phone Journal (`assistant-phone-tab-journal`) &
 *   `PortalViewerModal` on fresh empty `windowsByHost` (zero React #185)
 * - Project Assistant live streaming thinking/steps/text visibility
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { findHeadlessChromeBinary } from "./_headlessBrowserHelper.mjs";
import { launchRenderer, runRendererProbe } from "./_v0347Renderer.mjs";
import {
  ensureFreshProductionDistDir,
  startCrawlerMockRelay,
  startStaticDistServer,
} from "./_crawlerMockRelay.mjs";

const DESKTOP_WIDTH_PX = 1440;
const DESKTOP_HEIGHT_PX = 900;
const MOBILE_WIDTH_PX = 390;
const MOBILE_HEIGHT_PX = 844;
const BOOT_WAIT_TIMEOUT_MS = 25_000;
const STEP_WAIT_TIMEOUT_MS = 12_000;
const MIN_BOOT_TEXT_LEN = 20;
const MIN_SCREEN_TEXT_LEN = 10;
const MODE_SWITCH_CYCLES = 4;
const EXPECTED_DESKTOP_SETTINGS_SECTIONS = 14;
const EXPECTED_MOBILE_DOCK_TABS = 4;
const USER_BUBBLE_RIGHT_TOLERANCE_PX = 4;
const VIRTUALIZED_CHAT_ROW_PAIRS = 42;
const SCROLL_PROBE_STEPS = 5;
const MAX_ALLOWED_SCROLL_LONG_TASKS = 4;
const LONG_TASK_THRESHOLD_MS = 120;
const SETTLE_RAF_COUNT = 3;
const ANIM_STABILITY_SAMPLE_MS = 520;
const MAX_ALLOWED_TEXT_BOUNCE_PX = 0.5;
const MAX_ALLOWED_BASELINE_DELTA_PX = 2.0;

const BOUNDARY_ERROR_RE = /界面渲染出错|Minified React error|Maximum update depth|加载出错/i;

function buildSessionSeedScript(relayUrl: string, theme: "light" | "dark", mobile: boolean): string {
  const session = {
    server: relayUrl,
    token: "qa-crawler-bearer-token",
    deviceId: "dev-viewer-qa",
    deviceName: mobile ? "QA Mobile" : "QA Desktop",
  };
  const settings = {
    server: relayUrl,
    deviceId: "dev-viewer-qa",
    deviceName: mobile ? "QA Mobile" : "QA Desktop",
    theme,
    textScale: 1,
    mobileUiV3: true,
    tutorialStatus: 2,
    defaultAgentMode: "chat",
    notifications: false,
  };
  const serverProfiles = {
    profiles: [
      {
        server: relayUrl,
        label: "QA Loopback Relay",
        mode: "lan",
        account: { kind: "self_hosted_default", label: "自建账号" },
        deviceId: "dev-viewer-qa",
        deviceName: "QA Desktop",
        token: "qa-crawler-bearer-token",
        lastConnectedAt: Date.now(),
        lastKnownHosts: [
          {
            id: "host-mac",
            name: "Work Mac",
            platform: "darwin",
            online: true,
            version: "0.3.46-beta.34",
            capabilities: { serverMigration: true },
            lastSeenAt: Date.now(),
          },
        ],
      },
      {
        server: "https://target.pocket.example.com",
        label: "Target Example Relay",
        mode: "relay",
        account: { kind: "self_hosted_default", label: "目标自建" },
        deviceId: "dev-viewer-target",
        deviceName: "QA Target",
        token: "qa-target-token",
        lastConnectedAt: Date.now(),
        lastKnownHosts: [],
      },
    ],
    pendingOffline: [],
  };
  return `(() => {
    localStorage.clear();
    localStorage.setItem("herdr-pocket-client-session-v1", ${JSON.stringify(JSON.stringify(session))});
    localStorage.setItem("herdr-pocket-client-prefs-v1", ${JSON.stringify(JSON.stringify(settings))});
    localStorage.setItem("atmamis-server-profiles-v1", ${JSON.stringify(JSON.stringify(serverProfiles))});
  })()`;
}

async function settleFrames(page: Awaited<ReturnType<typeof launchRenderer>>, frames = SETTLE_RAF_COUNT): Promise<void> {
  await page.evalJson(`new Promise((resolve) => {
    let left = ${frames};
    const tick = () => {
      left -= 1;
      if (left <= 0) resolve(true);
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })`);
}

async function assertCleanScreen(
  page: Awaited<ReturnType<typeof launchRenderer>>,
  stepName: string,
): Promise<{ textLen: number }> {
  await settleFrames(page);
  const snap = (await page.evalJson(`(() => {
    const text = document.body ? document.body.innerText : "";
    const trimmed = text.trim();
    const boundaryEl = document.querySelector(".err-boundary-title");
    return {
      textLen: trimmed.length,
      boundaryTitle: boundaryEl ? (boundaryEl.textContent || "").trim() : "",
      snippet: trimmed.slice(0, 500),
    };
  })()`)) as { textLen: number; boundaryTitle: string; snippet: string };

  assert.equal(
    page.pageErrors.length,
    0,
    `[${stepName}] unexpected uncaught pageErrors: ${JSON.stringify(page.pageErrors)}`,
  );
  assert.equal(
    page.consoleErrors.length,
    0,
    `[${stepName}] unexpected console.error messages: ${JSON.stringify(page.consoleErrors)}`,
  );
  assert.equal(
    snap.boundaryTitle,
    "",
    `[${stepName}] React ErrorBoundary rendered: ${snap.boundaryTitle} | ${snap.snippet}`,
  );
  assert.equal(
    BOUNDARY_ERROR_RE.test(snap.snippet),
    false,
    `[${stepName}] render-error banner text detected: ${snap.snippet}`,
  );
  assert.ok(
    snap.textLen >= MIN_SCREEN_TEXT_LEN,
    `[${stepName}] screen rendered blank/empty (textLen=${snap.textLen})`,
  );
  return { textLen: snap.textLen };
}

async function assertZeroClippingAndOcclusion(
  page: Awaited<ReturnType<typeof launchRenderer>>,
  stepName: string,
  selector: string,
): Promise<{ checked: number }> {
  const report = (await page.evalJson(`(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const clipped = [];
    const occluded = [];
    let checked = 0;
    const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
    for (const el of els) {
      if (el.closest(".is-hidden, [hidden], [aria-hidden='true']")) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0 || cs.pointerEvents === "none") continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
      checked += 1;
      const id = (el.getAttribute("data-testid") || el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 28);
      if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) {
        clipped.push({ id, left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), vw, vh });
      }
      const cx = Math.max(0, Math.min(vw - 1, r.left + r.width / 2));
      const cy = Math.max(0, Math.min(vh - 1, r.top + r.height / 2));
      const hit = document.elementFromPoint(cx, cy);
      if (hit && !(hit === el || el.contains(hit) || hit.contains(el))) {
        occluded.push({ id, hitTag: hit.tagName, hitTestId: hit.getAttribute("data-testid") || "" });
      }
    }
    return { checked, clipped, occluded };
  })()`)) as { checked: number; clipped: unknown[]; occluded: unknown[] };

  assert.deepEqual(report.clipped, [], `[${stepName}] clipped controls detected: ${JSON.stringify(report.clipped)}`);
  assert.deepEqual(report.occluded, [], `[${stepName}] occluded controls detected: ${JSON.stringify(report.occluded)}`);
  return { checked: report.checked };
}

async function inspectChatTimelineGeometryAndScroll(
  page: Awaited<ReturnType<typeof launchRenderer>>,
  label: string,
): Promise<{
  visibleBubbles: number;
  virtualized: boolean;
  maxUserRightDeltaPx: number;
  longTaskCount: number;
}> {
  const result = (await page.evalJson(`(async () => {
    const scrollCandidates = [...document.querySelectorAll(".chat-scroll")].filter((el) => {
      if (el.closest(".is-hidden")) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const scrollEl = scrollCandidates[scrollCandidates.length - 1] || document.querySelector(".chat-scroll");
    if (!scrollEl) return { found: false };
    const colEl = scrollEl.querySelector(".t3-chat-column") || scrollEl;
    const virtEl = scrollEl.querySelector('[data-testid="chat-timeline-virtual-window"]');

    const measureBubbles = () => {
      const colStyle = getComputedStyle(colEl);
      const colRect = colEl.getBoundingClientRect();
      const padRight = parseFloat(colStyle.paddingRight) || 0;
      const expectedRight = colRect.right - padRight;
      const userRows = [...scrollEl.querySelectorAll(".bubble-row.user")];
      let maxDelta = 0;
      let measuredUsers = 0;
      for (const row of userRows) {
        const bubble = row.querySelector(".bubble.user") || row;
        const r = bubble.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        measuredUsers += 1;
        const delta = Math.abs(expectedRight - r.right);
        if (delta > maxDelta) maxDelta = delta;
      }
      const allBubbles = [...scrollEl.querySelectorAll("[data-turn-row-id], .bubble, .bubble-row, .asst-body, .t3-asst-msg")].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && (el.textContent || "").trim().length > 0;
      });
      const scrollRect = scrollEl.getBoundingClientRect();
      const inViewportRows = [...scrollEl.querySelectorAll("[data-turn-row-id], .bubble-row")].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.bottom > scrollRect.top && r.top < scrollRect.bottom;
      });
      return { visibleBubbles: allBubbles.length, inViewportCount: inViewportRows.length, measuredUsers, maxDelta, expectedRight };
    };

    const initial = measureBubbles();
    let longTasks = 0;
    const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    for (let step = 0; step <= ${SCROLL_PROBE_STEPS}; step += 1) {
      const t0 = performance.now();
      scrollEl.scrollTop = Math.round((maxScroll * step) / ${SCROLL_PROBE_STEPS});
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const elapsed = performance.now() - t0;
      if (elapsed > ${LONG_TASK_THRESHOLD_MS}) longTasks += 1;
    }
    const afterScroll = measureBubbles();
    return {
      found: true,
      visibleBubbles: Math.max(initial.visibleBubbles, afterScroll.visibleBubbles),
      inViewportBottomCount: afterScroll.inViewportCount,
      measuredUsers: Math.max(initial.measuredUsers, afterScroll.measuredUsers),
      virtualized: Boolean(virtEl),
      maxUserRightDeltaPx: Math.round(Math.max(initial.maxDelta, afterScroll.maxDelta) * 10) / 10,
      longTaskCount: longTasks,
    };
  })()`)) as {
    found: boolean;
    visibleBubbles: number;
    inViewportBottomCount: number;
    measuredUsers: number;
    virtualized: boolean;
    maxUserRightDeltaPx: number;
    longTaskCount: number;
  };

  assert.equal(result.found, true, `[${label}] expected .chat-scroll container to be mounted`);
  assert.ok(result.visibleBubbles > 0, `[${label}] expected visible chat bubbles in .chat-scroll, got 0`);
  assert.ok(
    result.inViewportBottomCount > 0,
    `[${label}] bottom scroll viewport rendered blank (0 visible rows inside .chat-scroll viewport)`,
  );
  assert.ok(result.measuredUsers > 0, `[${label}] expected at least one visible .bubble-row.user`);
  assert.ok(
    result.maxUserRightDeltaPx <= USER_BUBBLE_RIGHT_TOLERANCE_PX,
    `[${label}] user message bubble misaligned from chat column right edge: delta=${result.maxUserRightDeltaPx}px (max ${USER_BUBBLE_RIGHT_TOLERANCE_PX}px, virtualized=${result.virtualized})`,
  );
  assert.ok(
    result.longTaskCount <= MAX_ALLOWED_SCROLL_LONG_TASKS,
    `[${label}] excessive scroll jank long tasks: ${result.longTaskCount}`,
  );
  return {
    visibleBubbles: result.visibleBubbles,
    virtualized: result.virtualized,
    maxUserRightDeltaPx: result.maxUserRightDeltaPx,
    longTaskCount: result.longTaskCount,
  };
}

describe("b34 Full-App Page Crawler & Zero-Crash QA Gate", () => {
  let sharedDist: { distDir: string; cleanup: () => void } | null = null;
  let sharedStatic: Awaited<ReturnType<typeof startStaticDistServer>> | null = null;

  before(async () => {
    sharedDist = await ensureFreshProductionDistDir();
    sharedStatic = await startStaticDistServer(sharedDist.distDir);
  });

  after(async () => {
    if (sharedStatic) await sharedStatic.close();
    if (sharedDist) sharedDist.cleanup();
  });

  test("Production bundle Desktop (1440x900 Light + Dark): full workspace, long ChatUI, Assistant/Phone Journal on Project Bot, Quotas 3 tabs, and all 14 Settings sections", async (t) => {
    const chrome = findHeadlessChromeBinary();
    assert.ok(chrome, "Headless Chromium binary must be available for full-page crawler");
    assert.ok(sharedStatic, "Production static server must be initialized");

    const staticServer = sharedStatic;
    const mockRelay = await startCrawlerMockRelay();
    t.after(async () => { await mockRelay.close(); });

    const page = await launchRenderer(chrome);
    t.after(async () => { await page.close(); });

    await page.setViewport(DESKTOP_WIDTH_PX, DESKTOP_HEIGHT_PX);
    await page.goto(`${staticServer.url}__seed__?pass=desktop-light`);
    await page.waitFor(`Boolean(document.body?.dataset?.crawlerSeed)`, STEP_WAIT_TIMEOUT_MS);
    await page.evalJson(buildSessionSeedScript(mockRelay.url, "light", false));
    await page.goto(`${staticServer.url}?pass=desktop-light`);
    await page.waitFor(
      `document.body && document.body.innerText.trim().length >= ${MIN_BOOT_TEXT_LEN} && document.querySelectorAll(".v3-space").length >= 2`,
      BOOT_WAIT_TIMEOUT_MS,
    );
    await assertCleanScreen(page, "prod-desktop-light:boot");
    await assertZeroClippingAndOcclusion(
      page,
      "prod-desktop-light:topbar-controls",
      '.v3-topbar button, [data-testid="topbar-toolbox-trigger"], [data-testid="chat-term-mode-switch-chat"], [data-testid="chat-term-mode-switch-term"]',
    );

    // 1. Sidebar Spaces: click every space + host collapse/expand + Create Space modal with host selector
    const spaceCount = (await page.evalJson(`document.querySelectorAll(".v3-space").length`)) as number;
    assert.ok(spaceCount >= 2, `expected multi-space sidebar (.v3-space), got ${spaceCount}`);
    for (let i = 0; i < spaceCount; i += 1) {
      await page.evalJson(`(() => {
        const rows = document.querySelectorAll(".v3-space");
        const target = rows[${i}]?.querySelector("button") || rows[${i}];
        target?.click();
      })()`);
      await assertCleanScreen(page, `prod-desktop-light:space-select-${i}`);
    }
    const hostHeadCount = (await page.evalJson(`document.querySelectorAll(".v3-host-head, .v3-machine-head").length`)) as number;
    for (let i = 0; i < hostHeadCount; i += 1) {
      await page.evalJson(`document.querySelectorAll(".v3-host-head, .v3-machine-head")[${i}]?.click()`);
      await assertCleanScreen(page, `prod-desktop-light:host-collapse-${i}`);
      await page.evalJson(`document.querySelectorAll(".v3-host-head, .v3-machine-head")[${i}]?.click()`);
      await assertCleanScreen(page, `prod-desktop-light:host-expand-${i}`);
    }

    const clickedCreateSpace = (await page.evalJson(`(() => {
      const btn = document.querySelector('[data-testid="sidebar-collapsed-new-space"], [aria-label="新建空间"], button[title*="新建空间"]');
      if (btn) { btn.click(); return true; }
      return false;
    })()`)) as boolean;
    assert.equal(clickedCreateSpace, true, "expected New Space trigger button to be present");
    await assertCleanScreen(page, "prod-desktop-light:create-space-modal");
    const hostBarCount = (await page.evalJson(`(() => {
      const hostBtns = document.querySelectorAll('[data-testid="create-space-host-bar"] button');
      if (hostBtns.length > 1) hostBtns[1].click();
      return hostBtns.length;
    })()`)) as number;
    assert.ok(hostBarCount >= 2, `expected multi-host selector in CreateSpaceModal, got ${hostBarCount}`);
    await assertCleanScreen(page, "prod-desktop-light:create-space-host-switch");
    await page.evalJson(`(() => {
      const closeBtn = [...document.querySelectorAll("button")].find((b) => /取消|关闭/.test(b.textContent || "") || b.getAttribute("aria-label") === "关闭");
      closeBtn?.click();
    })()`);
    await assertCleanScreen(page, "prod-desktop-light:create-space-close");

    // Return to pocket space so both long-timeline and short-timeline agents are listed in the sidebar
    await page.evalJson(`(() => {
      const pocketRow = [...document.querySelectorAll(".v3-space")].find((r) => /pocket/.test(r.textContent || ""));
      (pocketRow?.querySelector("button") || pocketRow)?.click();
    })()`);
    await assertCleanScreen(page, "prod-desktop-light:space-pocket-select");

    // 2. Agents: click every agent, verify long-timeline ChatUI + short ChatUI geometry + FluidSegThumb mode switching
    const agentRows = (await page.evalJson(`(() => {
      const rows = [...document.querySelectorAll(".v3-agent-row, .v3-space-agent, [data-agent-key]")];
      return rows.map((el, idx) => ({ idx, text: (el.textContent || "").trim().slice(0, 40) }));
    })()`)) as Array<{ idx: number; text: string }>;
    assert.ok(agentRows.length >= 2, `expected multiple sidebar agents, got ${agentRows.length}`);

    const clickVisibleTestId = async (testId: string) => {
      await page.evalJson(`(() => {
        const els = [...document.querySelectorAll('[data-testid="${testId}"]')].filter((el) => {
          if (el.closest(".is-hidden")) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        (els[els.length - 1] || document.querySelector('[data-testid="${testId}"]'))?.click();
      })()`);
    };

    for (const row of agentRows) {
      await page.evalJson(`(() => {
        const rows = document.querySelectorAll(".v3-agent-row, .v3-space-agent, [data-agent-key]");
        rows[${row.idx}]?.click();
      })()`);
      await assertCleanScreen(page, `prod-desktop-light:agent-${row.idx}`);
      if (/长对话时间线/.test(row.text)) {
        await clickVisibleTestId("chat-term-mode-switch-chat");
        await page.waitFor(
          `(() => {
            const sc = [...document.querySelectorAll(".chat-scroll")].find((el) => !el.closest(".is-hidden") && el.getBoundingClientRect().height > 0);
            return Boolean(sc && sc.querySelector(".bubble-row.user") && (sc.textContent || "").includes("第 32 轮"));
          })()`,
          STEP_WAIT_TIMEOUT_MS,
        );
        const longMetrics = await inspectChatTimelineGeometryAndScroll(page, "prod-desktop-light:long-chat-timeline");
        assert.ok(longMetrics.visibleBubbles >= 4, `expected visible messages in long chat, got ${longMetrics.visibleBubbles}`);
      } else if (/额度切号/.test(row.text)) {
        await clickVisibleTestId("chat-term-mode-switch-chat");
        await page.waitFor(
          `(() => {
            const sc = [...document.querySelectorAll(".chat-scroll")].find((el) => !el.closest(".is-hidden") && el.getBoundingClientRect().height > 0);
            return Boolean(sc && sc.querySelector(".bubble-row.user") && (sc.textContent || "").includes("检查当前工作区构建状态"));
          })()`,
          STEP_WAIT_TIMEOUT_MS,
        );
        await inspectChatTimelineGeometryAndScroll(page, "prod-desktop-light:short-chat-timeline");
      }
    }

    // Switch Chat <-> Terminal via FluidSegThumb multiple times
    for (let cycle = 0; cycle < MODE_SWITCH_CYCLES; cycle += 1) {
      const targetId = cycle % 2 === 0 ? "chat-term-mode-switch-term" : "chat-term-mode-switch-chat";
      await clickVisibleTestId(targetId);
      await assertCleanScreen(page, `prod-desktop-light:fluid-seg-${cycle}-${targetId}`);
    }

    // 3. Toolbox: Files (+ click code/image/video files), Git, Tasks, Browser, plus QuotaAlertDock
    for (const tool of ["files", "git", "tasks", "browser"] as const) {
      await page.evalJson(`document.querySelector('[data-testid="topbar-toolbox-trigger"]')?.click()`);
      await settleFrames(page);
      const clicked = (await page.evalJson(`(() => {
        const el = document.querySelector('[data-testid="toolbox-item-${tool}"]');
        if (el) { el.click(); return true; }
        return false;
      })()`)) as boolean;
      if (clicked) {
        await assertCleanScreen(page, `prod-desktop-light:toolbox-${tool}`);
        if (tool === "files") {
          for (const fileName of ["index.ts", "preview.png", "walkthrough.mp4"]) {
            await page.evalJson(`(() => {
              const row = [...document.querySelectorAll("button, [role='treeitem'], .fb-row")]
                .find((el) => (el.textContent || "").includes(${JSON.stringify(fileName)}));
              row?.click();
            })()`);
            await assertCleanScreen(page, `prod-desktop-light:file-preview-${fileName}`);
          }
        }
      }
    }

    // Split pane open & verify zero errors
    const hasSplitBtn = (await page.evalJson(`Boolean(document.querySelector('[aria-label="向右分屏"]'))`)) as boolean;
    if (hasSplitBtn) {
      await page.evalJson(`document.querySelector('[aria-label="向右分屏"]')?.click()`);
      await assertCleanScreen(page, "prod-desktop-light:split-pane");
    }

    // QuotaAlertDock zero-occlusion hit-test over topbar controls + capsule/popover click
    const dockCheck = (await page.evalJson(`(() => {
      const dock = document.querySelector('[data-testid="quota-alert-dock"]');
      if (!dock) return { dockPresent: false, occluded: [] };
      const occluded = [];
      const topBtns = [...document.querySelectorAll('.v3-topbar button, [data-testid="topbar-toolbox-trigger"], [data-testid="chat-term-mode-switch-chat"], [data-testid="chat-term-mode-switch-term"]')]
        .filter((el) => {
          if (el.closest(".is-hidden")) return false;
          const r = el.getBoundingClientRect();
          return r.width > 2 && r.height > 2 && r.top >= 0 && r.bottom <= window.innerHeight;
        });
      for (const btn of topBtns) {
        const r = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (hit && dock.contains(hit)) {
          occluded.push((btn.getAttribute("data-testid") || btn.getAttribute("aria-label") || btn.textContent || "").trim().slice(0, 30));
        }
      }
      return { dockPresent: true, occluded };
    })()`)) as { dockPresent: boolean; occluded: string[] };
    assert.deepEqual(
      dockCheck.occluded,
      [],
      `QuotaAlertDock occluded visible topbar controls: ${JSON.stringify(dockCheck.occluded)}`,
    );

    const dockPresent = dockCheck.dockPresent || (await page.evalJson(
      `Boolean(document.querySelector('[data-testid="status-quota-chip"]'))`,
    )) as boolean;
    if (dockPresent) {
      await page.evalJson(`(() => {
        const btn = document.querySelector('[data-testid="quota-alert-card"], [data-testid="quota-alert-open-btn"], [data-testid="status-quota-chip"]');
        btn?.click();
      })()`);
      await assertCleanScreen(page, "prod-desktop-light:quota-alert-popover");
    }

    // 4. Assistant Hub + Non-main Project Assistant -> Companion Phone -> ALL tabs incl. Journal (#185 vector!) + Feishu thread non-locking checkbox
    await page.evalJson(`document.querySelector('[data-testid="mode-switch-assistant"]')?.click()`);
    await page.waitFor(`Boolean(document.querySelector('[data-testid="assistant-quick-rail"]'))`, STEP_WAIT_TIMEOUT_MS);
    await assertCleanScreen(page, "prod-desktop-light:assistant-hub");

    // Click non-main Project Assistant in Quick Rail
    const clickedBot = (await page.evalJson(`(() => {
      const botBtn = document.querySelector('[data-testid="quick-rail-item-bot-reviewer"]');
      if (botBtn) { botBtn.click(); return true; }
      return false;
    })()`)) as boolean;
    assert.equal(clickedBot, true, "expected non-main Project Assistant quick-rail-item-bot-reviewer to be clickable");
    await assertCleanScreen(page, "prod-desktop-light:project-assistant-bot-reviewer");

    // Open Companion Phone for non-main Project Assistant and click EVERY tab including Journal (#185 exact live path!)
    await page.evalJson(`(() => {
      const ear = document.querySelector('[data-testid="assistant-phone-ear"]');
      if (ear) { ear.click(); return; }
      const phoneBtn = [...document.querySelectorAll("button")].find((b) =>
        !/扫码/.test(b.textContent || "") && /手机/.test((b.textContent || "") + (b.getAttribute("aria-label") || "")),
      );
      phoneBtn?.click();
    })()`);
    await page.waitFor(`Boolean(document.querySelector('[data-testid="assistant-phone-shell"]'))`, STEP_WAIT_TIMEOUT_MS);
    await assertCleanScreen(page, "prod-desktop-light:project-assistant-phone-open");

    for (const tabId of ["partners", "journal", "memo", "settings", "messages"] as const) {
      const tabFound = (await page.evalJson(`(() => {
        const el = document.querySelector('[data-testid="assistant-phone-tab-${tabId}"]');
        if (el) { el.click(); return true; }
        return false;
      })()`)) as boolean;
      assert.equal(tabFound, true, `expected Companion Phone tab assistant-phone-tab-${tabId} to exist`);
      await assertCleanScreen(page, `prod-desktop-light:project-assistant-phone-tab-${tabId}`);
      if (tabId === "partners") {
        await page.evalJson(`document.querySelector('[data-testid="phone-directory-partners"]')?.click()`);
        await assertCleanScreen(page, "prod-desktop-light:phone-partners-dir");
        await page.evalJson(`document.querySelector('[data-testid="assistant-phone-tab-contacts"]')?.click()`);
        await assertCleanScreen(page, "prod-desktop-light:phone-contacts-dir");
      }
    }

    // Switch back to main assistant & open Feishu thread -> verify non-locking reply checkbox
    await page.evalJson(`document.querySelector('[data-testid="quick-rail-item-main"]')?.click()`);
    await assertCleanScreen(page, "prod-desktop-light:main-assistant-phone");
    await page.evalJson(`document.querySelector('[data-testid="assistant-phone-tab-messages"]')?.click()`);
    await settleFrames(page);
    await page.evalJson(`(() => {
      const threadRow = [...document.querySelectorAll('[data-testid="assistant-phone-shell"] button')]
        .find((b) => /产品发布群/.test(b.textContent || ""));
      threadRow?.click();
    })()`);
    await assertCleanScreen(page, "prod-desktop-light:feishu-thread-open");
    await page.evalJson(`document.querySelector('[data-testid="assistant-phone-takeover-checkbox"]')?.click()`);
    await assertCleanScreen(page, "prod-desktop-light:feishu-nonlocking-checkbox-toggle");

    // Tasks / Calendar entry from sidebar
    await page.evalJson(`document.querySelector('[data-testid="sidebar-tasks-entry"]')?.click()`);
    await assertCleanScreen(page, "prod-desktop-light:tasks-calendar");

    // 5. Settings: crawl ALL 14 sidebar sections + Quotas 3 tabs + Server Migration Wizard + Theme switcher
    await page.evalJson(`(() => {
      const btn = [...document.querySelectorAll("button")].find((b) =>
        /设置/.test((b.getAttribute("aria-label") || "") + (b.getAttribute("title") || "") + (b.textContent || "")),
      );
      btn?.click();
    })()`);
    await page.waitFor(
      `document.querySelectorAll(".sf-nav-item, .sf-sidebar button").length >= ${EXPECTED_DESKTOP_SETTINGS_SECTIONS}`,
      STEP_WAIT_TIMEOUT_MS,
    );
    await assertCleanScreen(page, "prod-desktop-light:settings-open");

    const settingsNav = (await page.evalJson(`(() => {
      return [...document.querySelectorAll(".sf-nav-item, .sf-sidebar button")].map((el, i) => ({
        i,
        text: (el.textContent || "").trim(),
      }));
    })()`)) as Array<{ i: number; text: string }>;
    assert.ok(
      settingsNav.length >= EXPECTED_DESKTOP_SETTINGS_SECTIONS,
      `expected >= ${EXPECTED_DESKTOP_SETTINGS_SECTIONS} settings sections, got ${settingsNav.length}`,
    );

    for (const nav of settingsNav) {
      await page.evalJson(`(() => {
        const items = document.querySelectorAll(".sf-nav-item, .sf-sidebar button");
        items[${nav.i}]?.click();
      })()`);
      await assertCleanScreen(page, `prod-desktop-light:settings-${nav.i}-${nav.text}`);

      if (/订阅与额度/.test(nav.text)) {
        await page.waitFor(
          `Boolean(document.querySelector('[data-testid="quotas-pane"]'))`,
          STEP_WAIT_TIMEOUT_MS,
        );
        await assertZeroClippingAndOcclusion(
          page,
          "prod-desktop-light:quotas-controls",
          '[data-testid="quotas-pane"] [role="tab"], [data-testid="quotas-header-privacy-mask-btn"], [data-testid="quotas-toolbar-login-btn"]',
        );
        for (const qTab of ["用量总览", "账号与订阅", "模型动态"]) {
          const clickedTab = (await page.evalJson(`(() => {
            const btn = [...document.querySelectorAll("button, [role='tab']")].find((b) => (b.textContent || "").includes(${JSON.stringify(qTab)}));
            if (btn) { btn.click(); return true; }
            return false;
          })()`)) as boolean;
          assert.equal(clickedTab, true, `expected Quotas tab "${qTab}" to be clickable`);
          await assertCleanScreen(page, `prod-desktop-light:quotas-tab-${qTab}`);
        }
        const clickedMask = (await page.evalJson(`(() => {
          const btn = document.querySelector('[data-testid="quotas-header-privacy-mask-btn"], [data-testid="quotas-privacy-mask-toggle"]');
          if (btn) { btn.click(); return true; }
          return false;
        })()`)) as boolean;
        assert.equal(clickedMask, true, "expected Quotas privacy mask toggle button to be clickable");
        await assertCleanScreen(page, "prod-desktop-light:quotas-privacy-mask");
        const clickedLogin = (await page.evalJson(`(() => {
          const btn = document.querySelector('[data-testid="quotas-toolbar-login-btn"]');
          if (btn) { btn.click(); return true; }
          return false;
        })()`)) as boolean;
        assert.equal(clickedLogin, true, "expected Quotas add-account button to be clickable");
        await assertCleanScreen(page, "prod-desktop-light:quotas-add-account-modal");
      } else if (/电脑与中继/.test(nav.text)) {
        await page.evalJson(`(() => {
          const btn = [...document.querySelectorAll("button")].find((b) => /迁移|切换服务器|管理服务器/.test(b.textContent || ""));
          btn?.click();
        })()`);
        await assertCleanScreen(page, "prod-desktop-light:server-migration-wizard");
        await page.evalJson(`(() => {
          const closeBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.getAttribute("aria-label") === "关闭" || /关闭/.test(b.textContent || ""));
          closeBtn?.click();
        })()`);
      } else if (/外观/.test(nav.text)) {
        for (const themeLabel of ["深色", "极简", "浅色"]) {
          const clickedTheme = (await page.evalJson(`(() => {
            const btn = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes(${JSON.stringify(themeLabel)}));
            if (btn) { btn.click(); return true; }
            return false;
          })()`)) as boolean;
          assert.equal(clickedTheme, true, `expected theme button "${themeLabel}" in Appearance settings`);
          await assertCleanScreen(page, `prod-desktop-light:theme-${themeLabel}`);
        }
      }
    }

    // 6. Dark Theme Desktop full reload + smoke verification
    await page.goto(`${staticServer.url}__seed__?pass=desktop-dark`);
    await page.waitFor(`Boolean(document.body?.dataset?.crawlerSeed)`, STEP_WAIT_TIMEOUT_MS);
    await page.evalJson(buildSessionSeedScript(mockRelay.url, "dark", false));
    await page.goto(`${staticServer.url}?pass=desktop-dark`);
    await page.waitFor(
      `document.body && document.documentElement.dataset.theme === "dark" && document.body.innerText.trim().length >= ${MIN_BOOT_TEXT_LEN} && Boolean(document.querySelector('[data-testid="mode-switch-assistant"]'))`,
      BOOT_WAIT_TIMEOUT_MS,
    );
    await assertCleanScreen(page, "prod-desktop-dark:boot");
    const darkThemeAttr = (await page.evalJson(`document.documentElement.dataset.theme || ""`)) as string;
    assert.equal(darkThemeAttr, "dark", `expected Desktop dark pass to activate data-theme="dark", got "${darkThemeAttr}"`);
    await page.evalJson(`document.querySelector('[data-testid="mode-switch-assistant"]')?.click()`);
    await assertCleanScreen(page, "prod-desktop-dark:assistant-hub");
  });

  test("Production bundle Mobile H5 (390x844 Light + Dark): all 4 bottom dock tabs and every Settings sheet + Back navigation", async (t) => {
    const chrome = findHeadlessChromeBinary();
    assert.ok(chrome, "Headless Chromium binary must be available for mobile H5 crawler");
    assert.ok(sharedStatic, "Production static server must be initialized");

    const staticServer = sharedStatic;
    const mockRelay = await startCrawlerMockRelay();
    t.after(async () => { await mockRelay.close(); });

    const page = await launchRenderer(chrome);
    t.after(async () => { await page.close(); });

    for (const theme of ["light", "dark"] as const) {
      await page.setViewport(MOBILE_WIDTH_PX, MOBILE_HEIGHT_PX);
      await page.goto(`${staticServer.url}__seed__?pass=mobile-${theme}`);
      await page.waitFor(`Boolean(document.body?.dataset?.crawlerSeed)`, STEP_WAIT_TIMEOUT_MS);
      await page.evalJson(buildSessionSeedScript(mockRelay.url, theme, true));
      await page.goto(`${staticServer.url}?pass=mobile-${theme}`);
      await page.waitFor(
        `document.documentElement.dataset.theme === ${JSON.stringify(theme)} && document.querySelectorAll('[data-testid="experimental-mobile-tabbar"] button, .phone-slot').length >= ${EXPECTED_MOBILE_DOCK_TABS}`,
        BOOT_WAIT_TIMEOUT_MS,
      );
      await assertCleanScreen(page, `prod-mobile-${theme}:boot`);
      const mobileThemeAttr = (await page.evalJson(`document.documentElement.dataset.theme || ""`)) as string;
      assert.equal(mobileThemeAttr, theme, `expected Mobile H5 ${theme} pass to activate data-theme="${theme}", got "${mobileThemeAttr}"`);
      await assertZeroClippingAndOcclusion(
        page,
        `prod-mobile-${theme}:dock`,
        '[data-testid="experimental-mobile-tabbar"] button, .phone-slot',
      );

      const tabs = (await page.evalJson(`(() => {
        return [...document.querySelectorAll('[data-testid="experimental-mobile-tabbar"] button, .phone-slot')].map((el, i) => ({
          i,
          text: (el.textContent || "").trim(),
        }));
      })()`)) as Array<{ i: number; text: string }>;
      assert.equal(tabs.length, EXPECTED_MOBILE_DOCK_TABS, `expected ${EXPECTED_MOBILE_DOCK_TABS} mobile dock tabs`);

      for (const tab of tabs) {
        await page.evalJson(`(() => {
          const els = document.querySelectorAll('[data-testid="experimental-mobile-tabbar"] button, .phone-slot');
          els[${tab.i}]?.click();
        })()`);
        await assertCleanScreen(page, `prod-mobile-${theme}:tab-${tab.i}-${tab.text}`);

        if (/设置/.test(tab.text)) {
          const rows = (await page.evalJson(`(() => {
            return [...document.querySelectorAll('[data-testid^="phone-setting-"], .phone-settings-row, .p-row button')].map((r, i) => ({
              i,
              text: (r.textContent || "").trim().slice(0, 28),
            }));
          })()`)) as Array<{ i: number; text: string }>;
          assert.ok(rows.length >= 4, `expected mobile settings rows, got ${rows.length}`);
          for (const row of rows) {
            await page.evalJson(`(() => {
              const els = document.querySelectorAll('[data-testid^="phone-setting-"], .phone-settings-row, .p-row button');
              els[${row.i}]?.click();
            })()`);
            await assertCleanScreen(page, `prod-mobile-${theme}:settings-sheet-${row.i}-${row.text}`);
            await page.evalJson(`(() => {
              const back = [...document.querySelectorAll("button")].find((b) =>
                /返回|关闭/.test((b.getAttribute("aria-label") || "") + (b.textContent || "")),
              );
              back?.click();
            })()`);
            await assertCleanScreen(page, `prod-mobile-${theme}:settings-back-${row.i}`);
          }
        }
      }
    }
  });

  test("Unminified Vite dev deep crash-guard: AssistantPhoneJournalTab non-main bot, PortalViewerModal empty windowsByHost, FeishuBotBindingCard, virtualized ChatTimelineRows geometry, MediaExternalActions", async (t) => {
    const entry = String.raw`
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { Provider as TooltipProvider } from "@radix-ui/react-tooltip";
      import "/src/styles/tokens.css";
      import "/src/styles/app.css";
      import "/src/styles/shell.css";
      import "/src/styles/chat-tools.css";
      import "/src/styles/chat-stream.css";
      import "/src/styles/assistant-phone.css";
      import "/src/styles/feishu-bot-binding.css";
      import "/src/styles/radio-tokens.css";
      import "/src/styles/radio-phone.css";
      import "/src/styles/radio-pages.css";
      import { ToastProvider, PocketErrorBoundary } from "/src/components/PocketUI.tsx";
      import { AssistantPhoneJournalTab } from "/src/components/AssistantPhoneJournalTab.tsx";
      import { PortalViewerModal } from "/src/components/PortalViewerModal.tsx";
      import { FeishuBotBindingCard } from "/src/components/FeishuBotBindingCard.tsx";
      import { ChatTimelineRows } from "/src/components/ChatTimeline.tsx";
      import { resolveDirectBusyLabel, directTimeline } from "/src/components/CollabBotDirectStage.tsx";
      import { AgentTurnStatus } from "/src/views/AgentsView.tsx";
      import { MediaExternalActionButtons } from "/src/components/MediaExternalActions.tsx";
      import { liveStore, settingsStore } from "/src/lib/store.ts";
      import { assistantPhoneStore } from "/src/lib/assistantPhoneState.ts";
      import { assistantStore } from "/src/lib/assistant.ts";

      window.fetch = async (url) => {
        const u = String(url);
        if (u.includes("/v1/assistant/feishu")) return Response.json({ ok: true, bindings: [], roomPolicies: [] });
        return Response.json({ ok: true });
      };

      settingsStore.set({ server: "https://pocket.example.com", deviceId: "viewer-qa", theme: "light", notifications: false });
      liveStore.set({
        link: "online",
        hasSnapshot: true,
        devices: {
          "host-empty-windows": { id: "host-empty-windows", name: "Fresh Host", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: Date.now() },
        },
        agents: {},
        spaces: {},
      });
      assistantPhoneStore.set({
        open: true,
        activeAssistantId: "bot-reviewer",
        assistants: [
          { id: "main", name: "小羊", generationUid: "g1", connectedChannels: ["feishu"] },
          { id: "bot-reviewer", name: "发布评审助理", generationUid: "g2", connectedChannels: ["feishu"] },
        ],
        accounts: [],
        threads: [],
      });
      assistantStore.set({
        loaded: true,
        items: [{ id: "m1", role: "assistant", text: "实时思考：已开始核对项目助理流式输出。", ts: Date.now() }],
      });

      const longRows = [];
      for (let i = 0; i < ${VIRTUALIZED_CHAT_ROW_PAIRS}; i += 1) {
        const n = i + 1;
        longRows.push({
          kind: "user",
          id: "u-" + n,
          pos: String(n * 2 - 1),
          ts: Date.now() - (100 - n) * 1000,
          text: "用户消息第 " + n + " 条：检查虚拟化列表气泡右对齐与流畅滚动。",
          attachedLines: [],
          attachedCount: 0,
        });
        longRows.push({
          kind: "assistant",
          id: "a-" + n,
          pos: String(n * 2),
          ts: Date.now() - (100 - n) * 1000 + 400,
          text: "助理回复第 " + n + " 条：正在校验可见渲染与性能。",
        });
      }

      const liveProjectPhaseLabel = resolveDirectBusyLabel(
        { botId: "bot-reviewer", phase: "reading_project", activity: "正在核对发布评审文件", text: "", updatedAt: Date.now() },
        true,
        14,
      );
      const liveProjectTimeline = directTimeline(
        {
          roomId: "room-qa-1",
          kind: "direct",
          directBotId: "bot-reviewer",
          title: "发布评审助理",
          busy: true,
          stoppedThroughSequence: 0,
          createdAt: Date.now() - 60000,
          updatedAt: Date.now(),
          messages: [
            { messageId: "pm-1", roomId: "room-qa-1", role: "user", text: "请核对本轮发布门禁", createdAt: Date.now() - 20000 },
          ],
        },
        new Map(),
        [
          {
            roomId: "room-qa-1",
            runId: "run-qa-1",
            sourceSequence: 1,
            botId: "bot-reviewer",
            phase: "reading_project",
            text: "正在流式输出核对结论：全部门禁已就绪。",
            updatedAt: Date.now(),
          },
        ],
      );

      const mount = document.getElementById("test");
      mount.style.width = "1100px";
      mount.style.height = "860px";
      mount.style.overflow = "auto";
      const root = createRoot(mount);

      function Harness() {
        const [asstId, setAsstId] = useState("bot-reviewer");
        const [portalOpen, setPortalOpen] = useState(true);
        const [feishuBound, setFeishuBound] = useState(false);
        return React.createElement(
          TooltipProvider,
          null,
          React.createElement(
            ToastProvider,
            null,
            React.createElement(
              PocketErrorBoundary,
              { title: "界面渲染出错" },
              React.createElement(
                "div",
                { style: { width: "100%", display: "flex", flexDirection: "column", gap: "12px", padding: "12px" } },
                React.createElement(
                  "div",
                  null,
                  React.createElement("button", { type: "button", "data-testid": "qa-toggle-asst", onClick: () => setAsstId((id) => (id === "main" ? "bot-reviewer" : "main")) }, "toggle-asst"),
                  React.createElement("button", { type: "button", "data-testid": "qa-toggle-portal", onClick: () => setPortalOpen((v) => !v) }, "toggle-portal"),
                  React.createElement("button", { type: "button", "data-testid": "qa-toggle-feishu", onClick: () => setFeishuBound((v) => !v) }, "toggle-feishu"),
                ),
                React.createElement(AssistantPhoneJournalTab, { assistantId: asstId, assistantName: asstId === "main" ? "小羊" : "发布评审助理" }),
                React.createElement(PortalViewerModal, {
                  open: portalOpen,
                  onOpenChange: setPortalOpen,
                  hostId: "host-empty-windows",
                  activePortalId: null,
                  onSelectPortalId: () => {},
                }),
                React.createElement(FeishuBotBindingCard, {
                  targetKind: feishuBound ? "project_bot" : "main",
                  targetId: feishuBound ? "bot-reviewer" : "main",
                  assistantName: feishuBound ? "发布评审助理" : "小羊",
                }),
                React.createElement(
                  "div",
                  { "data-testid": "qa-project-assistant-live-probe" },
                  React.createElement("span", { "data-testid": "qa-project-live-phase" }, liveProjectPhaseLabel || ""),
                  React.createElement(
                    "span",
                    { "data-testid": "qa-project-live-preview" },
                    [
                      ...(liveProjectTimeline.items.flatMap((it) => (it.traceSteps || []).map((st) => st.title))),
                      liveProjectTimeline.reply?.text || "",
                    ].join(" | "),
                  ),
                ),
                React.createElement(
                  "div",
                  { "data-testid": "qa-thinking-stability-probe" },
                  React.createElement(AgentTurnStatus, {
                    turn: { owner: null, startedAt: Date.now() - 5000 },
                    active: true,
                  }),
                ),
                React.createElement(MediaExternalActionButtons, {
                  target: {
                    kind: "remote_file",
                    path: "preview.png",
                    deviceId: "host-empty-windows",
                    cwd: "/workspace/demo/pocket",
                  },
                }),
                React.createElement(
                  "div",
                  { className: "chat-scroll", style: { height: "380px", overflowY: "auto", width: "100%", display: "flex", flexDirection: "column" } },
                  React.createElement(
                    "div",
                    { className: "t3-chat-column", style: { width: "100%", display: "flex", flexDirection: "column", gap: "10px", padding: "0 16px", boxSizing: "border-box" } },
                    React.createElement(ChatTimelineRows, {
                      rows: longRows,
                      subs: [],
                      isWorking: false,
                      isVisible: true,
                      isTailSegment: true,
                      agentKey: "host-empty-windows/ag-virt",
                      deviceId: "host-empty-windows",
                      cwd: "/workspace/demo/pocket",
                    }),
                  ),
                ),
              ),
            ),
          ),
        );
      }

      window.run = () => {
        flushSync(() => {
          root.render(React.createElement(Harness));
        });
      };
    `;

    await runRendererProbe(
      t,
      {
        entry,
        entries: [
          "src/components/AssistantPhoneJournalTab.tsx",
          "src/components/PortalViewerModal.tsx",
          "src/components/FeishuBotBindingCard.tsx",
          "src/components/ChatTimeline.tsx",
          "src/components/MediaExternalActions.tsx",
        ],
      },
      async (page) => {
      await page.setViewport(DESKTOP_WIDTH_PX, DESKTOP_HEIGHT_PX);
      await page.evalJson("window.run()");
      await assertCleanScreen(page, "vite-dev:initial-mount-all-deep-guards");

      // Flip non-main -> main -> non-main on AssistantPhoneJournalTab (#185 exact vector)
      await page.evalJson(`document.querySelector('[data-testid="qa-toggle-asst"]')?.click()`);
      await assertCleanScreen(page, "vite-dev:journal-main");
      await page.evalJson(`document.querySelector('[data-testid="qa-toggle-asst"]')?.click()`);
      await assertCleanScreen(page, "vite-dev:journal-non-main");

      // Toggle PortalViewerModal off & on with empty windowsByHost (#185 sibling vector)
      await page.evalJson(`document.querySelector('[data-testid="qa-toggle-portal"]')?.click()`);
      await assertCleanScreen(page, "vite-dev:portal-close");
      await page.evalJson(`document.querySelector('[data-testid="qa-toggle-portal"]')?.click()`);
      await assertCleanScreen(page, "vite-dev:portal-reopen-empty-windows");
      await page.evalJson(`document.querySelector('[data-testid="qa-toggle-portal"]')?.click()`);

      // Toggle FeishuBotBindingCard target
      await page.evalJson(`document.querySelector('[data-testid="qa-toggle-feishu"]')?.click()`);
      await assertCleanScreen(page, "vite-dev:feishu-card-toggle");

      // Verify Project Assistant live phase/elapsed + streaming preview text visibility
      const liveProbe = (await page.evalJson(`(() => ({
        phase: document.querySelector('[data-testid="qa-project-live-phase"]')?.textContent || "",
        preview: document.querySelector('[data-testid="qa-project-live-preview"]')?.textContent || "",
      }))()`)) as { phase: string; preview: string };
      assert.match(liveProbe.phase, /正在核对发布评审文件.*14s/, `expected live project assistant phase + elapsed seconds, got ${liveProbe.phase}`);
      assert.match(liveProbe.preview, /正在流式输出核对结论/, `expected live project assistant streaming text, got ${liveProbe.preview}`);

      // Verify CSS animation stability on active thinking indicator ("思考中"): zero x/y bounce over 500ms & aligned with icon/elapsed
      const animStability = (await page.evalJson(`(async () => {
        const host = document.querySelector('[data-testid="qa-thinking-stability-probe"]');
        const shine = host?.querySelector(".t3-live-shine");
        const icon = host?.querySelector(".t3-working-ic");
        const elapsed = host?.querySelector(".t3-working-elapsed");
        if (!shine || !icon) return { found: false };
        const first = shine.getBoundingClientRect();
        const initialTransform = getComputedStyle(shine).transform;
        let maxDx = 0;
        let maxDy = 0;
        let sawTransform = initialTransform !== "none";
        let samples = 0;
        const t0 = performance.now();
        while (performance.now() - t0 < ${ANIM_STABILITY_SAMPLE_MS}) {
          await new Promise((r) => requestAnimationFrame(r));
          const cur = shine.getBoundingClientRect();
          if (getComputedStyle(shine).transform !== "none") sawTransform = true;
          maxDx = Math.max(maxDx, Math.abs(cur.left - first.left));
          maxDy = Math.max(maxDy, Math.abs(cur.top - first.top));
          samples += 1;
        }
        const shineR = shine.getBoundingClientRect();
        const iconR = icon.getBoundingClientRect();
        const elapsedR = elapsed ? elapsed.getBoundingClientRect() : null;
        const shineMidY = shineR.top + shineR.height / 2;
        const iconMidY = iconR.top + iconR.height / 2;
        const elapsedMidY = elapsedR ? elapsedR.top + elapsedR.height / 2 : shineMidY;
        return {
          found: true,
          samples,
          initialTransform,
          sawTransform,
          maxDx: Math.round(maxDx * 100) / 100,
          maxDy: Math.round(maxDy * 100) / 100,
          iconDeltaY: Math.round(Math.abs(shineMidY - iconMidY) * 100) / 100,
          elapsedDeltaY: Math.round(Math.abs(shineMidY - elapsedMidY) * 100) / 100,
        };
      })()`)) as {
        found: boolean;
        samples: number;
        initialTransform: string;
        sawTransform: boolean;
        maxDx: number;
        maxDy: number;
        iconDeltaY: number;
        elapsedDeltaY: number;
      };
      assert.equal(animStability.found, true, "expected active thinking row (.t3-live-shine) to be mounted");
      assert.equal(
        animStability.sawTransform,
        false,
        `active thinking text (.t3-live-shine) must have transform === "none" (no transient GPU layer snap), got initialTransform=${animStability.initialTransform}`,
      );
      assert.ok(animStability.samples >= 5, `expected multiple RAF samples during stability check, got ${animStability.samples}`);
      assert.ok(
        animStability.maxDy <= MAX_ALLOWED_TEXT_BOUNCE_PX && animStability.maxDx <= MAX_ALLOWED_TEXT_BOUNCE_PX,
        `active thinking text bounced during animation: maxDx=${animStability.maxDx}px, maxDy=${animStability.maxDy}px (max ${MAX_ALLOWED_TEXT_BOUNCE_PX}px)`,
      );
      assert.ok(
        animStability.iconDeltaY <= MAX_ALLOWED_BASELINE_DELTA_PX && animStability.elapsedDeltaY <= MAX_ALLOWED_BASELINE_DELTA_PX,
        `active thinking text misaligned from icon/elapsed baseline: iconDeltaY=${animStability.iconDeltaY}px, elapsedDeltaY=${animStability.elapsedDeltaY}px`,
      );

      // Verify virtualized 84-row ChatTimelineRows visibility, smooth scroll & flush-right user bubbles
      const virtMetrics = await inspectChatTimelineGeometryAndScroll(page, "vite-dev:virtualized-chat-timeline-84-rows");
      assert.equal(virtMetrics.virtualized, true, "expected 84 rows to render virtualized window");
    });
  });
});
