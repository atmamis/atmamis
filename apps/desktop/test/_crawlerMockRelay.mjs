import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const DIST_DIR = path.join(DESKTOP_ROOT, "dist");
const SRC_DIR = path.join(DESKTOP_ROOT, "src");

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WS_FIN_TEXT_OPCODE = 0x81;
const WS_FIN_PONG_OPCODE = 0x8a;
const WS_FIN_CLOSE_OPCODE = 0x88;
const WS_OPCODE_MASK = 0x0f;
const WS_OPCODE_CLOSE = 0x8;
const WS_OPCODE_PING = 0x9;
const WS_OPCODE_TEXT = 0x1;
const WS_LEN_MASK = 0x7f;
const WS_MASK_BIT = 0x80;
const WS_EXT_LEN_16 = 126;
const WS_EXT_LEN_64 = 127;
const WS_MAX_SHORT_LEN = 125;
const WS_MAX_MID_LEN = 65_535;
const WS_MASK_KEY_BYTES = 4;
const WS_HEADER_MIN_BYTES = 2;
const WS_HEADER_16_EXTRA_BYTES = 2;
const WS_HEADER_64_EXTRA_BYTES = 8;

const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 3_600_000;
const ONE_DAY_MS = 86_400_000;
const FIVE_HOURS_MIN = 300;
const SEVEN_DAYS_MIN = 10_080;
const LONG_CHAT_PAIR_COUNT = 32;
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2f0AAAAASUVORK5CYII=";

const MIME_BY_EXT = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".mjs", "application/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".woff2", "font/woff2"],
  [".wasm", "application/wasm"],
  [".webmanifest", "application/manifest+json"],
  [".ico", "image/x-icon"],
  [".mp3", "audio/mpeg"],
  [".mp4", "video/mp4"],
]);

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len <= WS_MAX_SHORT_LEN) {
    header = Buffer.alloc(WS_HEADER_MIN_BYTES);
    header[0] = opcode;
    header[1] = len;
  } else if (len <= WS_MAX_MID_LEN) {
    header = Buffer.alloc(WS_HEADER_MIN_BYTES + WS_HEADER_16_EXTRA_BYTES);
    header[0] = opcode;
    header[1] = WS_EXT_LEN_16;
    header.writeUInt16BE(len, WS_HEADER_MIN_BYTES);
  } else {
    header = Buffer.alloc(WS_HEADER_MIN_BYTES + WS_HEADER_64_EXTRA_BYTES);
    header[0] = opcode;
    header[1] = WS_EXT_LEN_64;
    header.writeBigUInt64BE(BigInt(len), WS_HEADER_MIN_BYTES);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendWsJson(socket, obj) {
  if (socket.destroyed || !socket.writable) return;
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  socket.write(encodeWsFrame(WS_FIN_TEXT_OPCODE, payload));
}

function consumeWsBuffer(buf, onFrame) {
  let offset = 0;
  while (buf.length - offset >= WS_HEADER_MIN_BYTES) {
    const first = buf[offset];
    const second = buf[offset + 1];
    const opcode = first & WS_OPCODE_MASK;
    const masked = (second & WS_MASK_BIT) !== 0;
    let payloadLen = second & WS_LEN_MASK;
    let pos = offset + WS_HEADER_MIN_BYTES;

    if (payloadLen === WS_EXT_LEN_16) {
      if (buf.length - pos < WS_HEADER_16_EXTRA_BYTES) break;
      payloadLen = buf.readUInt16BE(pos);
      pos += WS_HEADER_16_EXTRA_BYTES;
    } else if (payloadLen === WS_EXT_LEN_64) {
      if (buf.length - pos < WS_HEADER_64_EXTRA_BYTES) break;
      payloadLen = Number(buf.readBigUInt64BE(pos));
      pos += WS_HEADER_64_EXTRA_BYTES;
    }

    const maskLen = masked ? WS_MASK_KEY_BYTES : 0;
    if (buf.length - pos < maskLen + payloadLen) break;

    let payload;
    if (masked) {
      const mask = buf.subarray(pos, pos + WS_MASK_KEY_BYTES);
      pos += WS_MASK_KEY_BYTES;
      payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = buf[pos + i] ^ mask[i % WS_MASK_KEY_BYTES];
      }
    } else {
      payload = buf.subarray(pos, pos + payloadLen);
    }
    offset = pos + payloadLen;
    onFrame(opcode, payload);
  }
  return buf.subarray(offset);
}

function newestMtimeMs(dir) {
  let newest = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs > newest) newest = st.mtimeMs;
        } catch {
          // ignore transient files
        }
      }
    }
  }
  return newest;
}

