import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { List, Paperclip, RefreshCw, X } from "lucide-react";
import { TURN_DIFF_MINUS_SIGN } from "@herdr-pocket/protocol";
import { activeTurnAt, MIN_TURNS_FOR_RAIL, tickRange } from "../lib/chatTurnGeometry";
import type { ChatRow } from "../lib/chatFold";
import type { SplitNode } from "../shell/splitTree";
import {
  buildChatTurnRailItems,
  executeSmoothTurnJump,
  type ExtractChatTurnRailOptions,
  type TurnRailAgentsInput,
  type TurnRailItem,
} from "../lib/chatTurnRailSummary";
import { computeDesktopTurnDiffMap, TurnDiffBadge, TurnDiffDrawer } from "./TurnDiffBadgeDrawer";

export type { ExtractChatTurnRailOptions, TurnRailAgentsInput, TurnRailItem };

/** Vertical offset from scroller top used to decide which turn is currently active. */
const VIEWPORT_ANCHOR_OFFSET_PX = 88;
/** Minimum clearance from the top/bottom edges of the rail band when clamping the tooltip. */
const PREVIEW_EDGE_PAD_PX = 36;
/** Threshold (px) below which scroll overflow edges are considered flush. */
const SCROLL_EDGE_EPSILON_PX = 2;

export function extractChatTurnRailItems(
  rows: readonly ChatRow[],
  opts?: ExtractChatTurnRailOptions,
): TurnRailItem[] {
  const diffMap = computeDesktopTurnDiffMap(rows);
  return buildChatTurnRailItems(rows, { ...opts, diffMap });
}

export interface ChatTurnRailProps {
  rows: readonly ChatRow[];
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Nearest turn in the omitted prefix and synchronous reveal for a ruler jump. */
  preceding?: string | null;
  onRevealTurn?: (id: string) => void;
  /** Called immediately before jumping so auto-stick-to-bottom releases cleanly. */
  onBeforeJump?: () => void;
  /** Called before a rail jump starts so parent scroll anchors/shift pause during the smooth transition. */
  onJumpStart?: () => void;
  /** Called when a rail jump settles or is interrupted by user scroll input. */
  onJumpEnd?: () => void;
  /** True when earlier turns exist on the host beyond the currently loaded tail events. */
  hasOlderHistory?: boolean;
  /** True while earlier turns are actively being fetched. */
  loadingOlderHistory?: boolean;
  /** Requests loading earlier history turns from the host. */
  onLoadOlderHistory?: () => void;
  /** Optional live agents map/list used to resolve friendly HRP sender titles. */
  agents?: TurnRailAgentsInput;
  /** Current agent key (`agent.key`) used as origin for peer resolution and split direction hints. */
  origin?: string;
  /** Active tab split root (omit when zoomed/unsplit) to annotate left/right/top/bottom peer side. */
  splitRoot?: SplitNode;
  /** Optional handler to jump to a changed file from the turn diff drawer. */
  onOpenFile?: (path: string) => void;
}

/**
 * Right-edge clickable turn scrubber & toggleable turn directory.
 * - Sits in a dedicated right gutter so ticks NEVER overlap chat prose (even in 3-pane splits).
 * - Every tick is an individual clickable <button> with right-anchored hairline growth.
 * - Hovering or keyboard-focusing a tick glides a single non-blocking (`pointer-events: none`)
 *   prompt + response preview card alongside the hovered mark (RAF-throttled, zero blur-layer flash).
 * - Clicking the top directory icon opens a complete scrollable Turn Directory popover listing
 *   all loaded turns + a one-click "加载更早轮次" trigger when older history exists.
 */
