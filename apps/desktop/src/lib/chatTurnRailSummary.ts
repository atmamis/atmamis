import { peerLabel, resolvePeerAgent, type Agent, type TurnDiffSummary } from "@herdr-pocket/protocol";
import type { ChatRow } from "./chatFold";
import { peerPane } from "./peerPane";
import type { SplitNode } from "./workspaceModel";

export type TurnRailAgentsInput = Record<string, Agent[]> | readonly Agent[];

export interface ExtractChatTurnRailOptions {
  /** Optional live agents map (`liveStore.agents`) or flat list used to resolve friendly HRP names. */
  agents?: TurnRailAgentsInput;
  /** Current agent key (`agent.key`) used as origin for peer resolution and split-pane direction hints. */
  origin?: string;
  /** Active split tree root (omit when zoomed or unsplit) to annotate relative pane direction. */
  splitRoot?: SplitNode;
  /** Optional precomputed turn diff map (`row.id -> TurnDiffSummary`). */
  diffMap?: ReadonlyMap<string, TurnDiffSummary>;
}

export interface TurnRailItem {
  id: string;
  kind: "user" | "peer";
  /** 1-based ordinal within its own kind (human turns 1..userTotal; HRP collab items 1..peerTotal). */
  index: number;
  /** Explicit alias of `index` for independent human-turn / collab-item numbering. */
  turnNumber: number;
  /** Total items of the same kind (`userTotal` for human turns, `peerTotal` for HRP collab items). */
  totalInKind: number;
  /** Top-right counter text in the hover preview (e.g. `2/2 轮` or `协作 3/11`). */
  counterText: string;
  /** True when this peer row is an automatic `peer_reply` receipt rather than an initial dispatch. */
  isPeerReply?: boolean;
  /** Optional unix timestamp (ms) of the turn message. */
  ts?: number;
  /** Formatted local `HH:MM` clock string (empty when timestamp unavailable). */
  timeLabel: string;
  /** Count of attached or referenced local media/files on this turn. */
  attachmentCount: number;
  /** Count of tool invocations inside this turn's assistant response. */
  toolCount: number;
  label: string;
  preview: string;
  responsePreview: string;
  /** Zero-RPC per-turn code diff summary when this turn modified workspace files. */
  diffSummary?: TurnDiffSummary;
}

/** Character cap for the 2-line prompt heading inside the hover tooltip & directory list. */
export const MAX_PROMPT_PREVIEW_CHARS = 96;
/** Character cap for the 3-line response excerpt inside the hover tooltip. */
export const MAX_RESPONSE_PREVIEW_CHARS = 180;
/** Target top padding (px) inside the chat scroll container when jumping to a turn. */
export const JUMP_TOP_INSET_PX = 16;
/** Minimum in-window cubic ease-out jump duration (ms). */
const SMOOTH_JUMP_MIN_MS = 180;
/** Maximum in-window cubic ease-out jump duration (ms). */
const SMOOTH_JUMP_MAX_MS = 320;
/** Duration (ms) for the gentle non-layout target row highlight after a rail jump. */
const JUMP_HIGHLIGHT_MS = 950;
/** Pixel distance threshold below which an in-window jump snaps directly without animation. */
const SMOOTH_JUMP_SNAP_THRESHOLD_PX = 2;

const ACTION_REQUIRED_PREFIX_RE = /^\s*action\s+required\s*[|｜:：]\s*/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|heic|heif|bmp|svg|avif|tiff?)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|mov|webm|mkv|m4v|avi|flv|wmv|3gp)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|ogg|flac|aac|opus)$/i;
const FILE_EXT_RE = /\.[a-z0-9]{1,8}$/i;

/**
 * Matches local filesystem absolute paths (`file://`, POSIX `/Users/...`, `/home/...`, `/tmp/...`,
 * `/var/...`, `/private/...`, `/Volumes/...`, `/opt/...`, `/etc/...`, `/mnt/...`, `/srv/...`,
 * `/workspace/...`, or Windows `C:\...`) while avoiding HTTP(S) URLs and short ratios like `1/2`.
 */
