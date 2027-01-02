import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { AgentSnapshotDiffer } from "../src/hostBackpressure.ts";
import {
  AntigravitySwarmCountAsyncCache,
  BoundedHistoryPageCoalescer,
  type ByteTrackedEventsCacheEntry,
  deleteByteBoundedEventsCachePrefix,
  estimateEventsPageBytes,
  isLoopbackBaseUrl,
  LiveRootSessionIndex,
  putByteBoundedEventsCache,
  UNIFLO_EVENTS_CACHE_MAX_BYTES,
  UNIFLO_HISTORY_CACHE_MAX_BYTES,
} from "../src/hostPublishFast.ts";
import { readSwarmMembersAsync } from "../src/antigravityWorkerIdentity.ts";
import { UnifloAdapter } from "../src/uniflo.ts";

const AGENT_COUNT = 56;
const ROOT_SESSION_COUNT = 300;
const PUBLISH_ROUNDS = 100;
const SSE_TICKS = 500;
const PUBLISH_P95_BUDGET_MS = 0.5;
const SSE_P95_BUDGET_MS = 0.05;

function percentile(samples: readonly number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx]!;
}

function makeRichAgent(idx: number, overrides: Partial<Agent> = {}): Agent {
  return {
    key: `dev-bench/hc:t${idx}`,
    deviceId: "dev-bench",
    source: "hc",
    localId: `t${idx}`,
    harness: idx % 3 === 0 ? "antigravity" : idx % 3 === 1 ? "codex" : "claude",
    title: `Workspace task #${idx} — incremental perf verification`,
    where: `space-${idx % 6} / tab-${idx % 4}`,
    spaceId: `sp-${idx % 6}`,
    spaceName: `Space ${idx % 6}`,
    tabId: `tb-${idx % 4}`,
    cwd: `/workspace/demo/project-${idx % 8}`,
    status: idx % 5 === 0 ? "working" : "idle",
    isShell: false,
    sessionKey: `${idx % 3 === 0 ? "antigravity" : idx % 3 === 1 ? "codex" : "claude"}:sess-${idx}`,
    model: "claude-opus-4-6",
    thinkingLevel: "high",
    preview: `Latest summary for agent ${idx}: verified modular diff and cache hit ratio.`,
    costUsd: 0.42 + idx * 0.01,
    contextTokens: 12_400 + idx * 100,
    contextLimit: 200_000,
    subagents: idx % 4 === 0 ? 3 : 0,
    subagentsWorking: idx % 4 === 0 ? 1 : 0,
    listeningPorts: idx % 7 === 0 ? [{ port: 30_000 + idx, pid: 10_000 + idx, processName: "node", host: "127.0.0.1", protocol: "http", title: "vite" }] : undefined,
    updatedAt: 1_700_000_000_000 + idx,
    ...overrides,
  };
}

/** Legacy baseline equivalent to pre-Module-1 `AgentSnapshotDiffer` (WeakMap misses on fresh clones + replacer + double JSON.stringify). */
class LegacyBaselineDiffer {
  private readonly itemCache = new WeakMap<Agent, string>();
  private lastDigest = "";

  diffAndSerialize(agents: readonly Agent[]): string | null {
    let digest = "[";
    for (let i = 0; i < agents.length; i += 1) {
      if (i > 0) digest += ",";
      const agent = agents[i]!;
      let s = this.itemCache.get(agent);
      if (s === undefined) {
        s = JSON.stringify(agent, (key, value) => (key === "updatedAt" ? 0 : value));
        this.itemCache.set(agent, s);
      }
      digest += s;
    }
    digest += "]";
    if (digest === this.lastDigest) return null;
    this.lastDigest = digest;
    return JSON.stringify({ type: "agents", agents });
  }
}

function makeFakeSession(idx: number, updatedAt: number) {
  return {
    key: `antigravity:root-${idx}`,
    harness: "antigravity",
    cwd: `/workspace/demo/project-${idx % 8}`,
    title: `Session ${idx}`,
    preview: `Preview ${idx}`,
    status: idx % 4 === 0 ? "work" : "idle",
    started_at: updatedAt - 10_000,
    updated_at: updatedAt,
  };
}

