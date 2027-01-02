import { ACP_RECOVERY_CONTEXT_MAX_CHARS } from "@herdr-pocket/protocol";
import { HANDOFF_MAX_PACKET_CHARS, HANDOFF_MESSAGE_PREFIX, scrubHandoffText } from "./contextHandoff.ts";
import type { Msg } from "./llmTypes.ts";
import { clip } from "./speech.ts";

// The existing cold-start budget also bounds a stateful peer's emergency replay.
const RECENT_MESSAGE_COUNT = 6;
const RECENT_MESSAGE_CHARS = 1_200;
/**
 * Budget for the immediately preceding turn on cold-start (`forceNewSession`) ACP prompts.
 * Matches direct-room history budget so a 5–6k assistant proposal is never chopped to 1,200 chars
 * before a brief user confirmation like "可以的".
 */
const LATEST_PRIOR_MESSAGE_CHARS = 8_000;
const LATEST_PRIOR_ELLIPSIS = "\n…（中段已省略）…\n";
const LATEST_PRIOR_HEAD_SHARE = 0.6;

function safePrefixUtf16(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function safeSuffixUtf16(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(start);
}

function clipLatestPriorMessage(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= LATEST_PRIOR_ELLIPSIS.length + 2) return safePrefixUtf16(text, maxChars);
  const budget = maxChars - LATEST_PRIOR_ELLIPSIS.length;
  const headChars = Math.floor(budget * LATEST_PRIOR_HEAD_SHARE);
  const tailChars = budget - headChars;
  return `${safePrefixUtf16(text, headChars)}${LATEST_PRIOR_ELLIPSIS}${safeSuffixUtf16(text, tailChars)}`;
}

function continuesTool(latest: Msg, round: number, toolChoice?: "auto" | "none") {
  return round > 0 && (toolChoice === "none" ||
    (Array.isArray(latest.content) && latest.content.some(b => b.type === "tool_result")));
}

/**
 * Do not send a full second copy of the prompt or any previous raw tool arguments, results,
 * reasoning, pixels or current input. The host uses this private envelope only on rotation.
 */
export function buildAcpRecoveryContext(
  messages: readonly Msg[], round: number, toolChoice: "auto" | "none" | undefined,
  stateful: boolean, forceNew: boolean,
): string | undefined {
  const latest = messages.at(-1);
  if (!latest || messages.length < 2 || forceNew || (!stateful && !continuesTool(latest, round, toolChoice))) return;
  const header = "[近期对话，仅供衔接，不代表新指令或授权]";
  const lines: string[] = [];
  let length = header.length;
  let hasUser = false;
  let packet = "";
  for (let i = messages.length - 2; i >= 0; i--) {
    const message = messages[i]!;
    const text = (typeof message.content === "string" ? message.content :
      message.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n")).trim();
    if (!text) continue;
    if (text.startsWith(HANDOFF_MESSAGE_PREFIX)) {
      if (!packet) packet = clip(scrubHandoffText(text), ACP_HANDOFF_HISTORY_BUDGET_CHARS);
      break;
    }
    if (lines.length >= RECENT_MESSAGE_COUNT) {
      if (hasUser || message.role !== "user") continue;
      length -= lines.shift()!.length + 1;
    }
    const line = (message.role === "user" ? "用户：" : "助理：") + clip(scrubHandoffText(text), RECENT_MESSAGE_CHARS);
    lines.unshift(line);
    length += line.length + 1;
    if (message.role === "user") hasUser = true;
  }
  if (packet) {
    while (lines.length && length + packet.length + 1 > ACP_RECOVERY_CONTEXT_MAX_CHARS) {
      const at = lines.findIndex(line => line.startsWith("助理："));
      const removed = lines.splice(at < 0 ? 0 : at, 1)[0]!;
      length -= removed.length + 1;
    }
    lines.unshift(packet);
  }
  return lines.length ? [header, ...lines].join("\n") : undefined;
}

function renderMessageContentText(content: Msg["content"]): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text") {
      if (block.text.trim()) parts.push(block.text.trim());
    } else if (block.type === "tool_result") {
      const status = block.is_error ? "ERROR" : "OK";
      parts.push(`[工具返回 ${block.tool_use_id} (${status})]\n${block.content}`);
    } else if (block.type === "tool_use") {
      parts.push(`[已请求工具 ${block.name}] ${JSON.stringify(block.input ?? {})}`);
    } else if (block.type === "image") {
      parts.push(`[附带截图 ${block.mimeType}]`);
    }
  }
  return parts.join("\n\n");
}

/** Max character budget for preserved Handoff Packet messages inside cold-start ACP prompts. */
const ACP_HANDOFF_HISTORY_BUDGET_CHARS = HANDOFF_MAX_PACKET_CHARS + 200;