/**
 * Resolves a fresh compiled production `dist/` directory. Reuses `apps/desktop/dist/`
 * when `dist/index.html` exists and is newer than `apps/desktop/src/**`; otherwise
 * compiles a clean isolated production bundle into a temporary directory via Vite.
 */
export async function ensureFreshProductionDistDir() {
  const indexHtml = path.join(DIST_DIR, "index.html");
  if (fs.existsSync(indexHtml)) {
    const distMtime = fs.statSync(indexHtml).mtimeMs;
    const srcMtime = newestMtimeMs(SRC_DIR);
    if (distMtime >= srcMtime) {
      return { distDir: DIST_DIR, cleanup: () => {} };
    }
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-crawler-dist-"));
  const { build } = await import("vite");
  await build({
    root: DESKTOP_ROOT,
    configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
    logLevel: "error",
    build: {
      outDir: tmpDir,
      emptyOutDir: true,
    },
  });
  return {
    distDir: tmpDir,
    cleanup: () => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },
  };
}

/** Serves a compiled production `dist/` directory over an ephemeral loopback HTTP port. */
export async function startStaticDistServer(distDir) {
  const server = http.createServer((req, res) => {
    const rawUrl = (req.url || "/").split("?")[0];
    if (rawUrl === "/__seed__") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end('<!doctype html><html><head><title>seed</title></head><body data-crawler-seed="1"></body></html>');
      return;
    }
    const rel = rawUrl === "/" ? "index.html" : rawUrl.replace(/^\/+/, "");
    const safePath = path.resolve(distDir, rel);
    const inDist = safePath === distDir || safePath.startsWith(distDir + path.sep);
    let target = inDist && fs.existsSync(safePath) && fs.statSync(safePath).isFile()
      ? safePath
      : path.join(distDir, "index.html");
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_BY_EXT.get(ext) || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    fs.createReadStream(target).pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/`;
  return {
    url,
    port: addr.port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function buildLongConversationEvents(nowMs) {
  const events = [];
  for (let i = 0; i < LONG_CHAT_PAIR_COUNT; i += 1) {
    const baseTs = nowMs - (LONG_CHAT_PAIR_COUNT - i) * ONE_MINUTE_MS;
    const turnNo = i + 1;
    events.push({
      id: `ev-long-u-${turnNo}`,
      session: "claude:qa-long-1",
      pos: String(events.length + 1),
      ts: baseTs,
      kind: "user_message",
      text: `第 ${turnNo} 轮验收任务：核对跨设备工作区与聊天时间线渲染完整性。`,
    });
    events.push({
      id: `ev-long-a-${turnNo}`,
      session: "claude:qa-long-1",
      pos: String(events.length + 1),
      ts: baseTs + 500,
      kind: "assistant_message",
      text: `已完成第 ${turnNo} 轮核对：消息条目 **#${turnNo}** 正常渲染，列表滚动位置与高度缓存稳定。`,
    });
  }
  return events;
}

/**
 * Starts a full-featured loopback HTTP + RFC-6455 WebSocket Mock Relay server so the
 * unmodified production `<App />` bundle runs against real `fetch()` and `WebSocket`
 * paths with rich multi-host, multi-space, long-timeline, non-main Project Assistant,
 * Social Phone, Feishu, Quotas, Accounts, Files, and Portal fixtures.
 */