const LOCAL_PATH_RE =
  /(?:(?<=^|[\s([{"'：:])@)?(?:file:\/\/\/[^\s"'<>|]+|(?<![A-Za-z0-9_.:/-])\/(?:Users|home|tmp|var|private|Volumes|opt|etc|mnt|srv|workspace|root|Applications|Library)(?:\/[^\s"'<>|]+(?:[ \t]+[A-Za-z0-9._-]+(?=\/))?)+(?:[ \t]+[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif|heic|heif|bmp|svg|mp4|mov|webm|mp3|wav|m4a|pdf|txt|md|json|log|zip))?|(?<![A-Za-z0-9_.:\\/])[A-Za-z]:\\(?:[^\s"'<>|\\]+(?:[ \t]+[A-Za-z0-9._-]+(?=\\))?\\)+[^\s"'<>|\\]+(?:[ \t]+[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif|heic|heif|bmp|svg|mp4|mov|webm|mp3|wav|m4a|pdf|txt|md|json|log|zip))?)/g;

function extractPathBasename(rawPath: string): string {
  const cleaned = rawPath.replace(/^file:\/\//i, "").replace(/[),.;:!?\]}]+$/, "");
  const parts = cleaned.split(/[\\/]+/).filter(Boolean);
  const last = parts.at(-1) ?? "";
  try {
    return decodeURIComponent(last) || last;
  } catch {
    return last;
  }
}

function formatSanitizedPathTag(rawPath: string): { tag: string; isMedia: boolean } {
  const base = extractPathBasename(rawPath);
  if (!base) return { tag: "[附件]", isMedia: false };
  const clipped = base.length > 36 ? `${base.slice(0, 33)}…` : base;
  if (IMAGE_EXT_RE.test(base)) return { tag: `[图片: ${clipped}]`, isMedia: true };
  if (VIDEO_EXT_RE.test(base)) return { tag: `[视频: ${clipped}]`, isMedia: true };
  if (AUDIO_EXT_RE.test(base)) return { tag: `[音频: ${clipped}]`, isMedia: true };
  if (FILE_EXT_RE.test(base)) return { tag: `[文件: ${clipped}]`, isMedia: false };
  return { tag: `[路径: ${clipped}]`, isMedia: false };
}

/**
 * Replaces raw local filesystem paths (e.g. `/Users/.../image-17.png`, `C:\Users\...\shot.png`)
 * with concise semantic tags and prioritizes the user's real question text ahead of trailing
 * attachment tags so turn previews stay readable and never leak local user directories.
 */
export function sanitizeTurnPreviewText(
  raw: string,
  attachedCount = 0,
): { text: string; attachmentCount: number } {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const pathTags: string[] = [];
  const seenTags = new Set<string>();
  let pathMatches = 0;

  // Strip wrapper punctuation around standalone pasted paths (`@path`, `[path]`, `<path>`) while collecting tags.
  const withoutPaths = normalized.replace(LOCAL_PATH_RE, (match) => {
    pathMatches += 1;
    const { tag } = formatSanitizedPathTag(match);
    if (!seenTags.has(tag)) {
      seenTags.add(tag);
      pathTags.push(tag);
    }
    return " ";
  });

  const cleanProse = withoutPaths
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/(?:^|\n)\s*#{1,6}\s+/g, " ")
    .replace(/\[(?:图片|文件|附件)\s*#?\d*\]/g, (m) => {
      if (!seenTags.has(m)) {
        seenTags.add(m);
        pathTags.push(m);
      }
      return " ";
    })
    .replace(/[>*_`]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const totalAttachments = Math.max(attachedCount, pathMatches);
  if (cleanProse && pathTags.length > 0) {
    const suffix = pathTags.length <= 2 ? pathTags.join(" ") : `${pathTags[0]} 等 ${totalAttachments} 项`;
    return { text: `${cleanProse} ${suffix}`, attachmentCount: totalAttachments };
  }
  if (cleanProse) {
    const extra = attachedCount > 0 ? ` [${attachedCount} 附件]` : "";
    return { text: `${cleanProse}${extra}`, attachmentCount: totalAttachments };
  }
  if (pathTags.length > 0) {
    const summary = pathTags.length <= 2 ? pathTags.join(" ") : `${pathTags[0]} 等 ${totalAttachments} 项`;
    return { text: summary, attachmentCount: totalAttachments };
  }
  if (attachedCount > 0) {
    return { text: `[${attachedCount} 个附件]`, attachmentCount: attachedCount };
  }
  return { text: "", attachmentCount: 0 };
}

export function collapseTurnPreview(
  raw: string,
  maxChars: number,
  fallback: string,
  attachedCount = 0,
): { preview: string; attachmentCount: number } {
  const { text, attachmentCount } = sanitizeTurnPreviewText(raw, attachedCount);
  if (!text) return { preview: fallback, attachmentCount };
  const preview = text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
  return { preview, attachmentCount };
}

export function formatTurnClock(ts?: number): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function stripTransientActionPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(ACTION_REQUIRED_PREFIX_RE, "").trim();
  return stripped || trimmed;
}

function normalizeAgentsMap(agents: TurnRailAgentsInput | undefined): Record<string, Agent[]> | undefined {
  if (!agents) return undefined;
  if (!Array.isArray(agents)) return agents as Record<string, Agent[]>;
  const byHost: Record<string, Agent[]> = {};
  for (const agent of agents) {
    const host = agent.deviceId || agent.key.split("/")[0] || "local";
    const list = byHost[host];
    if (list) list.push(agent);
    else byHost[host] = [agent];
  }
  return byHost;
}

function isPeerReplyRow(row: Extract<ChatRow, { kind: "peer" }>): boolean {
  if (row.peer.isReply) return true;
  if (typeof row.peer.id === "string" && row.peer.id.startsWith("peer_reply:")) return true;
  const lastMsgId = row.messages.at(-1)?.id;
  if (typeof lastMsgId === "string" && lastMsgId.startsWith("peer_reply:")) return true;
  if (typeof row.peer.channelLabel === "string" && row.peer.channelLabel.includes("回复")) return true;
  return false;
}

function resolvePeerTurnDisplay(
  row: Extract<ChatRow, { kind: "peer" }>,
  agentsMap: Record<string, Agent[]> | undefined,
  origin: string | undefined,
  splitRoot: SplitNode | undefined,
): { label: string; isPeerReply: boolean } {
  const isPeerReply = isPeerReplyRow(row);
  const sender = row.peer.sender;
  const target = agentsMap && sender ? resolvePeerAgent(sender, agentsMap, origin) : undefined;
  let displayName: string;
  if (agentsMap && sender) {
    const localId = sender.agent.split(":").at(-1)?.trim();
    const rawAlias = row.peer.alias?.trim();
    // Wire envelopes stamp `peer.alias` with the raw localId (e.g. `t5rw`); drop that bare ID when a
    // live target exists so `peerLabel` resolves to `target.name` / `target.title` instead of raw IDs.
    const peerForLabel =
      target && rawAlias && (rawAlias === localId || rawAlias === target.localId || rawAlias === sender.agent)
        ? { ...row.peer, alias: undefined }
        : row.peer;
    displayName = stripTransientActionPrefix(peerLabel(peerForLabel, agentsMap, origin)) || "协作消息";
  } else {
    displayName = stripTransientActionPrefix(row.peer.alias?.trim() || "") || "协作消息";
  }
  const resolvedSenderKey = target?.key ?? sender?.agent;
  const pane = splitRoot && origin && resolvedSenderKey ? peerPane(splitRoot, origin, resolvedSenderKey) : undefined;
  const paneSuffix = pane ? `（${pane.side}）` : "";
  const prefix = isPeerReply ? "HRP 回复" : "协作";
  return {
    label: `${prefix} · ${displayName}${paneSuffix}`,
    isPeerReply,
  };
}

function summarizeTurnResponse(
  rows: readonly ChatRow[],
  startIdx: number,
  stopAtPeer: boolean,
): { responsePreview: string; toolCount: number } {
  const parts: string[] = [];
  let toolCount = 0;
  for (let i = startIdx; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind === "user") break;
    if (row.kind === "peer") {
      if (stopAtPeer) break;
      continue;
    }
    if (row.kind === "assistant" && row.text.trim()) {
      parts.push(row.text.trim());
    } else if (row.kind === "activity_group") {
      toolCount += row.tools.length;
    } else if (row.kind === "tool") {
      toolCount += 1;
    }
  }
  if (parts.length > 0) {
    return {
      responsePreview: collapseTurnPreview(parts.join(" "), MAX_RESPONSE_PREVIEW_CHARS, "").preview,
      toolCount,
    };
  }
  if (toolCount > 0) {
    return { responsePreview: `执行了 ${toolCount} 项工具步骤`, toolCount };
  }
  return { responsePreview: "", toolCount };
}

export function buildChatTurnRailItems(
  rows: readonly ChatRow[],
  opts?: ExtractChatTurnRailOptions,
): TurnRailItem[] {
  let userTotal = 0;
  let peerTotal = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const kind = rows[i]!.kind;
    if (kind === "user") userTotal += 1;
    else if (kind === "peer") peerTotal += 1;
  }
  const agentsMap = normalizeAgentsMap(opts?.agents);
  const diffMap = opts?.diffMap;
  const out: TurnRailItem[] = [];
  let userIdx = 0;
  let peerIdx = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind === "user") {
      userIdx += 1;
      const diffSummary = diffMap?.get(row.id);
      const { preview, attachmentCount } = collapseTurnPreview(
        row.text || "",
        MAX_PROMPT_PREVIEW_CHARS,
        "空消息",
        row.attachedCount ?? 0,
      );
      const { responsePreview, toolCount } = summarizeTurnResponse(rows, i + 1, false);
      out.push({
        id: row.id,
        kind: "user",
        index: userIdx,
        turnNumber: userIdx,
        totalInKind: userTotal,
        counterText: `${userIdx}/${userTotal} 轮`,
        ts: row.ts,
        timeLabel: formatTurnClock(row.ts),
        attachmentCount,
        toolCount,
        label: `第 ${userIdx} 轮`,
        preview,
        responsePreview,
        ...(diffSummary ? { diffSummary } : {}),
      });
    } else if (row.kind === "peer") {
      peerIdx += 1;
      const latest = row.messages.at(-1)?.text ?? "";
      const { label, isPeerReply } = resolvePeerTurnDisplay(row, agentsMap, opts?.origin, opts?.splitRoot);
      const diffSummary = diffMap?.get(row.id);
      const { preview, attachmentCount } = collapseTurnPreview(latest, MAX_PROMPT_PREVIEW_CHARS, "协作消息");
      const { responsePreview, toolCount } = summarizeTurnResponse(rows, i + 1, true);
      out.push({
        id: row.id,
        kind: "peer",
        index: peerIdx,
        turnNumber: peerIdx,
        totalInKind: peerTotal,
        counterText: `协作 ${peerIdx}/${peerTotal}`,
        isPeerReply,
        ts: row.ts,
        timeLabel: formatTurnClock(row.ts),
        attachmentCount,
        toolCount,
        label,
        preview,
        responsePreview,
        ...(diffSummary ? { diffSummary } : {}),
      });
    }
  }
  return out;
}

export interface SmoothTurnJumpOptions {
  scroller: HTMLElement;
  targetId: string;
  onRevealTurn?: (id: string) => void;
  onBeforeJump?: () => void;
  onJumpStart?: () => void;
  onJumpEnd?: () => void;
  onActiveChange?: (id: string) => void;
}

function pulseTurnHighlight(target: HTMLElement): () => void {
  target.classList.remove("is-turn-jump-highlight");
  target.classList.add("is-turn-jump-highlight");
  const timer = window.setTimeout(() => {
    target.classList.remove("is-turn-jump-highlight");
  }, JUMP_HIGHLIGHT_MS);
  return () => {
    window.clearTimeout(timer);
    target.classList.remove("is-turn-jump-highlight");
  };
}

function computeTargetScrollTop(scroller: HTMLElement, target: HTMLElement): number {
  const scrollerRect = scroller.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const rawTop = scroller.scrollTop + (targetRect.top - scrollerRect.top) - JUMP_TOP_INSET_PX;
  const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  return Math.max(0, Math.min(maxTop, Math.round(rawTop)));
}

/**
 * Single-step zero-flash turn jump controller:
 * - Cross-window jumps synchronously reveal the destination row and write `scroller.scrollTop` ONCE
 *   (zero intermediate blank frames, zero post-settle snap-back).
 * - In-window jumps run a single rAF cubic ease-out interpolation that cancels immediately on any
 *   user wheel/touch/pointer input without fighting the scroll container or triggering mid-flight
 *   window-shift `flushSync` interrupts.
 */
export function executeSmoothTurnJump(opts: SmoothTurnJumpOptions): () => void {
  const { scroller, targetId, onRevealTurn, onBeforeJump, onJumpStart, onJumpEnd, onActiveChange } = opts;
  const selector = `[data-turn-row-id="${CSS.escape(targetId)}"]`;
  const outside = !scroller.querySelector<HTMLElement>(selector);
  if (outside && !onRevealTurn) return () => {};

  onBeforeJump?.();
  onJumpStart?.();

  let ended = false;
  let rafId = 0;
  let finishTimer: number | null = null;
  let clearHighlight: (() => void) | null = null;

  const finish = () => {
    if (ended) return;
    ended = true;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (finishTimer !== null) {
      window.clearTimeout(finishTimer);
      finishTimer = null;
    }
    scroller.removeEventListener("wheel", finish);
    scroller.removeEventListener("pointerdown", finish);
    scroller.removeEventListener("touchstart", finish);
    onJumpEnd?.();
  };

  if (outside) {
    onRevealTurn?.(targetId);
    const target = scroller.querySelector<HTMLElement>(selector);
    if (!target) {
      finish();
      return () => {};
    }
    onActiveChange?.(targetId);
    scroller.scrollTop = computeTargetScrollTop(scroller, target);
    clearHighlight = pulseTurnHighlight(target);
    // Keep the jump latch active through the single browser paint echo frame, then release cleanly.
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        finish();
      });
    } else {
      finish();
    }
    return () => {
      clearHighlight?.();
      finish();
    };
  }

  const target = scroller.querySelector<HTMLElement>(selector);
  if (!target) {
    finish();
    return () => {};
  }
  onActiveChange?.(targetId);

  const startTop = scroller.scrollTop;
  const destTop = computeTargetScrollTop(scroller, target);
  const delta = destTop - startTop;
  const reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  if (reducedMotion || Math.abs(delta) <= SMOOTH_JUMP_SNAP_THRESHOLD_PX || typeof requestAnimationFrame !== "function") {
    scroller.scrollTop = destTop;
    clearHighlight = pulseTurnHighlight(target);
    finish();
    return () => {
      clearHighlight?.();
    };
  }

  scroller.addEventListener("wheel", finish, { passive: true, once: true });
  scroller.addEventListener("pointerdown", finish, { passive: true, once: true });
  scroller.addEventListener("touchstart", finish, { passive: true, once: true });

  const durationMs = Math.min(SMOOTH_JUMP_MAX_MS, Math.max(SMOOTH_JUMP_MIN_MS, 180 + Math.abs(delta) * 0.08));
  const startedAt = performance.now();

  const step = (now: number) => {
    if (ended) return;
    const t = Math.min(1, Math.max(0, (now - startedAt) / durationMs));
    const eased = 1 - (1 - t) ** 3;
    scroller.scrollTop = Math.round(startTop + delta * eased);
    if (t < 1) {
      rafId = requestAnimationFrame(step);
      return;
    }
    rafId = 0;
    const latestTarget = scroller.querySelector<HTMLElement>(selector);
    if (latestTarget) {
      scroller.scrollTop = computeTargetScrollTop(scroller, latestTarget);
      clearHighlight = pulseTurnHighlight(latestTarget);
    }
    // Release latch on next frame after final scrollTop write so async scroll echo stays gated.
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      finish();
    });
  };
  rafId = requestAnimationFrame(step);

  return () => {
    clearHighlight?.();
    finish();
  };
}