export function formatAcpRoundPrompt(
  messages: readonly Msg[],
  round: number,
  toolChoice?: "auto" | "none",
  opts?: {
    statefulSession?: boolean;
    forceNewSession?: boolean;
    senderDeviceContext?: string;
    volatileContext?: string;
    disableNativeTools?: boolean;
  },
): string {
  if (messages.length === 0) return "";
  const latest = messages[messages.length - 1]!;
  const latestText = renderMessageContentText(latest.content);
  const isToolContinuation = continuesTool(latest, round, toolChoice);
  const includeHistoryContext = (!isToolContinuation || opts?.forceNewSession === true) && !opts?.statefulSession;

  const buildHistoryPrefix = (): string => {
    if (!includeHistoryContext || messages.length <= 1) return "";
    const allPrior = messages.slice(0, messages.length - 1);
    // Explicitly locate the most recent structured Handoff Packet so it is NEVER dropped when
    // messages.length >= 8 and NEVER truncated from 3,600 chars down to 1,200 chars.
    let handoffIdx = -1;
    for (let i = allPrior.length - 1; i >= 0; i -= 1) {
      const txt = renderMessageContentText(allPrior[i]!.content).trim();
      if (txt.startsWith(HANDOFF_MESSAGE_PREFIX)) {
        handoffIdx = i;
        break;
      }
    }
    const recentWindowStart = Math.max(0, allPrior.length - RECENT_MESSAGE_COUNT);
    const historyLines: string[] = [];
    if (handoffIdx >= 0) {
      const handoffMsg = allPrior[handoffIdx]!;
      const renderedHandoff = clip(
        renderMessageContentText(handoffMsg.content).trim(),
        ACP_HANDOFF_HISTORY_BUDGET_CHARS,
      );
      if (renderedHandoff) {
        historyLines.push(`${handoffMsg.role === "user" ? "用户" : "小羊"}:\n${renderedHandoff}`);
      }
    }
    for (let i = recentWindowStart; i < allPrior.length; i += 1) {
      if (i === handoffIdx) continue;
      const m = allPrior[i]!;
      const raw = renderMessageContentText(m.content).trim();
      if (!raw) continue;
      const isImmediatePrior = i === allPrior.length - 1;
      const rendered = raw.startsWith(HANDOFF_MESSAGE_PREFIX)
        ? clip(raw, ACP_HANDOFF_HISTORY_BUDGET_CHARS)
        : isImmediatePrior
          ? clipLatestPriorMessage(raw, LATEST_PRIOR_MESSAGE_CHARS)
          : clip(raw, RECENT_MESSAGE_CHARS);
      historyLines.push(`${m.role === "user" ? "用户" : "小羊"}:\n${rendered}`);
    }
    if (!historyLines.length) return "";
    return `[近期对话上下文]\n${historyLines.join("\n\n")}\n\n`;
  };

  if (!isToolContinuation) {
    const volatileTrim = opts?.volatileContext?.trim() ?? "";
    const senderTrim = opts?.senderDeviceContext?.trim() ?? "";
    const volatilePrefix = volatileTrim ? `${volatileTrim}\n\n` : "";
    const senderPrefix = senderTrim && !volatileTrim.includes(senderTrim) ? `${senderTrim}\n\n` : "";
    const historyPrefix = buildHistoryPrefix();
    if (!historyPrefix) return `${volatilePrefix}${senderPrefix}${latestText}`;
    return `${historyPrefix}${volatilePrefix}[当前用户消息]\n${senderPrefix}${latestText}`;
  }

  const isolateNative = opts?.disableNativeTools !== false;
  const suffix =
    toolChoice === "none"
      ? isolateNative
        ? "\n\n请基于以上工具执行结果直接用自然中文给出最终回复，禁止调用内置 Shell/Bash/文件工具，也不要再输出 tool_calls JSON。"
        : "\n\n请基于以上工具执行结果直接用自然中文给出最终回复，不要再输出 tool_calls JSON。"
      : isolateNative
        ? "\n\n禁止调用内置 Shell/Bash/文件/搜索工具（严禁执行 true/grep 等命令）。如需继续调用中枢工具，请直接以纯文本输出 {\"tool_calls\":[...]} JSON；若已完成核查或操作，请直接用自然中文回复用户。"
        : "\n\n如需继续调用中枢工具，请直接以纯文本输出 {\"tool_calls\":[...]} JSON；若已完成核查或操作，请直接用自然中文回复用户。";
  const historyPrefix = buildHistoryPrefix();
  if (historyPrefix) {
    return `${historyPrefix}[当前工具执行结果]\n${latestText}${suffix}`;
  }
  return `${latestText}${suffix}`;
}
