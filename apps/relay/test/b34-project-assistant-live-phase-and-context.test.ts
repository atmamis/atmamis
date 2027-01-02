import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  ASSISTANT_FIVE_LAYER_LIMITS,
  BOT_DIRECT_ROOM_PATH,
  BOT_ROOMS_API_PREFIX,
  PROJECT_BOT_DEFAULT_COLORS,
  isBotRoomLiveActivity,
  type AcpPromptStreamEvent,
  type AssistantSubagentJob,
  type BotRoomMessagePage,
  type CollabBotSettings,
  type Device,
  type ProjectBotRecord,
  type RpcParams,
  type RpcResult,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { formatAcpRoundPrompt } from "../src/assistant/acpRoundPrompt.ts";
import {
  mapAcpBusyToRoomActivity,
  mapAcpToolStepToRoomActivity,
} from "../src/assistant/collabBotModelResolver.ts";
import { bindDirectContext, subagentMessages } from "../src/assistant/roomContext.ts";
import { MAX_SUBAGENT_TASK_CHARS } from "../src/assistant/subagentEngine.ts";

const UNPAIRED_SURROGATE_RE = /[\uD800-\uDFFF]/u;

function makeHostDevice(): Device {
  return {
    id: "host-" + randomUUID().slice(0, 8),
    kind: "host",
    name: "Studio Host",
    online: true,
    createdAt: 1,
    lastSeenAt: 1,
  };
}