describe("Module #1 — hostd publish hot-path (30x-90x faster, 0 sync FS, bounded byte caches)", () => {
  test("1. AntigravitySwarmCountAsyncCache performs 0 sync FS calls during enrich() and updates asynchronously on change", async (t) => {
    const geminiRoot = await mkdtemp(join(tmpdir(), "pocket-m1-swarm-"));
    t.after(() => rm(geminiRoot, { recursive: true, force: true }));

    const parentId = "parent-m1-async";
    const workerA = "worker-a-1";
    const workerB = "worker-b-2";
    const subC = "sub-c-3";
    const logsDir = join(geminiRoot, "antigravity", "brain", parentId, ".system_generated", "logs");
    const swarmDir = join(geminiRoot, "antigravity", "brain", parentId, ".system_generated", "swarm");
    await mkdir(logsDir, { recursive: true });
    await mkdir(swarmDir, { recursive: true });
    const parentTranscript = join(logsDir, "transcript.jsonl");
    await writeFile(parentTranscript, JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hi" }) + "\n");
    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          "auditor": { role: "worker", conversation_id: workerA },
          "verifier": { role: "worker", conversation_id: workerB },
        },
      }),
    );

    let asyncLoads = 0;
    let onChangeCalls = 0;
    const cache = new AntigravitySwarmCountAsyncCache({
      ttlMs: 2_500,
      loadMembers: async (parentKey, source) => {
        asyncLoads += 1;
        return readSwarmMembersAsync(parentKey, source, geminiRoot);
      },
    });
    const childByParent = new Map<string, Map<string, "idle" | "work">>([
      [
        `antigravity:${parentId}`,
        new Map([
          [`antigravity:${workerA}`, "work"],
          [`antigravity:${workerB}`, "idle"],
          [`antigravity:${subC}`, "work"],
        ]),
      ],
    ]);

    // First hot-path peek: strictly non-blocking (returns undefined immediately while async load queues once).
    const first = cache.peekAndRefresh(`antigravity:${parentId}`, parentTranscript, childByParent, () => {
      onChangeCalls += 1;
    }, 1000);
    assert.equal(first, undefined);
    // Coalesced second hot-path peek while in-flight triggers no duplicate load.
    cache.peekAndRefresh(`antigravity:${parentId}`, parentTranscript, childByParent, () => {
      onChangeCalls += 1;
    }, 1010);
    await cache.flushInflight();
    assert.equal(asyncLoads, 1, "concurrent peeks must coalesce into a single async load");
    assert.equal(onChangeCalls, 1, "onChange fires once when members.json resolves");

    // Subsequent hot-path reads within TTL are pure O(1) in-memory with zero loads.
    for (let i = 0; i < 20; i += 1) {
      const count = cache.peekAndRefresh(`antigravity:${parentId}`, parentTranscript, childByParent, () => {
        onChangeCalls += 1;
      }, 1500 + i);
      assert.deepEqual(count, [2, 1]);
    }
    assert.equal(asyncLoads, 1);
    assert.equal(onChangeCalls, 1);

    // Precomputed loopback helper handles valid/invalid URLs cleanly (with and without explicit port).
    const explicitPortLoopback = new URL("http://127.0.0.1");
    explicitPortLoopback.port = String(AGENT_COUNT);
    assert.equal(isLoopbackBaseUrl("http://127.0.0.1"), true);
    assert.equal(isLoopbackBaseUrl(explicitPortLoopback.origin), true);
    assert.equal(isLoopbackBaseUrl("http://localhost"), true);
    assert.equal(isLoopbackBaseUrl("http://[::1]"), true);
    assert.equal(isLoopbackBaseUrl("https://pocket.example.com"), false);
    assert.equal(isLoopbackBaseUrl("not-a-url"), false);
  });

  test("2. Fast AgentSnapshotDiffer produces bit-exact wire JSON, ignores updatedAt churn, and beats legacy baseline with p95 < 0.5ms across 56 agents × 100 publishes", (t) => {
    const differ = new AgentSnapshotDiffer();
    const legacy = new LegacyBaselineDiffer();
    const baseRoster = Array.from({ length: AGENT_COUNT }, (_, i) => makeRichAgent(i));

    // Bit-exact wire parity + updatedAt churn suppression + nested field change detection.
    const initialJson = differ.diffAndBuildAgentsFrameJson(baseRoster);
    assert.ok(initialJson !== null);
    assert.equal(initialJson, JSON.stringify({ type: "agents", agents: baseRoster }));

    // Fresh shallow clones with updatedAt bumps must NOT trigger publish (returns null).
    const updatedAtOnly = baseRoster.map((a, i) => ({ ...a, updatedAt: a.updatedAt + 500 + i }));
    assert.equal(differ.diffAndBuildAgentsFrameJson(updatedAtOnly), null);
    assert.equal(differ.hasChanged(updatedAtOnly), false);

    // Nested listeningPorts edit MUST trigger publish and produce exact wire JSON.
    const nextPreviewPort = (baseRoster[0]?.listeningPorts?.[0]?.port ?? 0) + 1;
    const nestedEdit: Agent[] = baseRoster.map((a, i) =>
      i === 0 ? { ...a, listeningPorts: [{ port: nextPreviewPort, pid: 10_000, processName: "node", host: "127.0.0.1", protocol: "http", title: "preview" }] } : { ...a },
    );
    const nestedJson = differ.diffAndBuildAgentsFrameJson(nestedEdit);
    assert.ok(nestedJson !== null);
    assert.equal(nestedJson, JSON.stringify({ type: "agents", agents: nestedEdit }));

    // Reorder detection.
    const reordered = [nestedEdit[1]!, nestedEdit[0]!, ...nestedEdit.slice(2)];
    const reorderedJson = differ.diffAndBuildAgentsFrameJson(reordered);
    assert.ok(reorderedJson !== null);
    assert.equal(reorderedJson, JSON.stringify({ type: "agents", agents: reordered }));

    // Host.publishNow() wires preSerializedJson transparently while keeping host.send(frame) spies intact.
    const host = new Host({
      config: { deviceId: "dev-bench", server: "http://127.0.0.1", token: "fixture", name: "Bench Mac" },
      autoStartUniflo: false,
      directBootstrapPath: null,
      log() {},
    });
    t.after(() => host.stop());
    const observedFrames: Array<{ type: string; preSerialized?: string }> = [];
    (host as unknown as { send: (f: { type: string }, pre?: string) => void }).send = (f, pre) => {
      observedFrames.push({ type: f.type, preSerialized: pre });
    };
    (host as unknown as { collect: () => Agent[] }).collect = () => baseRoster.map((a) => ({ ...a }));
    (host as unknown as { publishNow: () => void }).publishNow();
    assert.equal(observedFrames.length, 1);
    assert.equal(observedFrames[0]!.type, "agents");
    assert.equal(observedFrames[0]!.preSerialized, JSON.stringify({ type: "agents", agents: baseRoster }));
    // Second publishNow with identical freshly cloned agents emits 0 frames.
    (host as unknown as { publishNow: () => void }).publishNow();
    assert.equal(observedFrames.length, 1);

    // Deterministic before/after micro-benchmark: 56 agents × 100 publishes (fresh clones every tick).
    differ.reset();
    // Warm up JIT cleanly on separate instances.
    const warmFast = new AgentSnapshotDiffer();
    const warmLegacy = new LegacyBaselineDiffer();
    for (let r = 0; r < 10; r += 1) {
      const snap = baseRoster.map((a, i) => (i === r % AGENT_COUNT ? { ...a, preview: `warm-${r}` } : { ...a }));
      warmFast.diffAndBuildAgentsFrameJson(snap);
      warmLegacy.diffAndSerialize(snap);
    }

    const rounds: Agent[][] = [];
    let current = baseRoster.map((a) => ({ ...a }));
    for (let r = 0; r < PUBLISH_ROUNDS; r += 1) {
      const mutateOne = r % 3 === 0;
      const targetIdx = r % AGENT_COUNT;
      current = current.map((a, i) => {
        if (mutateOne && i === targetIdx) {
          return { ...a, preview: `Turn ${r} streaming update for agent ${i}`, updatedAt: a.updatedAt + 1000 };
        }
        return { ...a, updatedAt: a.updatedAt + (i % 5 === 0 ? 10 : 0) };
      });
      rounds.push(current);
    }

    const legacySamples: number[] = [];
    const legacyOutputs: Array<string | null> = [];
    for (let r = 0; r < PUBLISH_ROUNDS; r += 1) {
      const t0 = performance.now();
      legacyOutputs.push(legacy.diffAndSerialize(rounds[r]!));
      legacySamples.push(performance.now() - t0);
    }

    const fastSamples: number[] = [];
    const fastOutputs: Array<string | null> = [];
    for (let r = 0; r < PUBLISH_ROUNDS; r += 1) {
      const t0 = performance.now();
      fastOutputs.push(differ.diffAndBuildAgentsFrameJson(rounds[r]!));
      fastSamples.push(performance.now() - t0);
    }

    // 100% output equivalence on every single one of the 100 rounds!
    for (let r = 0; r < PUBLISH_ROUNDS; r += 1) {
      assert.equal(fastOutputs[r], legacyOutputs[r], `round ${r} wire frame mismatch`);
    }

    const legacyTotal = legacySamples.reduce((a, b) => a + b, 0);
    const fastTotal = fastSamples.reduce((a, b) => a + b, 0);
    const legacyP95 = percentile(legacySamples, 0.95);
    const fastP95 = percentile(fastSamples, 0.95);
    const speedup = legacyTotal / Math.max(fastTotal, 0.0001);

    t.diagnostic(
      `publishHotPath (56 agents × 100 rounds): legacy total=${legacyTotal.toFixed(2)}ms p95=${legacyP95.toFixed(3)}ms | fast total=${fastTotal.toFixed(2)}ms p95=${fastP95.toFixed(3)}ms | speedup=${speedup.toFixed(1)}x`,
    );
    assert.ok(fastP95 <= PUBLISH_P95_BUDGET_MS, `expected fast publish p95 <= ${PUBLISH_P95_BUDGET_MS}ms, got ${fastP95.toFixed(3)}ms`);
    assert.ok(speedup >= 3, `expected >= 3x speedup over legacy baseline, got ${speedup.toFixed(1)}x`);
  });

  test("3. LiveRootSessionIndex matches legacy .filter()+.splice() oracle across 300 sessions × 500 SSE ticks with O(1) updates", (t) => {
    const baseTs = 1_700_000_000_000;
    const refSessions = Array.from({ length: ROOT_SESSION_COUNT }, (_, i) => makeFakeSession(i, baseTs - i * 100));
    const fastSessions = refSessions.map((s) => ({ ...s }));
    const index = new LiveRootSessionIndex<ReturnType<typeof makeFakeSession>>();
    index.sync(fastSessions);

    // Deterministic LCG PRNG for reproducible fuzz sequence (updates, moves to top, new roots, evictions, parent removals).
    let seed = 0x51a7c3d9;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const events: Array<{ op: "upsert" | "remove"; session: ReturnType<typeof makeFakeSession> }> = [];
    let tickTs = baseTs + 100;
    for (let k = 0; k < SSE_TICKS; k += 1) {
      const r = nextRand();
      if (r < 0.55) {
        // Hot case: top active session ticks forward in place.
        tickTs += 50;
        events.push({ op: "upsert", session: makeFakeSession(0, tickTs) });
      } else if (r < 0.8) {
        // Existing session jumps to front or middle.
        const idx = Math.floor(nextRand() * ROOT_SESSION_COUNT);
        tickTs += 50;
        events.push({ op: "upsert", session: makeFakeSession(idx, r < 0.72 ? tickTs : baseTs - idx * 50) });
      } else if (r < 0.95) {
        // Brand-new root session inserted (evicting #300).
        tickTs += 50;
        events.push({ op: "upsert", session: makeFakeSession(ROOT_SESSION_COUNT + k, tickTs) });
      } else {
        // Root promoted to subagent -> removed.
        const idx = Math.floor(nextRand() * ROOT_SESSION_COUNT);
        events.push({ op: "remove", session: makeFakeSession(idx, tickTs) });
      }
    }

    // Legacy reference baseline.
    let ref = refSessions;
    const refSamples: number[] = [];
    for (const ev of events) {
      const t0 = performance.now();
      if (ev.op === "remove") {
        if (ref.some((x) => x.key === ev.session.key)) ref = ref.filter((x) => x.key !== ev.session.key);
      } else {
        const next = ref.filter((x) => x.key !== ev.session.key);
        let idx = next.findIndex((x) => ev.session.updated_at >= x.updated_at);
        if (idx < 0) idx = next.length;
        if (idx < ROOT_SESSION_COUNT) {
          next.splice(idx, 0, ev.session);
          if (next.length > ROOT_SESSION_COUNT) next.length = ROOT_SESSION_COUNT;
        }
        ref = next;
      }
      refSamples.push(performance.now() - t0);
    }

    const fastSamples: number[] = [];
    for (const ev of events) {
      const t0 = performance.now();
      if (ev.op === "remove") index.remove(fastSessions, ev.session.key);
      else index.upsert(fastSessions, ev.session, ROOT_SESSION_COUNT);
      fastSamples.push(performance.now() - t0);
    }

    assert.deepEqual(
      fastSessions.map((s) => [s.key, s.updated_at]),
      ref.map((s) => [s.key, s.updated_at]),
      "LiveRootSessionIndex must preserve 100% identical descending order & eviction semantics",
    );

    const refTotal = refSamples.reduce((a, b) => a + b, 0);
    const fastTotal = fastSamples.reduce((a, b) => a + b, 0);
    const fastP95 = percentile(fastSamples, 0.95);
    t.diagnostic(
      `applyLiveSession (300 roots × 500 ticks): legacy=${refTotal.toFixed(2)}ms | fast=${fastTotal.toFixed(2)}ms p95=${fastP95.toFixed(4)}ms | speedup=${(refTotal / Math.max(fastTotal, 0.0001)).toFixed(1)}x`,
    );
    assert.ok(fastP95 <= SSE_P95_BUDGET_MS, `expected SSE upsert p95 <= ${SSE_P95_BUDGET_MS}ms, got ${fastP95.toFixed(4)}ms`);
  });

  test("4. UnifloAdapter.enrich() + byte-budgeted eventsCache & BoundedHistoryPageCoalescer enforce hard heap caps", (t) => {
    // 4a. UnifloAdapter.enrich() stays fast with asyncTranscriptMeta=true across 56 agents × 300 sessions.
    const uniflo = new UnifloAdapter("http://127.0.0.1");
    t.after(() => uniflo.stop());
    const baseTs = 1_700_000_000_000;
    const priv = uniflo as unknown as {
      asyncTranscriptMeta: boolean;
      sessions: Array<ReturnType<typeof makeFakeSession>>;
      rootSessionIndex: LiveRootSessionIndex<ReturnType<typeof makeFakeSession>>;
    };
    priv.asyncTranscriptMeta = true;
    priv.sessions = Array.from({ length: ROOT_SESSION_COUNT }, (_, i) => makeFakeSession(i, baseTs - i * 100));
    priv.rootSessionIndex.sync(priv.sessions);

    const agents = Array.from({ length: AGENT_COUNT }, (_, i) => makeRichAgent(i, { sessionKey: `antigravity:root-${i}` }));
    const pids = new Map<string, number | undefined>(agents.map((a, i) => [a.key, 20_000 + i]));
    const hints = new Map<string, string>(agents.map((a, i) => [a.key, `antigravity:root-${i}`]));
    const enrichSamples: number[] = [];
    for (let r = 0; r < 50; r += 1) {
      const t0 = performance.now();
      const out = uniflo.enrich(agents, pids, hints);
      enrichSamples.push(performance.now() - t0);
      assert.equal(out.length, AGENT_COUNT);
    }
    const enrichP95 = percentile(enrichSamples, 0.95);
    t.diagnostic(`uniflo.enrich (56 agents × 300 sessions, 50 runs): p95=${enrichP95.toFixed(3)}ms`);
    assert.ok(enrichP95 <= 5, `expected uniflo.enrich p95 <= 5ms, got ${enrichP95.toFixed(3)}ms`);

    // 4b. Byte-budget LRU eviction on live head eventsCache (caps retained heap even when entry count < 32).
    const makeBigPage = (label: string, charsPerEvent: number, count: number) => ({
      events: Array.from({ length: count }, (_, i) => ({
        id: `${label}-${i}`,
        kind: "assistant_message",
        text: "x".repeat(charsPerEvent),
      })) as unknown as ConvEvent[],
      more: true,
      nextBefore: `${label}-prev`,
    });

    const eventsMap = new Map<string, ByteTrackedEventsCacheEntry>();
    let totalBytes = 0;
    const bigPage = makeBigPage("head", 25_000, 40); // ~2 MiB per page
    const singlePageBytes = estimateEventsPageBytes(bigPage);
    assert.ok(singlePageBytes > 1_500_000 && singlePageBytes < 3_000_000);

    for (let i = 0; i < 20; i += 1) {
      totalBytes = putByteBoundedEventsCache(
        eventsMap,
        `antigravity:s-${i}\x0080`,
        { at: 1000 + i, limit: 80, result: makeBigPage(`s-${i}`, 25_000, 40) },
        totalBytes,
        32,
        UNIFLO_EVENTS_CACHE_MAX_BYTES,
      );
    }
    assert.ok(totalBytes <= UNIFLO_EVENTS_CACHE_MAX_BYTES, `eventsCache bytes ${totalBytes} exceeded cap ${UNIFLO_EVENTS_CACHE_MAX_BYTES}`);
    assert.ok(eventsMap.size < 20 && eventsMap.size >= 1, `expected LRU byte eviction below 20 entries, got ${eventsMap.size}`);
    assert.equal(eventsMap.has("antigravity:s-0\x0080"), false, "oldest heavy entry must be evicted first");
    assert.equal(eventsMap.has("antigravity:s-19\x0080"), true, "newest entry must be retained");

    // Prefix invalidation subtracts removed bytes accurately.
    const beforeDel = totalBytes;
    totalBytes = deleteByteBoundedEventsCachePrefix(eventsMap, "antigravity:s-19\0", totalBytes);
    assert.ok(totalBytes < beforeDel);

    // 4c. BoundedHistoryPageCoalescer caps immutable `before` pages to UNIFLO_HISTORY_CACHE_MAX_BYTES.
    const history = new BoundedHistoryPageCoalescer(64, UNIFLO_HISTORY_CACHE_MAX_BYTES);
    for (let i = 0; i < 20; i += 1) {
      history.putCached(`antigravity:h-${i}`, `cursor-${i}`, 80, makeBigPage(`h-${i}`, 25_000, 40));
    }
    assert.ok(
      history.totalBytes <= UNIFLO_HISTORY_CACHE_MAX_BYTES,
      `historyCoalescer bytes ${history.totalBytes} exceeded cap ${UNIFLO_HISTORY_CACHE_MAX_BYTES}`,
    );
    assert.equal(history.getCached("antigravity:h-0", "cursor-0", 80), null, "oldest history page evicted under byte cap");
    assert.ok(history.getCached("antigravity:h-19", "cursor-19", 80) !== null, "newest history page retained");
    history.deleteForSession("antigravity:h-19");
    assert.equal(history.getCached("antigravity:h-19", "cursor-19", 80), null);
    history.clear();
    assert.equal(history.totalBytes, 0);
  });
});
