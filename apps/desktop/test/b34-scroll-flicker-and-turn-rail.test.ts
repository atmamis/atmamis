/**
 * Real Headless Chromium E2E Gate for Rapid Up/Down Scroll Zero-Flicker (`#263`)
 * and TurnRail Comprehensive Directory + Single-Step Smooth Jump (`#265`, `image-17.png`).
 *
 * Mounts the real `<AgentDetailPanel />` (`useChatWindow` + `ChatTimelineRows` +
 * `ChatTurnRail` + `chat-tools.css` + `compact-trace.css`) against a live loopback
 * HTTP + WebSocket Mock Relay serving 160+ varied-height conversation events with
 * older-history pagination across BOTH Light and Dark themes.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { describe, test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const VIEWPORT_WIDTH_PX = 1440;
const VIEWPORT_HEIGHT_PX = 900;
const WAIT_TIMEOUT_MS = 20_000;
const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 3_600_000;
const ONE_DAY_MS = 86_400_000;
const INITIAL_TURN_COUNT = 65;
const OLDER_TURN_COUNT = 6;
const TOOL_TURN_INTERVAL = 3;
const LONG_REPLY_INTERVAL = 2;
const MIN_DIRECTORY_TURNS = 8;
const MAX_SPACER_VIEWPORT_RATIO = 0.25;
const MIN_OPAQUE_ALPHA = 0.99;
const MAX_POST_SETTLE_DRIFT_PX = 2;
const SETTLE_CHECK_FRAMES = 14;
const JUMP_WAIT_FRAMES = 28;
const YANK_TOLERANCE_PX = 24;

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WS_FIN_TEXT_OPCODE = 0x81;
const WS_OPCODE_MASK = 0x0f;
const WS_OPCODE_TEXT = 0x1;
const WS_MASK_BIT = 0x80;
const WS_LEN_MASK = 0x7f;
const WS_MAX_SHORT_LEN = 125;
const WS_EXT_LEN_16 = 126;
const WS_EXT_LEN_64 = 127;
const WS_MAX_MID_LEN = 65_535;
const WS_MASK_BYTES = 4;
const WS_HDR_BASE_BYTES = 2;
const WS_HDR_16_EXTRA = 2;
const WS_HDR_64_EXTRA = 8;

const RAPID_ALTERNATING_DELTAS: readonly number[] = [
  -680, -860, -1040, 520, -1180, -1240, 820, -1360, -1280, 960,
  -1420, -1180, 1220, -1260, 1140, -1580, 1320, -1240, 1460, -1160,
  1040, 1180, -840, 1240, 1320, -980, 1380, 1140, -760, 1280,
  -1640, 1520, -1720, 1680, -1360, 1420, -880, 920, -640, 1080,
  1120, 1180, 1240, 1280,
];

function posixPath(...segments: string[]): string {
  return `/${segments.join("/")}`;
}

function encodeWsJson(obj: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const len = payload.length;
  let header: Buffer;
  if (len <= WS_MAX_SHORT_LEN) {
    header = Buffer.from([WS_FIN_TEXT_OPCODE, len]);
  } else if (len <= WS_MAX_MID_LEN) {
    header = Buffer.alloc(WS_HDR_BASE_BYTES + WS_HDR_16_EXTRA);
    header[0] = WS_FIN_TEXT_OPCODE;
    header[1] = WS_EXT_LEN_16;
    header.writeUInt16BE(len, WS_HDR_BASE_BYTES);
  } else {
    header = Buffer.alloc(WS_HDR_BASE_BYTES + WS_HDR_64_EXTRA);
    header[0] = WS_FIN_TEXT_OPCODE;
    header[1] = WS_EXT_LEN_64;
    header.writeBigUInt64BE(BigInt(len), WS_HDR_BASE_BYTES);
  }
  return Buffer.concat([header, payload]);
}

function consumeWsFrames(buf: Buffer, onText: (text: string) => void): Buffer {
  let offset = 0;
  while (buf.length - offset >= WS_HDR_BASE_BYTES) {
    const opcode = buf[offset]! & WS_OPCODE_MASK;
    const masked = (buf[offset + 1]! & WS_MASK_BIT) !== 0;
    let payloadLen = buf[offset + 1]! & WS_LEN_MASK;
    let pos = offset + WS_HDR_BASE_BYTES;
    if (payloadLen === WS_EXT_LEN_16) {
      if (buf.length - pos < WS_HDR_16_EXTRA) break;
      payloadLen = buf.readUInt16BE(pos);
      pos += WS_HDR_16_EXTRA;
    } else if (payloadLen === WS_EXT_LEN_64) {
      if (buf.length - pos < WS_HDR_64_EXTRA) break;
      payloadLen = Number(buf.readBigUInt64BE(pos));
      pos += WS_HDR_64_EXTRA;
    }
    const maskBytes = masked ? WS_MASK_BYTES : 0;
    if (buf.length - pos < maskBytes + payloadLen) break;
    let payload: Buffer;
    if (masked) {
      const mask = buf.subarray(pos, pos + WS_MASK_BYTES);
      pos += WS_MASK_BYTES;
      payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = buf[pos + i]! ^ mask[i % WS_MASK_BYTES]!;
      }
    } else {
      payload = buf.subarray(pos, pos + payloadLen);
    }
    offset = pos + payloadLen;
    if (opcode === WS_OPCODE_TEXT) onText(payload.toString("utf8"));
  }
  return buf.subarray(offset);
}

function buildRichSessionPages(nowMs: number) {
  const sampleImagePath = posixPath("Users", "demo", "Desktop", "image-17.png");
  const sampleCodePath = posixPath("Users", "demo", "Projects", "src", "scroll.ts");

  const makeOlderPage = (pageIndex: number) => {
    const events: Array<Record<string, unknown>> = [];
    const offsetTurns = pageIndex * OLDER_TURN_COUNT;
    for (let i = 0; i < OLDER_TURN_COUNT; i += 1) {
      const turnNo = offsetTurns + i + 1;
      const ts = nowMs - (INITIAL_TURN_COUNT + OLDER_TURN_COUNT * 2 - (turnNo - 1)) * ONE_MINUTE_MS;
      events.push({
        id: `ev-older-p${pageIndex}-u-${i + 1}`,
        session: "claude:scroll-rail-qa",
        pos: String(offsetTurns * 2 + i * 2 + 1),
        ts,
        kind: "user_message",
        text: `更早历史第 ${pageIndex}-${i + 1} 轮：核对冷启动分页加载记录。`,
      });
      events.push({
        id: `ev-older-p${pageIndex}-a-${i + 1}`,
        session: "claude:scroll-rail-qa",
        pos: String(offsetTurns * 2 + i * 2 + 2),
        ts: ts + 300,
        kind: "assistant_message",
        text: `更早历史回复 #${pageIndex}-${i + 1}：已完整返回。`,
      });
    }
    return events;
  };
  const olderPage2 = makeOlderPage(0);
  const olderPage1 = makeOlderPage(1);

  const initialEvents: Array<Record<string, unknown>> = [];
  const basePos = olderPage2.length + olderPage1.length;
  for (let i = 0; i < INITIAL_TURN_COUNT; i += 1) {
    const turnNo = i + 1;
    const ts = nowMs - (INITIAL_TURN_COUNT - i) * ONE_MINUTE_MS;
    const userText =
      turnNo === 1 || turnNo === INITIAL_TURN_COUNT
        ? `${sampleImagePath}\n第 ${turnNo} 轮提问：为什么高频上下滑动会有闪屏，顺便核对 ${sampleCodePath}`
        : `第 ${turnNo} 轮提问：检查聊天窗口高频滚动稳定性与右侧目录定位。`;
    initialEvents.push({
      id: `ev-u-${turnNo}`,
      session: "claude:scroll-rail-qa",
      pos: String(basePos + initialEvents.length + 1),
      ts,
      kind: "user_message",
      text: userText,
    });
    if (turnNo % TOOL_TURN_INTERVAL === 0) {
      initialEvents.push({
        id: `ev-tc-${turnNo}`,
        session: "claude:scroll-rail-qa",
        pos: String(basePos + initialEvents.length + 1),
        ts: ts + 100,
        kind: "tool_call",
        call_id: `call-${turnNo}`,
        name: "read_file",
        input: { path: `src/scroll_case_${turnNo}.ts` },
      });
      initialEvents.push({
        id: `ev-tr-${turnNo}`,
        session: "claude:scroll-rail-qa",
        pos: String(basePos + initialEvents.length + 1),
        ts: ts + 200,
        kind: "tool_result",
        call_id: `call-${turnNo}`,
        name: "read_file",
        output: `read 96 lines from src/scroll_case_${turnNo}.ts`,
        is_error: false,
      });
    }
    const assistantText =
      turnNo % LONG_REPLY_INTERVAL === 0
        ? `第 ${turnNo} 轮详细回复：\n\n1. 已检查滚动锚点与未测量行步幅阻尼。\n2. 代码校验片段：\n\`\`\`ts\nexport function verifyTurn_${turnNo}(offset: number): number {\n  return Math.max(0, Math.round(offset));\n}\n\`\`\`\n3. 结论：滚动与轮次跳转无闪烁、无二次跳变。`
        : `第 ${turnNo} 轮简短结论：条目 #${turnNo} 验证通过。`;
    initialEvents.push({
      id: `ev-a-${turnNo}`,
      session: "claude:scroll-rail-qa",
      pos: String(basePos + initialEvents.length + 1),
      ts: ts + 450,
      kind: "assistant_message",
      text: assistantText,
    });
  }
  return { initialEvents, olderPage1, olderPage2, rawLeakNeedle: posixPath("Users", "demo") };
}

async function startScrollRailMockRelay() {
  const nowMs = Date.now();
  const { initialEvents, olderPage1, olderPage2, rawLeakNeedle } = buildRichSessionPages(nowMs);
  const sockets = new Set<import("node:net").Socket>();
  let olderLoadCalls = 0;

  const devices = [
    {
      id: "host-scroll-qa",
      name: "Work Mac",
      kind: "host",
      platform: "darwin",
      online: true,
      createdAt: nowMs - ONE_DAY_MS,
      lastSeenAt: nowMs,
      sources: ["hc", "uniflo"],
      version: "0.3.46-beta.35",
    },
    {
      id: "viewer-scroll-qa",
      name: "QA Browser",
      kind: "viewer",
      platform: "h5-macos",
      online: true,
      createdAt: nowMs - ONE_HOUR_MS,
      lastSeenAt: nowMs,
    },
  ];

  const makeAgent = (theme: "light" | "dark") => ({
    key: `host-scroll-qa/ag-scroll-${theme}`,
    id: `ag-scroll-${theme}`,
    localId: `ag-scroll-${theme}`,
    deviceId: "host-scroll-qa",
    deviceName: "Work Mac",
    source: "hc",
    harness: "claude-code",
    isShell: false,
    turn: INITIAL_TURN_COUNT,
    status: "idle",
    title: "滚动零闪屏与轮次目录验收",
    where: "pocket / 1",
    space: "pocket",
    spaceId: "sp-pocket",
    cwd: "/workspace/demo/pocket",
    model: "claude-sonnet-4-6",
    sessionKey: `claude:scroll-rail-qa-${theme}`,
    preview: `第 ${INITIAL_TURN_COUNT} 轮简短结论`,
    updatedAt: nowMs - ONE_MINUTE_MS,
    statusSince: nowMs - ONE_MINUTE_MS,
  });
  const agents = [makeAgent("light"), makeAgent("dark")];

  const server = http.createServer((req, res) => {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Pocket-Client",
      "Cache-Control": "no-store",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    let body: unknown = { ok: true };
    if (pathname === "/v1/auth/stream-ticket") body = { ticket: "qa-scroll-ticket", expiresAt: Date.now() + ONE_HOUR_MS };
    else if (pathname === "/v1/devices") body = { devices };
    else if (pathname === "/v1/tutorial") body = { status: 2 };
    else if (pathname === "/v1/lifecycle") body = { onboarding: { status: "completed", completedAt: nowMs - ONE_DAY_MS }, updatedAt: nowMs };
    res.writeHead(200, { ...cors, "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  });

  server.on("upgrade", (req, socket, head) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash("sha1").update(String(key) + WS_MAGIC_GUID).digest("base64");
    const protoHdr = req.headers["sec-websocket-protocol"];
    const selectedProto = typeof protoHdr === "string"
      ? protoHdr.split(",").map((s) => s.trim()).find(Boolean)
      : "";
    const hdrLines = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
    ];
    if (selectedProto) hdrLines.push(`Sec-WebSocket-Protocol: ${selectedProto}`);
    hdrLines.push("", "");
    socket.write(hdrLines.join("\r\n"));
    sockets.add(socket);

    if ((req.url || "").includes("/v1/ws")) {
      socket.write(
        encodeWsJson({
          type: "welcome",
          version: 1,
          serverVersion: "0.3.46-beta.35",
          tutorialStatus: 2,
          lifecycle: { onboarding: { status: "completed", completedAt: nowMs - ONE_DAY_MS } },
          device: devices[1],
          seq: 1,
        }),
      );
      socket.write(encodeWsJson({ type: "snapshot", seq: 2, devices, agents }));
    }

    let rx = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    socket.on("data", (chunk) => {
      rx = consumeWsFrames(Buffer.concat([rx, chunk]), (text) => {
        const msg = JSON.parse(text) as { type: string; id?: string; t?: number; method?: string; params?: Record<string, unknown> };
        if (msg.type === "ping") {
          socket.write(encodeWsJson({ type: "pong", t: msg.t ?? Date.now() }));
        } else if (msg.type === "stream_subscribe") {
          socket.write(encodeWsJson({ type: "stream_open", id: msg.id, result: {} }));
        } else if (msg.type === "rpc") {
          let result: unknown = { ok: true };
          if (msg.method === "session.events") {
            const reqAgent = typeof msg.params?.agent === "string" ? msg.params.agent : "";
            const themeSuffix = reqAgent.endsWith("-dark") ? "dark" : "light";
            const sessionKey = `claude:scroll-rail-qa-${themeSuffix}`;
            if (msg.params?.before === "older-page-1") {
              olderLoadCalls += 1;
              result = {
                sessionKey,
                events: olderPage1.map((ev) => ({ ...ev, session: sessionKey })),
                more: true,
                nextBefore: "older-page-2",
              };
            } else if (msg.params?.before === "older-page-2") {
              olderLoadCalls += 1;
              result = {
                sessionKey,
                events: olderPage2.map((ev) => ({ ...ev, session: sessionKey })),
                more: false,
                nextBefore: null,
              };
            } else {
              result = {
                sessionKey,
                events: initialEvents.map((ev) => ({ ...ev, session: sessionKey })),
                more: true,
                nextBefore: "older-page-1",
              };
            }
          } else if (msg.method === "session.children") {
            result = { children: [] };
          } else if (msg.method === "agent.commands") {
            result = { commands: [] };
          } else if (msg.method === "agent.models") {
            result = { models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }], current: "claude-sonnet-4-6" };
          } else if (msg.method === "agent.usage") {
            result = { quotas: [], updatedAt: nowMs };
          } else if (msg.method === "agent.runtime") {
            result = { processes: [] };
          } else if (msg.method === "agent.ports") {
            result = { ports: [] };
          } else if (msg.method === "terminal.read") {
            result = { cols: 100, rows: 30, lines: ["ready"], cursorX: 0, cursorY: 1, ts: nowMs };
          }
          socket.write(encodeWsJson({ type: "rpc_result", id: msg.id, result }));
        }
      });
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as import("node:net").AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    agentsByTheme: { light: agents[0]!, dark: agents[1]! },
    rawLeakNeedle,
    getOlderLoadCalls: () => olderLoadCalls,
    close: async () => {
      for (const s of sockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("b34 Real-Chromium Rapid Scroll Zero-Flicker & TurnRail Smooth Jump Gate", () => {
  test("Light + Dark: 44-step rapid alternating up/down scroll has 0 blank/yank/opacity flashes, and TurnRail directory + single-step smooth jumps work end-to-end", async (t) => {
    const relay = await startScrollRailMockRelay();
    t.after(async () => { await relay.close(); });

    const entry = String.raw`
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { Provider as TooltipProvider } from "@radix-ui/react-tooltip";
      import "/src/styles/tokens.css";
      import "/src/styles/app.css";
      import "/src/styles/shell.css";
      import "/src/styles/chat-tools.css";
      import "/src/styles/chat-stream.css";
      import "/src/styles/compact-trace.css";
      import { ToastProvider, PocketErrorBoundary } from "/src/components/PocketUI.tsx";
      import { AgentDetailPanel } from "/src/views/AgentsView.tsx";
      import { applyThemeAttribute, settingsStore } from "/src/lib/store.ts";
      import { startRelayLink, stopRelayLink } from "/src/lib/relay.ts";

      const mount = document.getElementById("test");
      mount.style.width = "100vw";
      mount.style.height = "100vh";
      mount.style.display = "flex";
      mount.style.flexDirection = "column";
      mount.style.overflow = "hidden";
      const root = createRoot(mount);

      const agentsByTheme = ${JSON.stringify(relay.agentsByTheme)};
      const relayUrl = ${JSON.stringify(relay.url)};

      window.run = (theme) => {
        const agent = agentsByTheme[theme];
        stopRelayLink();
        localStorage.clear();
        applyThemeAttribute(theme);
        settingsStore.set({
          server: relayUrl,
          deviceId: "viewer-scroll-qa",
          deviceName: "QA Browser",
          theme,
          tutorialStatus: 2,
          defaultAgentMode: "chat",
          notifications: false,
        });
        startRelayLink(relayUrl, "qa-scroll-token");
        flushSync(() => {
          root.render(
            React.createElement(
              TooltipProvider,
              null,
              React.createElement(
                ToastProvider,
                null,
                React.createElement(
                  PocketErrorBoundary,
                  { title: "界面渲染出错" },
                  React.createElement(AgentDetailPanel, {
                    key: theme,
                    agent,
                    initialTab: "chat",
                    mode: "chat",
                    embedded: true,
                    portalHost: false,
                    visible: true,
                    focused: true,
                  }),
                ),
              ),
            ),
          );
        });
      };
    `;

    await runRendererProbe(
      t,
      {
        entry,
        entries: [
          "src/views/AgentsView.tsx",
          "src/components/ChatTurnRail.tsx",
          "src/components/ChatTimeline.tsx",
        ],
      },
      async (page) => {
        await page.setViewport(VIEWPORT_WIDTH_PX, VIEWPORT_HEIGHT_PX);

        for (const theme of ["light", "dark"] as const) {
          await page.evalJson(`window.run(${JSON.stringify(theme)})`);
          await page.waitFor(
            `(() => {
              const sc = document.querySelector(".chat-scroll");
              return Boolean(
                sc &&
                (sc.textContent || "").includes("第 ${INITIAL_TURN_COUNT} 轮提问") &&
                document.querySelector('[data-testid="chat-turn-rail-directory-trigger"]')
              );
            })()`,
            WAIT_TIMEOUT_MS,
          );

          // 1. 44-step rapid alternating up/down scroll flicker audit
          const scrollAudit = (await page.evalJson(`(async () => {
            const sc = document.querySelector(".chat-scroll");
            const col = sc.querySelector(".t3-chat-column");
            const deltas = ${JSON.stringify(RAPID_ALTERNATING_DELTAS)};
            let blankFrames = 0;
            let spacerFlashFrames = 0;
            let backwardYanks = 0;
            let fadingFrames = 0;
            let cvAutoFrames = 0;
            const badSteps = [];

            const inspect = () => {
              const sr = sc.getBoundingClientRect();
              const beforeSp = sc.querySelector('[data-chat-spacer="before"]');
              const afterSp = sc.querySelector('[data-chat-spacer="after"]');
              const overlap = (el) => {
                if (!el) return 0;
                const r = el.getBoundingClientRect();
                return Math.max(0, Math.min(r.bottom, sr.bottom) - Math.max(r.top, sr.top));
              };
              const rows = [...col.children].filter((el) => !el.hasAttribute("data-chat-spacer"));
              let visibleRows = 0;
              let fading = 0;
              let cvAuto = 0;
              for (const el of rows) {
                const r = el.getBoundingClientRect();
                if (r.height <= 0 || r.bottom <= sr.top || r.top >= sr.bottom) continue;
                visibleRows += 1;
                const cs = getComputedStyle(el);
                if (parseFloat(cs.opacity) < ${MIN_OPAQUE_ALPHA}) fading += 1;
                if (cs.contentVisibility === "auto") cvAuto += 1;
              }
              return {
                scrollTop: Math.round(sc.scrollTop),
                scrollHeight: Math.round(sc.scrollHeight),
                clientHeight: Math.round(sc.clientHeight),
                visibleRows,
                fading,
                cvAuto,
                beforeOverlap: Math.round(overlap(beforeSp)),
                afterOverlap: Math.round(overlap(afterSp)),
              };
            };

            for (let i = 0; i < deltas.length; i += 1) {
              const delta = deltas[i];
              const beforeTop = sc.scrollTop;
              sc.dispatchEvent(new WheelEvent("wheel", { deltaY: delta, bubbles: true, cancelable: true }));
              const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
              const target = Math.max(0, Math.min(maxScroll, beforeTop + delta));
              sc.scrollTop = target;
              await new Promise((r) => requestAnimationFrame(r));
              const s = inspect();
              const yankedBack =
                (delta < 0 && s.scrollTop > beforeTop + ${YANK_TOLERANCE_PX}) ||
                (delta > 0 && s.scrollTop < beforeTop - ${YANK_TOLERANCE_PX});
              if (yankedBack) backwardYanks += 1;
              if (s.visibleRows === 0) blankFrames += 1;
              if (
                s.beforeOverlap > s.clientHeight * ${MAX_SPACER_VIEWPORT_RATIO} ||
                s.afterOverlap > s.clientHeight * ${MAX_SPACER_VIEWPORT_RATIO}
              ) {
                spacerFlashFrames += 1;
              }
              if (s.fading > 0) fadingFrames += 1;
              if (s.cvAuto > 0) cvAutoFrames += 1;
              if (yankedBack || s.visibleRows === 0 || s.fading > 0 || s.cvAuto > 0) {
                badSteps.push({ step: i, delta, beforeTop: Math.round(beforeTop), target: Math.round(target), ...s });
              }
            }
            return {
              windowed: col.getAttribute("data-chat-windowed"),
              totalSteps: deltas.length,
              blankFrames,
              spacerFlashFrames,
              backwardYanks,
              fadingFrames,
              cvAutoFrames,
              badSteps: badSteps.slice(0, 6),
            };
          })()`)) as {
            windowed: string | null;
            totalSteps: number;
            blankFrames: number;
            spacerFlashFrames: number;
            backwardYanks: number;
            fadingFrames: number;
            cvAutoFrames: number;
            badSteps: unknown[];
          };

          assert.equal(scrollAudit.windowed, "true", `[${theme}] expected windowed chat column`);
          assert.equal(scrollAudit.blankFrames, 0, `[${theme}] blank frames during rapid scroll: ${JSON.stringify(scrollAudit.badSteps)}`);
          assert.equal(scrollAudit.spacerFlashFrames, 0, `[${theme}] spacer flash frames during rapid scroll: ${JSON.stringify(scrollAudit.badSteps)}`);
          assert.equal(scrollAudit.backwardYanks, 0, `[${theme}] uncommanded backward scrollTop yanks: ${JSON.stringify(scrollAudit.badSteps)}`);
          assert.equal(scrollAudit.fadingFrames, 0, `[${theme}] row opacity < 0.99 remount flashes: ${JSON.stringify(scrollAudit.badSteps)}`);
          assert.equal(scrollAudit.cvAutoFrames, 0, `[${theme}] unexpected content-visibility: auto rows in windowed chat`);

          // 2. TurnRail hover preview sanitization & zero backdrop-filter blur
          const firstTickPos = (await page.evalJson(`(async () => {
            const track = document.querySelector(".chat-turn-rail-track");
            if (!track) return { ok: false, reason: "missing-track" };
            track.scrollTop = 0;
            track.dispatchEvent(new Event("scroll"));
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const tr = track.getBoundingClientRect();
            const ticks = [...track.querySelectorAll(".chat-turn-tick")];
            const visibleTicks = ticks.filter((el) => {
              const r = el.getBoundingClientRect();
              return r.height > 0 && r.top >= tr.top && r.bottom <= tr.bottom;
            });
            const targetTick =
              visibleTicks.find((el) => (el.getAttribute("aria-label") || "").includes("image-17.png")) ||
              visibleTicks[0];
            if (!targetTick) return { ok: false, reason: "no-visible-tick", totalTicks: ticks.length };
            const r = targetTick.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            const hit = document.elementFromPoint(x, y);
            return {
              ok: true,
              x,
              y,
              count: ticks.length,
              label: targetTick.getAttribute("aria-label") || "",
              hitTag: hit ? hit.tagName + "." + hit.className : "null",
              hitIsTick: Boolean(hit && (hit === targetTick || targetTick.contains(hit))),
            };
          })()`)) as {
            ok: boolean;
            reason?: string;
            x?: number;
            y?: number;
            count?: number;
            label?: string;
            hitTag?: string;
            hitIsTick?: boolean;
          };
          assert.equal(firstTickPos.ok, true, `[${theme}] TurnRail tick probe failed: ${JSON.stringify(firstTickPos)}`);
          assert.ok((firstTickPos.count ?? 0) >= MIN_DIRECTORY_TURNS, `[${theme}] expected >= ${MIN_DIRECTORY_TURNS} TurnRail ticks`);
          assert.equal(
            firstTickPos.hitIsTick,
            true,
            `[${theme}] TurnRail tick occluded at (${firstTickPos.x}, ${firstTickPos.y}) by ${firstTickPos.hitTag}`,
          );
          await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10 });
          await page.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: firstTickPos.x!,
            y: firstTickPos.y!,
          });
          await page.waitFor(`Boolean(document.querySelector(".chat-turn-preview"))`, WAIT_TIMEOUT_MS);
          const previewAudit = (await page.evalJson(`(() => {
            const p = document.querySelector(".chat-turn-preview");
            const cs = getComputedStyle(p);
            return {
              text: (p.textContent || "").trim(),
              backdropFilter: cs.backdropFilter || "none",
              webkitBackdropFilter: cs.webkitBackdropFilter || "none",
            };
          })()`)) as { text: string; backdropFilter: string; webkitBackdropFilter: string };
          assert.equal(previewAudit.backdropFilter, "none", `[${theme}] .chat-turn-preview must not use backdrop-filter blur`);
          assert.ok(
            !previewAudit.text.includes(relay.rawLeakNeedle),
            `[${theme}] TurnRail hover preview leaked raw local path: ${previewAudit.text}`,
          );
          assert.ok(
            previewAudit.text.includes("[图片: image-17.png]"),
            `[${theme}] TurnRail hover preview missing sanitized image tag: ${previewAudit.text}`,
          );

          // 3. Toggleable 「轮次目录」 directory popover + 「加载更早轮次」 + bidirectional Esc close
          await page.evalJson(`document.querySelector('[data-testid="chat-turn-rail-directory-trigger"]')?.click()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="chat-turn-rail-directory"]'))`, WAIT_TIMEOUT_MS);
          const dirAudit = (await page.evalJson(`(() => {
            const dir = document.querySelector('[data-testid="chat-turn-rail-directory"]');
            const r = dir.getBoundingClientRect();
            const items = [...dir.querySelectorAll('[data-testid="chat-turn-dir-item"]')];
            const text = dir.textContent || "";
            const hasLoadOlder = Boolean(dir.querySelector('[data-testid="chat-turn-rail-load-older-btn"]'));
            const hasClock = [...dir.querySelectorAll(".chat-turn-dir-item-right > span")].some((el) =>
              /^\\d{2}:\\d{2}$/.test((el.textContent || "").trim()),
            );
            return {
              inBounds: r.left >= 0 && r.right <= window.innerWidth + 1 && r.top >= 0 && r.bottom <= window.innerHeight + 1,
              itemCount: items.length,
              hasLoadOlder,
              hasClock,
              leaksRawPath: text.includes(${JSON.stringify(relay.rawLeakNeedle)}),
              hasSanitizedTag: text.includes("[图片: image-17.png]"),
            };
          })()`)) as {
            inBounds: boolean;
            itemCount: number;
            hasLoadOlder: boolean;
            hasClock: boolean;
            leaksRawPath: boolean;
            hasSanitizedTag: boolean;
          };
          assert.equal(dirAudit.inBounds, true, `[${theme}] TurnRail directory popover clipped outside viewport`);
          assert.ok(dirAudit.itemCount >= MIN_DIRECTORY_TURNS, `[${theme}] expected >= ${MIN_DIRECTORY_TURNS} turns in directory, got ${dirAudit.itemCount}`);
          assert.equal(dirAudit.leaksRawPath, false, `[${theme}] TurnRail directory leaked raw local path`);
          assert.equal(dirAudit.hasSanitizedTag, true, `[${theme}] TurnRail directory missing sanitized [图片: image-17.png] tag`);
          assert.equal(dirAudit.hasClock, true, `[${theme}] TurnRail directory missing HH:MM timestamp`);
          assert.equal(dirAudit.hasLoadOlder, true, `[${theme}] expected 加载更早轮次 button when hasOlderHistory=true`);

          // Click 加载更早轮次 on BOTH Light and Dark passes and verify earlier turns are prepended
          await page.waitFor(
            `(() => {
              const btn = document.querySelector('[data-testid="chat-turn-rail-load-older-btn"]');
              return Boolean(btn && !btn.disabled);
            })()`,
            WAIT_TIMEOUT_MS,
          );
          const countBeforeOlder = (await page.evalJson(
            `document.querySelectorAll('[data-testid="chat-turn-dir-item"]').length`,
          )) as number;
          const callsBefore = relay.getOlderLoadCalls();
          await page.evalJson(`document.querySelector('[data-testid="chat-turn-rail-load-older-btn"]')?.click()`);
          await page.waitFor(
            `document.querySelectorAll('[data-testid="chat-turn-dir-item"]').length >= ${countBeforeOlder + OLDER_TURN_COUNT}`,
            WAIT_TIMEOUT_MS,
          );
          assert.ok(relay.getOlderLoadCalls() > callsBefore, `[${theme}] expected onLoadOlderHistory RPC to run`);

          // Bidirectional Esc close & re-open
          await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
          await page.waitFor(`!document.querySelector('[data-testid="chat-turn-rail-directory"]')`, WAIT_TIMEOUT_MS);
          await page.evalJson(`document.querySelector('[data-testid="chat-turn-rail-directory-trigger"]')?.click()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="chat-turn-rail-directory"]'))`, WAIT_TIMEOUT_MS);

          // 4. Single-step smooth zero-flash jumps (cross-window to Turn 1, in-window to Turn 3, cross-window to latest)
          const verifyJump = async (itemIndex: number, jumpLabel: string) => {
            await page.evalJson(`(() => {
              if (!document.querySelector('[data-testid="chat-turn-rail-directory"]')) {
                document.querySelector('[data-testid="chat-turn-rail-directory-trigger"]')?.click();
              }
            })()`);
            await page.waitFor(`Boolean(document.querySelector('[data-testid="chat-turn-rail-directory"]'))`, WAIT_TIMEOUT_MS);
            const jumpAudit = (await page.evalJson(`(async () => {
              const items = [...document.querySelectorAll('[data-testid="chat-turn-dir-item"]')];
              const idx = ${itemIndex} < 0 ? items.length + ${itemIndex} : ${itemIndex};
              const btn = items[idx];
              if (!btn) return { ok: false, reason: "missing-dir-item" };
              const turnId = btn.getAttribute("data-turn-id") || "";
              btn.click();
              const sc = document.querySelector(".chat-scroll");
              for (let f = 0; f < ${JUMP_WAIT_FRAMES}; f += 1) {
                await new Promise((r) => requestAnimationFrame(r));
              }
              const landedTop = sc.scrollTop;
              let maxDrift = 0;
              for (let f = 0; f < ${SETTLE_CHECK_FRAMES}; f += 1) {
                await new Promise((r) => requestAnimationFrame(r));
                maxDrift = Math.max(maxDrift, Math.abs(sc.scrollTop - landedTop));
              }
              const sr = sc.getBoundingClientRect();
              const targetEl = turnId
                ? sc.querySelector('[data-turn-row-id="' + CSS.escape(turnId) + '"]')
                : null;
              const tr = targetEl ? targetEl.getBoundingClientRect() : null;
              const inViewport = Boolean(tr && tr.height > 0 && tr.bottom > sr.top && tr.top < sr.bottom);
              const visibleRows = [...sc.querySelectorAll("[data-turn-row-id]")].filter((el) => {
                const r = el.getBoundingClientRect();
                return r.height > 0 && r.bottom > sr.top && r.top < sr.bottom;
              }).length;
              return {
                ok: true,
                turnId,
                hasTargetEl: Boolean(targetEl),
                inViewport,
                visibleRows,
                maxDrift: Math.round(maxDrift * 100) / 100,
              };
            })()`)) as {
              ok: boolean;
              reason?: string;
              turnId?: string;
              hasTargetEl?: boolean;
              inViewport?: boolean;
              visibleRows?: number;
              maxDrift?: number;
            };
            assert.equal(jumpAudit.ok, true, `[${theme}:${jumpLabel}] jump setup failed: ${jumpAudit.reason}`);
            assert.ok((jumpAudit.visibleRows ?? 0) > 0, `[${theme}:${jumpLabel}] blank viewport after jump`);
            if (jumpAudit.turnId) {
              assert.equal(jumpAudit.inViewport, true, `[${theme}:${jumpLabel}] target row ${jumpAudit.turnId} not visible in viewport after jump`);
            }
            assert.ok(
              (jumpAudit.maxDrift ?? 999) <= MAX_POST_SETTLE_DRIFT_PX,
              `[${theme}:${jumpLabel}] double-jump post-settle drift=${jumpAudit.maxDrift}px (max ${MAX_POST_SETTLE_DRIFT_PX}px)`,
            );
          };

          await verifyJump(0, "cross-window-first-turn");
          await verifyJump(2, "in-window-third-turn");
          await verifyJump(-1, "cross-window-latest-turn");

          const hasBoundary = (await page.evalJson(
            `Boolean(document.querySelector(".err-boundary-title"))`,
          )) as boolean;
          assert.equal(hasBoundary, false, `[${theme}] React ErrorBoundary rendered`);
        }
      },
    );
  });
});