function makeBotRecord(overrides?: Partial<ProjectBotRecord>): ProjectBotRecord {
  return {
    projectId: "vod-pm",
    name: "VOD 产品经理",
    color: PROJECT_BOT_DEFAULT_COLORS[0],
    repoPath: "/workspace/vod",
    soulSummary: "",
    memorySummary: "",
    secretGrants: [],
    advisorEnabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeJob(task: string): AssistantSubagentJob {
  return {
    kind: "bot_peer",
    jobId: "job-" + randomUUID().slice(0, 8),
    title: "VOD 产品经理",
    task,
    status: "running",
    phase: "running",
    timeoutMs: ASSISTANT_FIVE_LAYER_LIMITS.defaultSubagentTimeoutMs,
    createdAt: 1,
  };
}

async function setupAcpRelayFixture(t: TestContext) {
  const hostDevice = makeHostDevice();
  const capturedPrompts: RpcParams<"acp.prompt">[] = [];
  let promptHandler: (
    params: RpcParams<"acp.prompt">,
    emit: (ev: AcpPromptStreamEvent) => void,
  ) => Promise<RpcResult<"acp.prompt">> = async () => ({
    ok: true,
    text: "默认回复",
    usedHarness: "pi",
    usedModel: "google-ai-ultra/gemini-helium",
  });

  const relay = new Relay({
    dbPath: ":memory:",
    adminToken: randomUUID(),
    releasePollIntervalMs: 0,
    autoSyncUiBundles: false,
    pluginModelSyncIntervalMs: 0,
    log: () => {},
  });
  t.after(() => relay.close());
  const url = "http://localhost:" + (await relay.listen(0, "localhost"));
  const viewer = relay.store.createDevice({ name: "Owner", kind: "viewer" });
  const app = relay.assistant;
  app.useModels({
    name: "小羊",
    voice: false,
    executionMode: "acp",
    autoFailover: false,
    acp: {
      deviceId: hostDevice.id,
      harness: "pi",
      model: "google-ai-ultra/gemini-helium",
      effort: "xhigh",
      fallbackToModel: false,
    },
  });
  const host = (app as unknown as { host: Record<string, unknown> }).host;
  Object.assign(host, {
    devices: () => [hostDevice],
    call: async (_id: string, method: string, params: RpcParams<"acp.prompt">) => {
      assert.equal(method, "acp.prompt");
      capturedPrompts.push(params);
      const emit = (ev: AcpPromptStreamEvent) => {
        if (params.streamId) app.handleAcpStream(hostDevice.id, params.streamId, ev);
      };
      return promptHandler(params, emit);
    },
  });

  async function api<T>(path: string, method = "GET", body?: unknown, expected = 200): Promise<T> {
    const res = await fetch(url + path, {
      method,
      headers: { authorization: "Bearer " + viewer.token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json()) as T;
    assert.equal(res.status, expected, `${method} ${path} -> ${res.status}: ${JSON.stringify(data)}`);
    return data;
  }

  return {
    relay,
    hostDevice,
    app,
    runtime: app.projectBots,
    c: app.projectBots.collaboration,
    capturedPrompts,
    setPromptHandler: (fn: typeof promptHandler) => {
      promptHandler = fn;
    },
    api,
    idle: () => app.projectBots.collaboration.bridge.engine.waitForIdle(),
  };
}

test("activity mappers strictly project internal tool/busy signals onto the closed allow-list with zero leakage", () => {
  assert.equal(mapAcpToolStepToRoomActivity({ kind: "read", status: "running" }), "正在读取文件");
  assert.equal(mapAcpToolStepToRoomActivity({ kind: "search", status: "running" }), "正在检索信息");
  assert.equal(mapAcpToolStepToRoomActivity({ kind: "browser", status: "running" }), "正在查阅资料");
  assert.equal(mapAcpToolStepToRoomActivity({ kind: "think", status: "running" }), "正在整理思路");
  assert.equal(mapAcpToolStepToRoomActivity({ kind: "command", status: "running" }), "正在执行操作");
  assert.equal(mapAcpToolStepToRoomActivity({ kind: "read", status: "done" }), "正在整理结果");

  assert.equal(mapAcpBusyToRoomActivity("正在切换备用模型…"), "正在切换备用引擎");
  assert.equal(mapAcpBusyToRoomActivity("本地智能体首次未返回内容，正在重试…"), "正在重试生成");
  assert.equal(mapAcpBusyToRoomActivity("正在汇总结果…"), "正在整理结果");
  // Initial generic thinking busy label is intentionally ignored so revision 1 stays clean.
  assert.equal(mapAcpBusyToRoomActivity("正在思考…"), undefined);
  // Unknown / private strings never pass through.
  assert.equal(mapAcpBusyToRoomActivity("secret-internal-trace:/workspace/.env"), undefined);
});

test("follow_main ACP turn transitions live public activities without leaking raw reasoning or tool args", async (t) => {
  const f = await setupAcpRelayFixture(t);
  const bot = f.runtime.createBot({ projectId: "vod-pm", name: "VOD 产品经理", repoPath: "/workspace/vod" });
  const room = f.c.openDirectRoom(bot.projectId);
  const msgPath = `${BOT_ROOMS_API_PREFIX}/${room.roomId}/messages`;

  const secretCot = "PRIVATE_COT_TOKEN_" + randomUUID();
  const secretPath = "/workspace/private/secret-credentials-" + randomUUID() + ".env";

  let releasePrompt!: () => void;
  let emitStream!: (ev: AcpPromptStreamEvent) => void;
  let promptStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    promptStarted = resolve;
  });

  f.setPromptHandler(async (params, emit) => {
    emitStream = emit;
    promptStarted();
    await new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    return {
      ok: true,
      text: "最终公开方案：已完成整理。",
      usedHarness: params.harness,
      usedModel: params.model,
    };
  });

  const posted = await f.api<{ message: { runId: string } }>(msgPath, "POST", { text: "梳理上线排期", requestId: randomUUID() }, 201);
  await startedPromise;

  // 1. Initial live reply starts on clean "thinking" without stale activity.
  const initial = await f.api<BotRoomMessagePage>(msgPath);
  assert.equal(initial.liveReplies?.length, 1);
  assert.equal(initial.liveReplies![0]!.phase, "thinking");
  assert.equal(initial.liveReplies![0]!.activity, undefined);
  const revInitial = initial.liveReplies![0]!.revision;

  // 2. Streaming reasoning chunks transition once to "正在深度思考" and never leak CoT text.
  emitStream({ kind: "reasoning", delta: secretCot });
  emitStream({ kind: "reasoning", delta: secretCot + "-chunk2" });
  const thinkingPage = await f.api<BotRoomMessagePage>(msgPath);
  assert.equal(thinkingPage.liveReplies?.length, 1);
  assert.equal(thinkingPage.liveReplies![0]!.phase, "thinking");
  assert.equal(thinkingPage.liveReplies![0]!.activity, "正在深度思考");
  assert.equal(isBotRoomLiveActivity(thinkingPage.liveReplies![0]!.activity), true);
  const revReasoning = thinkingPage.liveReplies![0]!.revision;
  assert.equal(revReasoning, revInitial + 1, "repeated reasoning deltas must coalesce to one revision bump");
  assert.ok(!JSON.stringify(thinkingPage).includes(secretCot), "raw reasoning must never appear in liveReplies");

  // 3. Tool running -> done transitions onto sanitized allow-list labels without leaking file paths.
  emitStream({
    kind: "tool",
    toolCallId: "tc-1",
    toolName: "grep",
    toolKind: "search",
    title: `grep ${secretPath}`,
    detail: secretPath,
    status: "running",
  });
  const toolRunningPage = await f.api<BotRoomMessagePage>(msgPath);
  assert.equal(toolRunningPage.liveReplies![0]!.phase, "thinking");
  assert.equal(toolRunningPage.liveReplies![0]!.activity, "正在检索信息");
  assert.ok(toolRunningPage.liveReplies![0]!.revision > revReasoning);
  assert.ok(!JSON.stringify(toolRunningPage).includes(secretPath), "tool arguments/paths must never leak");

  emitStream({ kind: "tool", toolCallId: "tc-1", status: "completed" });
  const toolDonePage = await f.api<BotRoomMessagePage>(msgPath);
  assert.equal(toolDonePage.liveReplies![0]!.phase, "thinking");
  assert.equal(toolDonePage.liveReplies![0]!.activity, "正在整理结果");

  // 4. First visible text delta transitions cleanly to "responding" with preview text and no activity clutter.
  emitStream({ kind: "delta", delta: "最终公开方案：" });
  const respondingPage = await f.api<BotRoomMessagePage>(msgPath);
  assert.equal(respondingPage.liveReplies![0]!.phase, "responding");
  assert.equal(respondingPage.liveReplies![0]!.text, "最终公开方案：");
  assert.equal(respondingPage.liveReplies![0]!.activity, undefined);

  // 5. Commit final answer and verify liveReplies clears and read_project_progress was NOT falsely recorded.
  releasePrompt();
  await f.idle();
  const finalPage = await f.api<BotRoomMessagePage>(msgPath);
  assert.deepEqual(finalPage.liveReplies, []);
  const botMsg = finalPage.messages.find((m) => m.role === "bot" && m.runId === posted.message.runId);
  assert.equal(botMsg?.text, "最终公开方案：已完成整理。");
  assert.equal(botMsg?.step, undefined, "generic ACP tools must never forge a verified read_project_progress badge");
  assert.ok(!JSON.stringify(finalPage).includes(secretCot));
  assert.ok(!JSON.stringify(finalPage).includes(secretPath));
});

test("pinned ACP and cloud reasoning models emit sanitized live activity without leaking raw reasoning", async (t) => {
  const f = await setupAcpRelayFixture(t);
  const bot = f.runtime.createBot({ projectId: "pinned-pm", name: "专机顾问", repoPath: "/workspace/pinned" });
  const room = f.c.openDirectRoom(bot.projectId);
  const profilePath = `${BOT_DIRECT_ROOM_PATH}/${bot.projectId}/profile`;
  const msgPath = `${BOT_ROOMS_API_PREFIX}/${room.roomId}/messages`;

  // Configure pinned ACP mode.
  const current = await f.api<CollabBotSettings>(profilePath);
  await f.api(profilePath, "PATCH", {
    revision: current.profile.revision,
    executionMode: "acp",
    acpDeviceId: f.hostDevice.id,
    acpHarness: "pi",
    acpModel: "google-ai-ultra/gemini-helium",
  });

  let releasePinned!: () => void;
  let emitPinned!: (ev: AcpPromptStreamEvent) => void;
  let pinnedStarted!: () => void;
  const pinnedStartedPromise = new Promise<void>((r) => {
    pinnedStarted = r;
  });
  const pinnedSecret = "PINNED_PRIVATE_REASONING_" + randomUUID();
  f.setPromptHandler(async (params, emit) => {
    emitPinned = emit;
    pinnedStarted();
    await new Promise<void>((r) => {
      releasePinned = r;
    });
    return { ok: true, text: "专机已答复", usedHarness: params.harness, usedModel: params.model };
  });

  await f.api(msgPath, "POST", { text: "专机分析", requestId: randomUUID() }, 201);
  await pinnedStartedPromise;
  emitPinned({ kind: "reasoning", delta: pinnedSecret });
  const pinnedPage = await f.api<BotRoomMessagePage>(msgPath);
  assert.equal(pinnedPage.liveReplies?.[0]?.activity, "正在深度思考");
  assert.ok(!JSON.stringify(pinnedPage).includes(pinnedSecret));
  releasePinned();
  await f.idle();

  // Switch the same assistant to an independent cloud reasoning model and verify sanitized activity too.
  let releaseCloud!: () => void;
  let cloudReasoningSent!: () => void;
  const cloudReasoningPromise = new Promise<void>((r) => {
    cloudReasoningSent = r;
  });
  const cloudSecret = "CLOUD_PRIVATE_COT_" + randomUUID();
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ model: "reasoner-v1", choices: [{ index: 0, delta: { reasoning_content: cloudSecret } }] })}\n\n`);
    cloudReasoningSent();
    new Promise<void>((r) => {
      releaseCloud = r;
    }).then(() => {
      res.write(`data: ${JSON.stringify({ model: "reasoner-v1", choices: [{ index: 0, delta: { content: "云端已答复" }, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  upstream.listen(0, "localhost");
  await once(upstream, "listening");
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const addr = upstream.address();
  assert.ok(addr && typeof addr === "object");

  f.relay.config.apply({
    rev: f.relay.config.rev(),
    providers: [{ id: "reason-cloud", protocol: "openai", auth: "none", baseUrl: `http://localhost:${addr.port}/v1` }],
  }, "viewer");
  const afterPinned = await f.api<CollabBotSettings>(profilePath);
  await f.api(profilePath, "PATCH", {
    revision: afterPinned.profile.revision,
    executionMode: "cloud",
    providerId: "reason-cloud",
    model: "reasoner-v1",
  });

  await f.api(msgPath, "POST", { text: "云端深度推理", requestId: randomUUID() }, 201);
  await cloudReasoningPromise;
  const maxSettleTicks = 64;
  for (let i = 0; i < maxSettleTicks; i += 1) {
    const check = await f.api<BotRoomMessagePage>(msgPath);
    if (check.liveReplies?.[0]?.activity === "正在深度思考") break;
    await setImmediate();
  }
  const cloudPage = await f.api<BotRoomMessagePage>(msgPath);
  assert.equal(cloudPage.liveReplies?.[0]?.activity, "正在深度思考");
  assert.ok(!JSON.stringify(cloudPage).includes(cloudSecret));
  releaseCloud();
  await f.idle();
});

test("follow-up turn preserves a full 5,709-char prior reply intact through roomContext and ACP formatAcpRoundPrompt", async (t) => {
  const f = await setupAcpRelayFixture(t);
  const bot = f.runtime.createBot({ projectId: "vod-pm", name: "VOD 产品经理", repoPath: "/workspace/vod" });
  const room = f.c.openDirectRoom(bot.projectId);
  const msgPath = `${BOT_ROOMS_API_PREFIX}/${room.roomId}/messages`;

  const tailProposal = "PROPOSAL_TAIL_MARKER_CONFIRM_NEXT_STEP：回复「可以的」后我将输出完整 PRD 与排期表。";
  const bodySeed = "VOD 核心架构与播控链路评审要点，覆盖首帧延迟、码率自适应与容灾回源策略。";
  const longReplyPrefix = "一、整体诊断与拆解\n";
  const padNeeded = 5_709 - longReplyPrefix.length - tailProposal.length;
  const longReply = longReplyPrefix + bodySeed.repeat(Math.ceil(padNeeded / bodySeed.length)).slice(0, padNeeded) + tailProposal;
  assert.equal(longReply.length, 5_709);

  let turn = 0;
  f.setPromptHandler(async (params) => {
    turn += 1;
    if (turn === 1) {
      return { ok: true, text: longReply, usedHarness: params.harness, usedModel: params.model };
    }
    return { ok: true, text: "收到确认，马上按结尾方案展开。", usedHarness: params.harness, usedModel: params.model };
  });

  await f.api(msgPath, "POST", { text: "帮我拆解一下 VOD 项目的核心改造方案", requestId: randomUUID() }, 201);
  await f.idle();

  await f.api(msgPath, "POST", { text: "可以的", requestId: randomUUID() }, 201);
  await f.idle();

  assert.equal(f.capturedPrompts.length, 2);
  const followUpPrompt = f.capturedPrompts[1]!.prompt;
  assert.ok(followUpPrompt.includes(longReplyPrefix), "follow-up ACP prompt must keep the opening of the 5,709-char reply");
  assert.ok(followUpPrompt.includes(tailProposal), "follow-up ACP prompt must keep the concluding proposal (not chop at 1,200 chars)");
  assert.ok(followUpPrompt.includes(longReply), "entire 5,709-char prior reply must arrive intact without mid-message clipping");
});

test("roomContext enforces whole-pair budget while formatAcpRoundPrompt keeps >8k immediate prior head+tail with valid UTF-16", () => {
  // 1. roomContext: a 5,709-char reply plus user question fits wholly within MAX_SUBAGENT_TASK_CHARS,
  // while an oversized pair exceeding MAX_SUBAGENT_TASK_CHARS is never split in half.
  const bot = makeBotRecord();
  const fitsQuestion = "请输出 VOD 核心改造方案";
  const fitsAnswerTail = "_TAIL_PROPOSAL_OK";
  const fitsAnswer = "方案正文".repeat(1_400) + fitsAnswerTail; // 5,617 chars
  const fitJob = makeJob("可以的");
  bindDirectContext(fitJob, bot, "可以的", [{ question: fitsQuestion, answer: fitsAnswer }]);
  const fitMsgs = subagentMessages(fitJob);
  assert.equal(fitMsgs.length, 3);
  assert.equal(fitMsgs[1]!.content, fitsAnswer);

  const oversizedJob = makeJob("下一轮");
  bindDirectContext(oversizedJob, bot, "下一轮", [
    { question: "问".repeat(MAX_SUBAGENT_TASK_CHARS), answer: "答".repeat(MAX_SUBAGENT_TASK_CHARS) },
  ]);
  assert.equal(subagentMessages(oversizedJob).length, 1, "whole-pair invariant never feeds half a pair");

  // 2. formatAcpRoundPrompt: older messages stay compact (<=1,200 chars), while an ultra-long (>8k)
  // immediately preceding reply retains both head and tail with zero unpaired UTF-16 surrogates.
  const olderLong = "OLDER_START_" + "旧".repeat(2_000) + "_OLDER_END";
  const latestUltraHead = "ULTRA_HEAD_";
  const latestUltraTail = "_ULTRA_PROPOSAL_TAIL";
  const latestUltra = latestUltraHead + "𠮷丙".repeat(4_000) + latestUltraTail; // ~12,031 chars
  const prompt = formatAcpRoundPrompt(
    [
      { role: "user", content: olderLong },
      { role: "assistant", content: latestUltra },
      { role: "user", content: "可以的" },
    ],
    0,
    "auto",
    { statefulSession: false, forceNewSession: true },
  );
  assert.ok(!prompt.includes("_OLDER_END"), "older turns before the immediate prior reply remain compactly clipped");
  assert.ok(prompt.includes(latestUltraHead), "ultra-long immediate prior reply keeps opening context");
  assert.ok(prompt.includes(latestUltraTail), "ultra-long immediate prior reply keeps concluding proposal");
  assert.equal(UNPAIRED_SURROGATE_RE.test(prompt), false, "UTF-16 surrogate pairs must remain intact");
});