export async function startCrawlerMockRelay() {
  const nowMs = Date.now();
  const anchorHour = Math.floor(nowMs / ONE_HOUR_MS) * ONE_HOUR_MS;
  const sockets = new Set();

  const devices = [
    {
      id: "host-mac",
      name: "Work Mac",
      kind: "host",
      platform: "darwin",
      online: true,
      createdAt: nowMs - ONE_DAY_MS,
      lastSeenAt: nowMs,
      sources: ["hc", "uniflo"],
      version: "0.3.46-beta.34",
      capabilities: { serverMigration: true },
    },
    {
      id: "host-linux",
      name: "Build Box",
      kind: "host",
      platform: "linux",
      online: true,
      createdAt: nowMs - ONE_DAY_MS,
      lastSeenAt: nowMs,
      sources: ["hc", "uniflo"],
      version: "0.3.46-beta.34",
      capabilities: { serverMigration: true },
    },
    {
      id: "dev-viewer-qa",
      name: "QA Browser",
      kind: "viewer",
      platform: "h5-macos",
      online: true,
      createdAt: nowMs - ONE_HOUR_MS,
      lastSeenAt: nowMs,
    },
  ];

  const spacesByHost = {
    "host-mac": [
      { id: "sp-pocket", name: "pocket", dir: "/workspace/demo/pocket" },
      { id: "sp-mobile", name: "mobile", dir: "/workspace/demo/mobile" },
    ],
    "host-linux": [
      { id: "sp-relay", name: "relay", dir: "/workspace/demo/relay" },
    ],
  };

  const agents = [
    {
      key: "host-mac/ag-long",
      id: "ag-long",
      localId: "ag-long",
      deviceId: "host-mac",
      deviceName: "Work Mac",
      source: "hc",
      harness: "claude-code",
      isShell: false,
      turn: LONG_CHAT_PAIR_COUNT,
      status: "idle",
      title: "长对话时间线虚拟化回归",
      where: "pocket / 1",
      space: "pocket",
      spaceId: "sp-pocket",
      cwd: "/workspace/demo/pocket",
      model: "claude-sonnet-4-6",
      sessionKey: "claude:qa-long-1",
      preview: "已完成第 32 轮核对：消息条目 #32 正常渲染。",
      updatedAt: nowMs - ONE_MINUTE_MS,
      statusSince: nowMs - ONE_MINUTE_MS,
    },
    {
      key: "host-mac/ag-codex",
      id: "ag-codex",
      localId: "ag-codex",
      deviceId: "host-mac",
      deviceName: "Work Mac",
      source: "hc",
      harness: "codex",
      isShell: false,
      turn: 1,
      status: "working",
      title: "额度切号与账号池同步验证",
      where: "pocket / 2",
      space: "pocket",
      spaceId: "sp-pocket",
      cwd: "/workspace/demo/pocket",
      model: "gpt-5.4",
      sessionKey: "codex:qa-2",
      preview: "正在执行端到端同步检查…",
      updatedAt: nowMs - ONE_MINUTE_MS * 2,
      statusSince: nowMs - ONE_MINUTE_MS * 2,
    },
    {
      key: "host-mac/ag-mobile",
      id: "ag-mobile",
      localId: "ag-mobile",
      deviceId: "host-mac",
      deviceName: "Work Mac",
      source: "hc",
      harness: "gemini",
      isShell: false,
      turn: 1,
      status: "blocked",
      title: "移动端 Liquid Glass 校验",
      where: "mobile / 1",
      space: "mobile",
      spaceId: "sp-mobile",
      cwd: "/workspace/demo/mobile",
      model: "gemini-2.5-pro",
      sessionKey: "gemini:qa-3",
      preview: "等待确认发布参数",
      updatedAt: nowMs - ONE_MINUTE_MS * 3,
      statusSince: nowMs - ONE_MINUTE_MS * 3,
    },
    {
      key: "host-linux/ag-relay",
      id: "ag-relay",
      localId: "ag-relay",
      deviceId: "host-linux",
      deviceName: "Build Box",
      source: "hc",
      harness: "omp",
      isShell: false,
      turn: 1,
      status: "done",
      title: "中继服务健康巡检",
      where: "relay / 1",
      space: "relay",
      spaceId: "sp-relay",
      cwd: "/workspace/demo/relay",
      model: "claude-opus-4-6",
      sessionKey: "omp:qa-4",
      preview: "全部检查通过",
      updatedAt: nowMs - ONE_MINUTE_MS * 4,
      statusSince: nowMs - ONE_MINUTE_MS * 4,
    },
  ];

  const longEvents = buildLongConversationEvents(nowMs);
  const shortEvents = [
    { id: "ev-short-u-1", session: "codex:qa-2", pos: "1", ts: nowMs - ONE_MINUTE_MS * 2, kind: "user_message", text: "检查当前工作区构建状态。" },
    { id: "ev-short-a-1", session: "codex:qa-2", pos: "2", ts: nowMs - ONE_MINUTE_MS, kind: "assistant_message", text: "工作区状态正常，依赖与配置均已就绪。" },
  ];

  const projectBotsOverview = {
    generatedAt: nowMs,
    llmCalls: 0,
    activeProjectId: null,
    totalProjects: 2,
    totals: { needs_you: 1, working: 1, waiting: 0, planned: 0, done: 1, canceled: 0 },
    projects: [
      {
        bot: {
          projectId: "bot-reviewer",
          name: "发布评审助理",
          repoPath: "/workspace/demo/pocket",
          color: "#E11D48",
          soulSummary: "负责发布门禁与代码评审",
          memorySummary: "重点关注回归测试与零白屏",
          secretGrants: [],
          advisorEnabled: true,
          roleKind: "project",
          specialty: "发布评审",
          deviceId: "host-mac",
          spaceId: "sp-pocket",
          spaceName: "pocket",
          createdAt: nowMs - ONE_DAY_MS,
          updatedAt: nowMs - ONE_MINUTE_MS,
        },
        counts: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 1, canceled: 0 },
        totalItems: 2,
        latestUpdatedAt: nowMs - ONE_MINUTE_MS,
      },
      {
        bot: {
          projectId: "bot-ops",
          name: "运维巡检助理",
          repoPath: "/workspace/demo/relay",
          color: "#059669",
          soulSummary: "负责服务健康与日志巡检",
          memorySummary: "持续观察节点状态",
          secretGrants: [],
          advisorEnabled: true,
          roleKind: "ops",
          specialty: "巡检运维",
          deviceId: "host-linux",
          spaceId: "sp-relay",
          spaceName: "relay",
          createdAt: nowMs - ONE_DAY_MS,
          updatedAt: nowMs - ONE_MINUTE_MS * 2,
        },
        counts: { needs_you: 0, working: 1, waiting: 0, planned: 0, done: 0, canceled: 0 },
        totalItems: 1,
        latestUpdatedAt: nowMs - ONE_MINUTE_MS * 2,
      },
    ],
  };

  let socialThreads = [
    {
      id: "feishu:oc_qa_group_1",
      assistantId: "main",
      assistantName: "小羊",
      bindingId: "fb_qa_1",
      connectorId: "conn_feishu_1",
      roomId: "oc_qa_group_1",
      channel: "feishu",
      channelLabel: "飞书",
      chatType: "group",
      title: "产品发布群",
      subtitle: "飞书 · 群聊",
      status: "replied",
      takenOver: false,
      unreadCount: 1,
      updatedAt: nowMs - ONE_MINUTE_MS,
      messages: [
        {
          id: "msg-f1",
          role: "peer",
          sender: "研发同事",
          text: "请确认本轮客户端回归测试结果。",
          ts: nowMs - ONE_MINUTE_MS * 2,
        },
        {
          id: "msg-f2",
          role: "assistant",
          sender: "小羊",
          text: "已完成全部页面回归检查，零报错。",
          ts: nowMs - ONE_MINUTE_MS,
        },
      ],
    },
    {
      id: "feishu:oc_qa_bot_1",
      assistantId: "bot-reviewer",
      assistantName: "发布评审助理",
      bindingId: "fb_qa_bot_1",
      connectorId: "conn_feishu_2",
      roomId: "oc_qa_bot_1",
      channel: "feishu",
      channelLabel: "飞书",
      chatType: "group",
      title: "评审协作群",
      subtitle: "飞书 · 群聊",
      status: "replied",
      takenOver: false,
      unreadCount: 0,
      updatedAt: nowMs - ONE_MINUTE_MS * 3,
      messages: [
        {
          id: "msg-b1",
          role: "peer",
          sender: "测试同学",
          text: "请核对项目助理手机动态页。",
          ts: nowMs - ONE_MINUTE_MS * 3,
        },
      ],
    },
  ];

  const socialPhoneState = () => ({
    ok: true,
    assistants: [
      { id: "main", name: "小羊", generationUid: "gen_main", connectedChannels: ["feishu"] },
      { id: "bot-reviewer", name: "发布评审助理", generationUid: "gen_bot_reviewer", connectedChannels: ["feishu"] },
    ],
    accounts: [
      {
        id: "fb_qa_1",
        bindingId: "fb_qa_1",
        connectorId: "conn_feishu_1",
        assistantId: "main",
        channel: "feishu",
        channelLabel: "飞书",
        displayName: "小羊（飞书）",
        enabled: true,
        liveState: "connected",
      },
      {
        id: "fb_qa_bot_1",
        bindingId: "fb_qa_bot_1",
        connectorId: "conn_feishu_2",
        assistantId: "bot-reviewer",
        channel: "feishu",
        channelLabel: "飞书",
        displayName: "发布评审助理（飞书）",
        enabled: true,
        liveState: "connected",
      },
    ],
    threads: socialThreads,
    approvals: [],
  });

  const feishuBindings = [
    {
      id: "fb_qa_1",
      targetKind: "main",
      targetId: "main",
      connectorId: "conn_feishu_1",
      region: "feishu",
      appIdHint: "cli_qa_0001",
      botOpenId: "ou_qa_0001",
      feishuName: "小羊（飞书）",
      assistantName: "小羊",
      status: "connected",
      groupPolicy: "work_group_oncall",
      allowPeerDm: true,
      syncStates: [],
      consoleUrl: "https://open.feishu.cn/app/cli_qa_0001/baseinfo",
      createdAt: nowMs - ONE_DAY_MS,
      updatedAt: nowMs - ONE_MINUTE_MS,
    },
  ];

  const assistantConfig = {
    rev: 1,
    name: "小羊",
    onboardingCompleted: true,
    providers: [
      {
        id: "openai",
        label: "OpenAI",
        protocol: "openai",
        baseUrl: "https://api.pocket.example.com/v1",
        key: { set: true, hint: "qa12", from: "server" },
        from: "server",
      },
      {
        id: "anthropic",
        label: "Anthropic",
        protocol: "anthropic",
        baseUrl: "https://anthropic.pocket.example.com/v1",
        key: { set: true, hint: "qa34", from: "phone" },
        from: "phone",
      },
    ],
    models: [
      { provider: "openai", model: "gpt-5.4" },
      { provider: "anthropic", model: "claude-sonnet-4-6" },
    ],
    voice: {
      provider: "openai-realtime",
      url: "wss://api.pocket.example.com/v1/realtime",
      model: "gpt-realtime",
      voice: "marin",
      speed: 1.0,
      key: { set: true, hint: "qa", from: "server" },
    },
    autoFailover: true,
    edited: false,
    warnings: [],
    connectors: [],
  };
  const assistantSettings = {
    customName: "小羊",
    teaHouseEnabled: true,
    autoSpeak: false,
    onboardingCompleted: true,
  };

  const assistantItems = [
    {
      id: "asst-1",
      role: "user",
      text: "帮我巡检所有工作区与额度状态。",
      ts: nowMs - ONE_MINUTE_MS * 3,
    },
    {
      id: "asst-2",
      role: "assistant",
      text: "已巡检 **Work Mac** 与 **Build Box**，当前共有 4 个会话、2 个项目助理和 1 条低额度提醒。",
      ts: nowMs - ONE_MINUTE_MS * 2,
    },
  ];

  const assistantWorkspace = {
    version: 1,
    tasks: [
      {
        id: "task-qa-1",
        title: "核对全站页面零渲染报错",
        status: "pending",
        priority: "high",
        dueDate: "2027-01-02",
        createdAt: nowMs - ONE_HOUR_MS,
        updatedAt: nowMs - ONE_MINUTE_MS,
      },
      {
        id: "task-qa-2",
        title: "确认跨设备账号池同步",
        status: "done",
        priority: "medium",
        dueDate: "2027-01-02",
        createdAt: nowMs - ONE_HOUR_MS * 2,
        updatedAt: nowMs - ONE_MINUTE_MS * 5,
      },
    ],
    feeds: [],
  };

  const accountsByHost = {
    "host-mac": [
      {
        id: "codex-active-0",
        provider: "codex",
        accountKey: "acct:codex-primary",
        label: "主账号 · 已用完",
        maskedEmail: "pr***@pocket.example.com",
        plan: "Plus",
        isActive: true,
        switchable: true,
        status: "ok",
        primaryRemainPct: 0,
        primaryResetAt: anchorHour + ONE_HOUR_MS * 2,
        lastSeenAt: nowMs - ONE_MINUTE_MS,
        hostId: "host-mac",
        hostName: "Work Mac",
      },
      {
        id: "codex-standby-100",
        provider: "codex",
        accountKey: "acct:codex-backup",
        label: "备用账号 · 满额",
        maskedEmail: "bk***@pocket.example.com",
        plan: "Pro",
        isActive: false,
        switchable: true,
        status: "ok",
        primaryRemainPct: 100,
        primaryResetAt: anchorHour + ONE_HOUR_MS * 4,
        lastSeenAt: nowMs - ONE_MINUTE_MS,
        hostId: "host-mac",
        hostName: "Work Mac",
      },
      {
        id: "codex-dup-slot",
        provider: "codex",
        accountKey: "acct:codex-backup",
        label: "备用账号副本",
        maskedEmail: "bk***@pocket.example.com",
        plan: "Pro",
        isActive: false,
        switchable: true,
        status: "ok",
        primaryRemainPct: 100,
        lastSeenAt: nowMs - ONE_MINUTE_MS,
        hostId: "host-mac",
        hostName: "Work Mac",
      },
    ],
    "host-linux": [
      {
        id: "claude-linux-low",
        provider: "claude",
        accountKey: "acct:claude-main",
        label: "Claude 主账号",
        maskedEmail: "cl***@pocket.example.com",
        plan: "Max",
        isActive: true,
        switchable: true,
        status: "ok",
        primaryRemainPct: 14,
        primaryResetAt: anchorHour + ONE_HOUR_MS * 3,
        lastSeenAt: nowMs - ONE_MINUTE_MS,
        hostId: "host-linux",
        hostName: "Build Box",
      },
    ],
  };

  function handleRpc(toHost, method, params) {
    const hostId = toHost || "host-mac";
    const hostName = devices.find((d) => d.id === hostId)?.name || hostId;
    if (method === "spaces.list") {
      return { spaces: spacesByHost[hostId] || [] };
    }
    if (method === "agents.list") {
      return { agents: agents.filter((a) => a.deviceId === hostId) };
    }
    if (method === "session.events") {
      const isLong =
        String(params?.agent || "").includes("ag-long") ||
        params?.session === "claude:qa-long-1" ||
        params?.sessionKey === "claude:qa-long-1";
      const list = isLong ? longEvents : shortEvents;
      const sessionKey = isLong ? "claude:qa-long-1" : "codex:qa-2";
      return { sessionKey, events: list, more: false, nextBefore: null };
    }
    if (method === "session.children") {
      return { children: [] };
    }
    if (method === "terminal.read") {
      return {
        cols: 100,
        rows: 30,
        lines: ["$ pocket status", "Work Mac online · 4 agents ready"],
        cursorX: 0,
        cursorY: 2,
        ts: nowMs,
      };
    }
    if (method === "files.list") {
      return {
        root: "/workspace/demo/pocket",
        path: String(params?.path ?? ""),
        entries: [
          { name: "preview.png", path: "preview.png", kind: "file", size: 2048, mtime: nowMs - ONE_MINUTE_MS },
          { name: "walkthrough.mp4", path: "walkthrough.mp4", kind: "file", size: 16384, mtime: nowMs - ONE_MINUTE_MS },
          { name: "index.ts", path: "index.ts", kind: "file", size: 512, mtime: nowMs - ONE_MINUTE_MS },
          { name: "README.md", path: "README.md", kind: "file", size: 320, mtime: nowMs - ONE_MINUTE_MS },
        ],
        truncated: false,
      };
    }
    if (method === "files.read") {
      const reqPath = String(params?.path ?? "index.ts");
      if (reqPath.endsWith(".png")) {
        return {
          path: reqPath,
          size: 68,
          mtime: nowMs - ONE_MINUTE_MS,
          binary: true,
          kind: "image",
          mime: "image/png",
          dataUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
          base64: SAMPLE_PNG_BASE64,
          truncated: false,
        };
      }
      if (reqPath.endsWith(".mp4")) {
        return {
          path: reqPath,
          size: 16384,
          mtime: nowMs - ONE_MINUTE_MS,
          binary: true,
          kind: "video",
          mime: "video/mp4",
          truncated: false,
        };
      }
      return {
        path: reqPath,
        size: 128,
        mtime: nowMs - ONE_MINUTE_MS,
        binary: false,
        kind: "text",
        text: "export const crawlerCheck = true;\n",
        encoding: "utf-8",
        bom: false,
        truncated: false,
        language: reqPath.endsWith(".md") ? "md" : "ts",
      };
    }
    if (method === "git.status") {
      return { branch: "main", ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [] };
    }
    if (method === "git.log") {
      return { commits: [] };
    }
    if (method === "git.diff") {
      return { diff: "" };
    }
    if (method === "host.quotas") {
      if (hostId === "host-linux") {
        return {
          updatedAt: nowMs,
          accounts: [
            {
              id: "claude-linux-low",
              provider: "anthropic",
              source: "claude",
              account: "cl***@pocket.example.com",
              accountKey: "acct:claude-main",
              isActive: true,
              switchable: true,
              plan: "Max",
              status: "ok",
              quotaCount: 1,
              hostId,
              hostName,
            },
          ],
          quotas: [
            {
              id: "claude-5h",
              provider: "anthropic",
              source: "claude",
              label: "5h 窗口",
              usedPct: 86,
              remainPct: 14,
              usedText: "已用 86%",
              remainText: "剩 14%",
              resetAt: anchorHour + ONE_HOUR_MS * 3,
              windowMin: FIVE_HOURS_MIN,
              hostId,
              hostName,
            },
          ],
          sources: ["claude"],
        };
      }
      return {
        updatedAt: nowMs,
        accounts: [
          {
            id: "codex-active-0",
            provider: "openai",
            source: "codex",
            account: "pr***@pocket.example.com",
            accountKey: "acct:codex-primary",
            isActive: true,
            switchable: true,
            plan: "Plus",
            status: "ok",
            quotaCount: 1,
            hostId,
            hostName,
          },
        ],
        quotas: [
          {
            id: "codex-5h",
            provider: "openai",
            source: "codex",
            label: "5h 窗口",
            usedPct: 100,
            remainPct: 0,
            usedText: "已用 100%",
            remainText: "剩 0%",
            resetAt: anchorHour + ONE_HOUR_MS * 2,
            windowMin: FIVE_HOURS_MIN,
            hostId,
            hostName,
          },
          {
            id: "agy-7d",
            provider: "google",
            source: "agy",
            label: "周限额",
            usedPct: 12,
            remainPct: 88,
            usedText: "已用 12%",
            remainText: "剩 88%",
            resetAt: anchorHour + ONE_DAY_MS * 3,
            windowMin: SEVEN_DAYS_MIN,
            hostId,
            hostName,
          },
        ],
        sources: ["codex", "agy"],
      };
    }
    if (method === "accounts.list") {
      return {
        accounts: accountsByHost[hostId] || [],
        updatedAt: nowMs,
        hostId,
        hostName,
      };
    }
    if (method === "accounts.policy.get") {
      return {
        policy: { autoSwitchEnabled: false, warnRemainingPct: 20, pausedAccountIds: {} },
        updatedAt: nowMs,
      };
    }
    if (method === "host.usage") {
      const win = params?.window === "24h" || params?.window === "30d" ? params.window : "7d";
      const makeRow = (key, label, costUsd, sessions, input, output) => ({
        key,
        label,
        sessions,
        steps: sessions * 8,
        prompts: sessions * 3,
        input,
        output,
        cacheRead: input * 2,
        cacheWrite: Math.round(input * 0.2),
        costUsd,
      });
      const byProject = [
        makeRow("/workspace/demo/pocket", "pocket", 8.2, 12, 80_000, 30_000),
        makeRow("/workspace/demo/relay", "relay", 4.2, 6, 40_000, 15_000),
      ];
      const byHarness = [
        makeRow("claude", "claude", 8.2, 12, 80_000, 30_000),
        makeRow("codex", "codex", 4.2, 6, 40_000, 15_000),
      ];
      const byModel = [
        makeRow("claude-sonnet-4-6", "claude-sonnet-4-6", 8.2, 12, 80_000, 30_000),
        makeRow("gpt-5.4", "gpt-5.4", 4.2, 6, 40_000, 15_000),
      ];
      const byDay = [
        makeRow("2027-01-01", "2027-01-01", 6.1, 9, 60_000, 22_000),
        makeRow("2027-01-02", "2027-01-02", 6.3, 9, 60_000, 23_000),
      ];
      const total = makeRow("total", "total", 12.4, 18, 120_000, 45_000);
      return {
        window: win,
        since: nowMs - ONE_DAY_MS * 7,
        fetchedAt: nowMs,
        available: true,
        hostId,
        hostName,
        total,
        byHarness,
        byProject,
        byModel,
        byDay,
      };
    }
    if (method === "host.info") {
      return { hostname: hostName, platform: hostId === "host-linux" ? "linux" : "darwin", version: "0.3.46-beta.34" };
    }
    if (method === "host.metrics") {
      return { cpuUsage: 24, memUsed: 8_000_000_000, memTotal: 32_000_000_000, ts: nowMs };
    }
    if (method === "agent.usage") {
      return { quotas: [], updatedAt: nowMs };
    }
    if (method === "agent.models") {
      return { models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }], current: "claude-sonnet-4-6" };
    }
    if (method === "agent.commands") {
      return { commands: [] };
    }
    if (method === "agent.runtime") {
      return { processes: [] };
    }
    if (method === "agent.ports") {
      return { ports: [] };
    }
    if (method === "portal.list") {
      return {
        items: [],
        capabilities: { supported: true, browser: true, window: true },
      };
    }
    if (method === "portal.egoSpaces" || method === "browser.status") {
      return { supported: true, enabled: true, spaces: [] };
    }
    if (method === "cu.status") {
      return { supported: true, installed: true, enabled: true };
    }
    if (method === "tools.check") {
      return { tools: [], checkedAt: nowMs };
    }
    if (method === "restore.list") {
      return { items: [] };
    }
    return { ok: true };
  }

  function routeRest(req, bodyText) {
    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = parsed.pathname;
    if (pathname === "/v1/health") {
      return { ok: true, version: "0.3.46-beta.34", workspaceMigration: true };
    }
    if (pathname === "/v1/auth/stream-ticket") {
      return { ticket: "qa-stream-ticket", expiresAt: Date.now() + ONE_HOUR_MS };
    }
    if (pathname === "/v1/devices") {
      return { devices };
    }
    if (pathname === "/v1/assistant/project-bots/overview") {
      return projectBotsOverview;
    }
    if (pathname === "/v1/assistant/social-phone/state") {
      return socialPhoneState();
    }
    if (pathname.startsWith("/v1/assistant/social-phone/") && pathname.endsWith("/reply") && req.method === "POST") {
      let body = {};
      try { body = JSON.parse(bodyText || "{}"); } catch { /* ignore */ }
      const takeOver = body?.takeOver === true;
      socialThreads = socialThreads.map((t, idx) =>
        idx === 0 ? { ...t, takenOver: takeOver, status: takeOver ? "taken_over" : "replied" } : t,
      );
      return { ok: true, deliveryState: "sent", thread: socialThreads[0] };
    }
    if (pathname === "/v1/assistant/feishu/bindings" || pathname === "/v1/assistant/feishu") {
      return { ok: true, bindings: feishuBindings, roomPolicies: [] };
    }
    if (pathname === "/v1/assistant/config") {
      return assistantConfig;
    }
    if (pathname === "/v1/assistant/prompts") {
      return { prompts: [] };
    }
    if (pathname === "/v1/assistant/thread" || pathname === "/v1/assistant") {
      return {
        items: assistantItems,
        reminders: [],
        unread: 0,
        settings: assistantSettings,
      };
    }
    if (pathname === "/v1/assistant/workspace") {
      return assistantWorkspace;
    }
    if (pathname.startsWith("/v1/assistant/memories")) {
      return {
        items: [
          {
            id: "mem-core-1",
            tier: "core",
            category: "preference",
            content: "全站页面回归需保证零 React 报错。",
            pinned: true,
            createdAt: nowMs - ONE_HOUR_MS,
            updatedAt: nowMs - ONE_MINUTE_MS,
          },
        ],
        core: [
          {
            id: "mem-core-1",
            tier: "core",
            category: "preference",
            content: "全站页面回归需保证零 React 报错。",
            pinned: true,
            createdAt: nowMs - ONE_HOUR_MS,
            updatedAt: nowMs - ONE_MINUTE_MS,
          },
        ],
        recall: [],
        edges: [],
        total: 1,
      };
    }
    if (pathname.startsWith("/v1/assistant/memos")) {
      return { memos: [] };
    }
    if (pathname === "/v1/assistant/needs-you") {
      return { items: [] };
    }
    if (pathname.startsWith("/v1/assistant/bot-rooms")) {
      return { rooms: [], unread: 0 };
    }
    if (pathname.startsWith("/v1/assistant/plugins")) {
      return { plugins: [] };
    }
    if (pathname === "/v1/assistant/connectors/discover") {
      return { connectors: [] };
    }
    if (pathname === "/v1/tea/bootstrap") {
      return { ok: true, enabled: true, identity: null, rooms: [], peers: [] };
    }
    if (pathname === "/v1/tutorial") {
      return { status: 2 };
    }
    if (pathname === "/v1/lifecycle") {
      return {
        onboarding: { status: "completed", completedAt: nowMs - ONE_DAY_MS },
        updatedAt: nowMs,
      };
    }
    if (pathname === "/v1/ui-state") {
      return { version: 1, updatedAt: nowMs };
    }
    return { ok: true };
  }

  const server = http.createServer((req, res) => {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Pocket-Client",
      "Cache-Control": "no-store",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const payload = routeRest(req, bodyText);
      res.writeHead(200, { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
    });
  });

  server.on("upgrade", (req, socket, head) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash("sha1").update(String(key) + WS_MAGIC_GUID).digest("base64");
    const protoHeader = req.headers["sec-websocket-protocol"];
    const selectedProto = typeof protoHeader === "string"
      ? protoHeader.split(",").map((s) => s.trim()).find(Boolean)
      : "";
    const responseLines = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
    ];
    if (selectedProto) responseLines.push(`Sec-WebSocket-Protocol: ${selectedProto}`);
    responseLines.push("", "");
    socket.write(responseLines.join("\r\n"));
    sockets.add(socket);

    const reqPath = (req.url || "").split("?")[0];
    if (reqPath.endsWith("/v1/ws")) {
      sendWsJson(socket, {
        type: "welcome",
        version: 1,
        serverVersion: "0.3.46-beta.34",
        tutorialStatus: 2,
        lifecycle: { onboarding: { status: "completed", completedAt: nowMs - ONE_DAY_MS } },
        device: devices[2],
        seq: 1,
      });
      sendWsJson(socket, {
        type: "snapshot",
        seq: 2,
        devices,
        agents,
      });
    }

    let rxBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    const processChunk = () => {
      rxBuf = consumeWsBuffer(rxBuf, (opcode, payload) => {
        if (opcode === WS_OPCODE_CLOSE) {
          if (!socket.destroyed) {
            socket.write(encodeWsFrame(WS_FIN_CLOSE_OPCODE, Buffer.alloc(0)));
            socket.end();
          }
          return;
        }
        if (opcode === WS_OPCODE_PING) {
          if (!socket.destroyed) socket.write(encodeWsFrame(WS_FIN_PONG_OPCODE, payload));
          return;
        }
        if (opcode !== WS_OPCODE_TEXT) return;
        let msg;
        try {
          msg = JSON.parse(payload.toString("utf8"));
        } catch {
          return;
        }
        if (msg.type === "ping") {
          sendWsJson(socket, { type: "pong", t: msg.t ?? Date.now() });
        } else if (msg.type === "rpc") {
          const result = handleRpc(msg.to, msg.method, msg.params || {});
          sendWsJson(socket, { type: "rpc_result", id: msg.id, result });
        } else if (msg.type === "stream_subscribe") {
          sendWsJson(socket, { type: "stream_open", id: msg.id, result: {} });
        }
      });
    };
    if (rxBuf.length > 0) processChunk();
    socket.on("data", (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      processChunk();
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    url,
    port: addr.port,
    close: async () => {
      for (const s of sockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