export const ChatTurnRail = memo(function ChatTurnRail({
  rows,
  scrollRef,
  preceding,
  onRevealTurn,
  onBeforeJump,
  onJumpStart,
  onJumpEnd,
  hasOlderHistory = false,
  loadingOlderHistory = false,
  onLoadOlderHistory,
  agents,
  origin,
  splitRoot,
  onOpenFile,
}: ChatTurnRailProps) {
  const turns = useMemo(
    () => extractChatTurnRailItems(rows, { agents, origin, splitRoot }),
    [agents, origin, rows, splitRoot],
  );
  const [activeId, setActiveId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [drawerTurnId, setDrawerTurnId] = useState<string | null>(null);
  const [previewCenter, setPreviewCenter] = useState<number>(PREVIEW_EDGE_PAD_PX);
  const [fadeTop, setFadeTop] = useState(false);
  const [fadeBottom, setFadeBottom] = useState(false);

  const navRef = useRef<HTMLElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const tickRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pointerInsideRef = useRef(false);
  const jumpCancelRef = useRef<(() => void) | null>(null);
  const previewPosRafRef = useRef<number>(0);

  const [viewport, setViewport] = useState({ step: 0, height: 0, top: 0 });
  const range = tickRange(turns.length, viewport.step, viewport.height, viewport.top);
  const syncRange = useCallback(() => {
    const track = trackRef.current;
    const step = track?.querySelector<HTMLButtonElement>(".chat-turn-tick")?.offsetHeight;
    if (!track || !step || !track.clientHeight) return;
    const height = track.clientHeight;
    const top = track.scrollTop;
    setViewport((prev) =>
      prev.step === step && prev.height === height && prev.top === top ? prev : { step, height, top },
    );
  }, []);
  useLayoutEffect(syncRange, [syncRange, turns.length]);

  const updateTrackFades = useCallback(() => {
    syncRange();
    const track = trackRef.current;
    if (!track) return;
    const maxScroll = track.scrollHeight - track.clientHeight;
    if (maxScroll <= SCROLL_EDGE_EPSILON_PX) {
      setFadeTop(false);
      setFadeBottom(false);
      return;
    }
    setFadeTop(track.scrollTop > SCROLL_EDGE_EPSILON_PX);
    setFadeBottom(track.scrollTop < maxScroll - SCROLL_EDGE_EPSILON_PX);
  }, [syncRange]);

  const syncPreviewPosition = useCallback((id: string) => {
    if (previewPosRafRef.current) cancelAnimationFrame(previewPosRafRef.current);
    const run = () => {
      previewPosRafRef.current = 0;
      const nav = navRef.current;
      const tick = tickRefs.current.get(id);
      if (!nav || !tick) return;
      const navRect = nav.getBoundingClientRect();
      const tickRect = tick.getBoundingClientRect();
      const rawCenter = tickRect.top - navRect.top + tickRect.height / 2;
      const minCenter = PREVIEW_EDGE_PAD_PX;
      const maxCenter = Math.max(minCenter, navRect.height - PREVIEW_EDGE_PAD_PX);
      const clamped = Math.min(maxCenter, Math.max(minCenter, rawCenter));
      setPreviewCenter((prev) => (Math.abs(prev - clamped) < 0.5 ? prev : clamped));
    };
    if (typeof requestAnimationFrame === "function") {
      previewPosRafRef.current = requestAnimationFrame(run);
    } else {
      run();
    }
  }, []);

  const canRenderRail = turns.length >= MIN_TURNS_FOR_RAIL || (turns.length >= 1 && hasOlderHistory);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !canRenderRail) return;

    let rafId = 0;
    const syncActive = () => {
      rafId = 0;
      const topLine = scroller.getBoundingClientRect().top + VIEWPORT_ANCHOR_OFFSET_PX;
      const anchors = scroller.querySelectorAll<HTMLElement>("[data-turn-row-id]");
      const currentId = activeTurnAt(anchors, topLine, preceding ?? turns[0]?.id ?? null);
      setActiveId((prev) => (prev === currentId ? prev : currentId));
    };

    const scheduleSync = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(syncActive);
    };

    syncActive();
    scroller.addEventListener("scroll", scheduleSync, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(scheduleSync);
      ro.observe(scroller);
    }
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      scroller.removeEventListener("scroll", scheduleSync);
      ro?.disconnect();
    };
  }, [canRenderRail, turns, scrollRef, preceding]);

  useEffect(() => {
    updateTrackFades();
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === "undefined") return;
    // Reading the track during observer delivery forces layout of the adjacent
    // lazy transcript too. Coalesce resize notifications outside that pass.
    let frame = 0;
    const ro = new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        updateTrackFades();
      });
    });
    ro.observe(track);
    return () => {
      ro.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [turns.length, updateTrackFades]);

  useEffect(() => {
    if (!activeId || pointerInsideRef.current) return;
    const tick = tickRefs.current.get(activeId);
    const track = trackRef.current;
    if (!track) return;
    if (!tick && viewport.step) {
      const index = turns.findIndex((item) => item.id === activeId);
      if (index < 0) return;
      track.scrollTop = Math.max(0, index * viewport.step - track.clientHeight / 2);
      syncRange();
      return;
    }
    if (!tick) return;
    const trackRect = track.getBoundingClientRect();
    const tickRect = tick.getBoundingClientRect();
    if (tickRect.top < trackRect.top + 8) {
      track.scrollTop = Math.max(0, track.scrollTop - (trackRect.top + 8 - tickRect.top));
      updateTrackFades();
    } else if (tickRect.bottom > trackRect.bottom - 8) {
      track.scrollTop += tickRect.bottom - (trackRect.bottom - 8);
      updateTrackFades();
    }
  }, [activeId, turns, updateTrackFades, viewport.step, syncRange]);

  useEffect(() => {
    if (previewId && !turns.some((t) => t.id === previewId)) {
      setPreviewId(null);
    }
  }, [previewId, turns]);

  useEffect(() => {
    if (!directoryOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (navRef.current && ev.target instanceof Node && navRef.current.contains(ev.target)) return;
      setDirectoryOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setDirectoryOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [directoryOpen]);

  useEffect(
    () => () => {
      jumpCancelRef.current?.();
      if (previewPosRafRef.current) cancelAnimationFrame(previewPosRafRef.current);
    },
    [],
  );

  const jumpToTurn = useCallback(
    (id: string) => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      jumpCancelRef.current?.();
      jumpCancelRef.current = executeSmoothTurnJump({
        scroller,
        targetId: id,
        onRevealTurn,
        onBeforeJump,
        onJumpStart,
        onJumpEnd,
        onActiveChange: setActiveId,
      });
    },
    [onBeforeJump, onJumpEnd, onJumpStart, onRevealTurn, scrollRef],
  );

  const previewItem = useMemo(
    () => (!directoryOpen && previewId ? turns.find((t) => t.id === previewId) ?? null : null),
    [directoryOpen, previewId, turns],
  );
  const { userCount, peerCount } = useMemo(() => {
    let u = 0;
    let p = 0;
    for (const item of turns) {
      if (item.kind === "user") u += 1;
      else p += 1;
    }
    return { userCount: u, peerCount: p };
  }, [turns]);
  const railDiffTurn = useMemo(() => {
    const activeTurn = activeId ? turns.find((t) => t.id === activeId) : undefined;
    if (activeTurn?.diffSummary?.hasChanges) return activeTurn;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i]!.diffSummary?.hasChanges) return turns[i]!;
    }
    return null;
  }, [activeId, turns]);
  const drawerTurn = useMemo(
    () => (drawerTurnId ? turns.find((t) => t.id === drawerTurnId) ?? null : null),
    [drawerTurnId, turns],
  );

  if (!canRenderRail) return null;

  const previewStyle = {
    "--turn-preview-center": `${previewCenter}px`,
  } as CSSProperties;
  const dirSummary =
    peerCount > 0 ? `已加载 ${userCount} 轮 · ${peerCount} 协作` : `已加载 ${userCount} 轮`;

  return (
    <nav
      ref={navRef}
      className={`chat-turn-rail${previewItem || directoryOpen ? " is-open" : ""}`}
      aria-label="对话轮次导航"
      data-testid="chat-turn-rail"
      onPointerEnter={() => {
        pointerInsideRef.current = true;
      }}
      onPointerLeave={() => {
        pointerInsideRef.current = false;
        setPreviewId(null);
      }}
    >
      <button
        type="button"
        className={`chat-turn-dir-trigger${directoryOpen ? " is-active" : ""}${hasOlderHistory ? " has-older" : ""}`}
        data-testid="chat-turn-rail-directory-trigger"
        aria-expanded={directoryOpen}
        aria-controls="chat-turn-rail-directory"
        aria-label={directoryOpen ? "收起轮次目录" : "展开轮次目录"}
        title={hasOlderHistory ? `轮次目录（${dirSummary}，还有更早轮次可加载）` : `轮次目录（${dirSummary}）`}
        onClick={() => {
          setPreviewId(null);
          setDirectoryOpen((open) => !open);
        }}
      >
        <List size={12} aria-hidden="true" />
      </button>

      {railDiffTurn?.diffSummary ? (
        <TurnDiffBadge
          summary={railDiffTurn.diffSummary}
          className="turn-diff-rail-trigger"
          testId="chat-turn-rail-diff-badge"
          onClick={() => setDrawerTurnId(railDiffTurn.id)}
        />
      ) : null}

      <div
        ref={trackRef}
        className={`chat-turn-rail-track${fadeTop ? " fade-top" : ""}${fadeBottom ? " fade-bottom" : ""}`}
        onScroll={() => {
          updateTrackFades();
          if (previewId && !directoryOpen) syncPreviewPosition(previewId);
        }}
      >
        {range.start > 0 && <div aria-hidden="true" style={{ height: range.start * viewport.step }} />}
        {turns.slice(range.start, range.end).map((item) => {
          const isActive = activeId === item.id;
          const isPreview = previewId === item.id;
          return (
            <button
              key={item.id}
              ref={(el) => {
                if (el) tickRefs.current.set(item.id, el);
                else tickRefs.current.delete(item.id);
              }}
              type="button"
              className={`chat-turn-tick kind-${item.kind}${item.isPeerReply ? " is-reply" : ""}${isActive ? " is-active" : ""}${isPreview ? " is-preview" : ""}`}
              data-turn-kind={item.kind}
              data-turn-counter={item.counterText}
              aria-label={`跳转到${item.label}：${item.preview}`}
              aria-current={isActive ? "step" : undefined}
              onClick={() => jumpToTurn(item.id)}
              onMouseEnter={() => {
                if (directoryOpen) return;
                setPreviewId(item.id);
                syncPreviewPosition(item.id);
              }}
              onFocus={() => {
                if (directoryOpen) return;
                setPreviewId(item.id);
                syncPreviewPosition(item.id);
              }}
              onBlur={() => {
                setPreviewId((cur) => (cur === item.id ? null : cur));
              }}
            />
          );
        })}
        {range.end < turns.length && <div aria-hidden="true" style={{ height: (turns.length - range.end) * viewport.step }} />}
      </div>

      {directoryOpen ? (
        <div
          id="chat-turn-rail-directory"
          className="chat-turn-directory"
          role="dialog"
          aria-label="对话轮次目录"
          data-testid="chat-turn-rail-directory"
        >
          <div className="chat-turn-dir-head">
            <div className="chat-turn-dir-title-wrap">
              <span className="chat-turn-dir-title">轮次目录</span>
              <span className="chat-turn-dir-count mono num">{dirSummary}</span>
            </div>
            <button
              type="button"
              className="chat-turn-dir-close"
              aria-label="收起轮次目录"
              onClick={() => setDirectoryOpen(false)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
          {hasOlderHistory && onLoadOlderHistory ? (
            <button
              type="button"
              className="chat-turn-dir-older-btn"
              data-testid="chat-turn-rail-load-older-btn"
              disabled={loadingOlderHistory}
              onClick={onLoadOlderHistory}
            >
              <RefreshCw size={12} className={loadingOlderHistory ? "pk-spin" : undefined} aria-hidden="true" />
              <span>{loadingOlderHistory ? "正在加载更早轮次…" : "加载更早轮次"}</span>
            </button>
          ) : null}
          <div className="chat-turn-dir-list">
            {turns.map((item) => {
              const isActive = activeId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`chat-turn-dir-item kind-${item.kind}${isActive ? " is-active" : ""}`}
                  data-testid="chat-turn-dir-item"
                  data-turn-id={item.id}
                  aria-current={isActive ? "step" : undefined}
                  onClick={() => {
                    setDirectoryOpen(false);
                    jumpToTurn(item.id);
                  }}
                >
                  <div className="chat-turn-dir-item-head">
                    <span className="chat-turn-preview-meta">
                      <span
                        className={`chat-turn-dot kind-${item.kind}${item.isPeerReply ? " is-reply" : ""}`}
                        aria-hidden="true"
                      />
                      <span className="truncate">{item.label}</span>
                    </span>
                    <span className="chat-turn-dir-item-right mono num">
                      {item.timeLabel ? <span>{item.timeLabel}</span> : null}
                      <span>{item.counterText}</span>
                    </span>
                  </div>
                  <div className="chat-turn-dir-prompt">{item.preview}</div>
                  {item.responsePreview ? (
                    <div className="chat-turn-dir-resp">{item.responsePreview}</div>
                  ) : null}
                  {item.attachmentCount > 0 || item.diffSummary?.hasChanges ? (
                    <div className="chat-turn-dir-meta mono">
                      {item.attachmentCount > 0 ? (
                        <span className="chat-turn-dir-att">
                          <Paperclip size={10} aria-hidden="true" />
                          <span>{item.attachmentCount} 附件</span>
                        </span>
                      ) : null}
                      {item.diffSummary?.hasChanges ? (
                        <span className="turn-diff-preview-stat">
                          <span className="turn-diff-badge-add">+{item.diffSummary.added}</span>
                          {item.diffSummary.deleted > 0 ? (
                            <span className="turn-diff-badge-del">
                              {TURN_DIFF_MINUS_SIGN}
                              {item.diffSummary.deleted}
                            </span>
                          ) : null}
                          <span className="turn-diff-badge-files">· {item.diffSummary.fileCount} 文件</span>
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {previewItem ? (
        <div
          className="chat-turn-preview"
          role="tooltip"
          style={previewStyle}
          data-testid="chat-turn-preview"
        >
          <div className="chat-turn-preview-head">
            <span className="chat-turn-preview-meta">
              <span
                className={`chat-turn-dot kind-${previewItem.kind}${previewItem.isPeerReply ? " is-reply" : ""}`}
                aria-hidden="true"
              />
              <span className="truncate">{previewItem.label}</span>
            </span>
            <span className="chat-turn-preview-count mono num">
              {previewItem.timeLabel ? `${previewItem.timeLabel} · ` : ""}
              {previewItem.counterText}
            </span>
          </div>
          <div className="chat-turn-preview-prompt">{previewItem.preview}</div>
          {previewItem.responsePreview ? (
            <div className="chat-turn-preview-resp">{previewItem.responsePreview}</div>
          ) : null}
          {previewItem.diffSummary?.hasChanges ? (
            <div className="turn-diff-preview-stat mono" data-testid="chat-turn-preview-diff">
              <span className="turn-diff-badge-add">+{previewItem.diffSummary.added}</span>
              {previewItem.diffSummary.deleted > 0 ? (
                <span className="turn-diff-badge-del">
                  {TURN_DIFF_MINUS_SIGN}
                  {previewItem.diffSummary.deleted}
                </span>
              ) : null}
              <span className="turn-diff-badge-files">· {previewItem.diffSummary.fileCount} 文件</span>
            </div>
          ) : null}
          {hasOlderHistory ? (
            <div className="chat-turn-preview-older-hint">还有更早轮次 · 点顶部目录可加载</div>
          ) : null}
        </div>
      ) : null}

      <TurnDiffDrawer
        open={Boolean(drawerTurn?.diffSummary)}
        summary={drawerTurn?.diffSummary ?? null}
        turnLabel={drawerTurn?.label}
        onClose={() => setDrawerTurnId(null)}
        onOpenFile={onOpenFile}
      />
    </nav>
  );
});
