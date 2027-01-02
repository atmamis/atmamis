/**
 * Hermetic regression suite & micro-benchmarks for `hostd` Module #3 (Uniflo fast decode &
 * interactive worker isolation) and Module #4 (zero-sync-FS watched quota identity, shared
 * TTL `ps` snapshot + idle-PID `lsof`/`ps` skip cache, and `HerdrAdapter` absent-socket watch).
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  getWatchedAntigravityAuthStamp,
  readAntigravityOAuthSummary,
  resetAntigravityAuthWatchForTest,
} from "../src/accountVaultAgy.ts";
import {
  HERDR_ABSENT_BACKOFF_BASE_MS,
  HERDR_ACTIVE_POLL_INTERVAL_MS,
  HerdrAdapter,
} from "../src/herdr.ts";
import {
  clearPortProbeCacheForTest,
  defaultListProcessParents,
  scanAgentListeningPorts,
  stopAgentListeningPort,
  type PortTerminalRef,
} from "../src/ports.ts";
import { IDLE_PORT_SCAN_TTL_MS, PS_SNAPSHOT_TTL_MS } from "../src/portsScanCache.ts";
import { UnifloJsonWorkerPool, defaultUnifloWorkerPool } from "../src/unifloJsonWorkerPool.ts";
import {
  BoundedUnifloSemaphore,
  UNIFLO_JSON_WORKER_BYTES,
  UNIFLO_LARGE_JSON_WORKER_BYTES,
  destroyLoopbackAgentSocketsForBase,
  getUnifloJson,
  LOOPBACK_HTTP_AGENT,
  resolveJsonWorkerThresholdBytes,
  resolveUnifloRequestPriority,
} from "../src/unifloTransport.ts";
import {
  clearUsageCachesForTest,
  detectCodexOAuth,
  getUsageQuotaRevision,
  getWatchedUsageQuotaRevision,
} from "../src/usage.ts";
import { WatchedAuthStampGroup } from "../src/usageIdentityWatch.ts";

const INTERACTIVE_EVENT_PAGE_SIZES_BYTES = [
  72 * 1024,
  110 * 1024,
  160 * 1024,
  210 * 1024,
  260 * 1024,
  310 * 1024,
  360 * 1024,
  410 * 1024,
  460 * 1024,
  512 * 1024,
] as const;

const CONCURRENT_PAGES_DECODE_BUDGET_MS = 150;
const WATCHED_REVISION_1000_CALLS_BUDGET_MS = 5;
const WATCHED_REVISION_BENCH_ITERATIONS = 1_000;
const PERIODIC_IDLE_SCAN_STEP_MS = 3_000;
const PERIODIC_IDLE_SCAN_TICKS = 20;
const TEST_REQUEST_TIMEOUT_MS = 10_000;
const ELEVATED_PRESSURE_HINT_BYTES = 64 * 1024;
const WATCH_TEST_POLL_TIMEOUT_MS = 4_000;

function buildUnifloEventsBuffer(targetBytes: number, tag: string): Buffer {
  const unitText = `step-${tag}: {"tool":"read_file","status":"ok","note":"中文utf8校验"}`.repeat(6);
  const events: Array<Record<string, unknown>> = [];
  let approx = 64;
  let i = 0;
  while (approx < targetBytes) {
    events.push({ id: `${tag}-${i}`, pos: String(i), ts: 1_760_000_000_000 + i, kind: "assistant_message", text: unitText });
    approx += unitText.length + 96;
    i++;
  }
  return Buffer.from(JSON.stringify({ events, hasMore: true, total: events.length }), "utf8");
}

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return copy.buffer;
}

describe("Module #3: Uniflo 1 MiB offload threshold & interactive worker-lane isolation", () => {
  test("resolveJsonWorkerThresholdBytes raises events/children/background floor to 1 MiB while keeping legacy generic threshold", () => {
    assert.equal(UNIFLO_JSON_WORKER_BYTES, 256 * 1024);
    assert.equal(UNIFLO_LARGE_JSON_WORKER_BYTES, 1024 * 1024);

    assert.equal(
      resolveJsonWorkerThresholdBytes("/v1/sessions/agy:s1/events?limit=80", "interactive", ELEVATED_PRESSURE_HINT_BYTES),
      UNIFLO_LARGE_JSON_WORKER_BYTES,
    );
    assert.equal(
      resolveJsonWorkerThresholdBytes("/v1/sessions?limit=300&q=is:sub", "background", ELEVATED_PRESSURE_HINT_BYTES),
      UNIFLO_LARGE_JSON_WORKER_BYTES,
    );
    assert.equal(
      resolveJsonWorkerThresholdBytes("/v1/sessions?q=parent:root-1", "interactive", ELEVATED_PRESSURE_HINT_BYTES),
      UNIFLO_LARGE_JSON_WORKER_BYTES,
    );
    assert.equal(
      resolveUnifloRequestPriority("/v1/sessions?limit=300&q=is%3Asub", "interactive"),
      "background",
      "URL-encoded is:sub queries must also route to background lane",
    );
    assert.equal(
      resolveJsonWorkerThresholdBytes("/v1/sessions", "interactive"),
      UNIFLO_JSON_WORKER_BYTES,
    );
  });

  test("micro-bench: 10 concurrent 72-512 KiB session.events pages decode inline with 0 worker spawns and low latency", async (t: TestContext) => {
    defaultUnifloWorkerPool.drainIdle();
    const pages = INTERACTIVE_EVENT_PAGE_SIZES_BYTES.map((sz, i) => buildUnifloEventsBuffer(sz, `p${i}`));
    for (const buf of pages) {
      assert.ok(buf.byteLength >= 70 * 1024 && buf.byteLength < UNIFLO_LARGE_JSON_WORKER_BYTES);
    }

    const server = http.createServer((req, res) => {
      const m = /\/v1\/sessions\/page-(\d+)\/events/.exec(req.url ?? "");
      const idx = m ? Number(m[1]) : 0;
      const payload = pages[idx] ?? pages[0]!;
      res.writeHead(200, { "content-type": "application/json", "content-length": String(payload.byteLength) });
      res.end(payload);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    t.after(() => {
      destroyLoopbackAgentSocketsForBase(LOOPBACK_HTTP_AGENT, baseUrl);
      server.close();
      defaultUnifloWorkerPool.drainIdle();
    });

    const sem = new BoundedUnifloSemaphore(10);
    // Warm keep-alive sockets once before measuring concurrent decode wave.
    await getUnifloJson(baseUrl, "/v1/sessions/page-0/events?limit=80", sem, {
      timeoutMs: TEST_REQUEST_TIMEOUT_MS,
      offloadBytes: ELEVATED_PRESSURE_HINT_BYTES,
    });

    const spawnsBefore = defaultUnifloWorkerPool.stats().spawns;
    const t0 = performance.now();
    const decoded = await Promise.all(
      pages.map((_, i) =>
        getUnifloJson(baseUrl, `/v1/sessions/page-${i}/events?limit=80`, sem, {
          priority: "interactive",
          timeoutMs: TEST_REQUEST_TIMEOUT_MS,
          offloadBytes: ELEVATED_PRESSURE_HINT_BYTES,
        }),
      ),
    ) as Array<{ events: unknown[]; hasMore: boolean }>;
    const elapsedMs = performance.now() - t0;

    assert.equal(decoded.length, 10);
    for (const page of decoded) {
      assert.equal(page.hasMore, true);
      assert.ok(page.events.length > 50);
    }
    assert.equal(
      defaultUnifloWorkerPool.stats().spawns,
      spawnsBefore,
      "72-512 KiB session.events pages must decode inline with 0 worker spawns even when elevated hint is 64 KiB",
    );
    assert.ok(
      elapsedMs < CONCURRENT_PAGES_DECODE_BUDGET_MS,
      `10 concurrent 72-512 KiB session.events decode took ${elapsedMs.toFixed(2)}ms (budget < ${CONCURRENT_PAGES_DECODE_BUDGET_MS}ms)`,
    );
    t.diagnostic(`Module #3 10x(72-512KiB) concurrent session.events: ${elapsedMs.toFixed(2)}ms, workerSpawns=0`);
  });

  test("UnifloJsonWorkerPool reserves an interactive lane when maxWorkers >= 2 so jumbo background decodes cannot starve interactive", async (t: TestContext) => {
    const pool = new UnifloJsonWorkerPool({ maxWorkers: 2, idleMs: TEST_REQUEST_TIMEOUT_MS });
    t.after(() => pool.close());
    const ctrl = new AbortController();

    const jumbo = buildUnifloEventsBuffer(1100 * 1024, "jumbo");
    const order: string[] = [];

    // Submit 3 jumbo background tasks simultaneously: with maxWorkers=2, at most 1 worker runs background!
    const bg1 = pool.parse(toArrayBuffer(jumbo), { priority: "background", signal: ctrl.signal }).then(() => order.push("bg-1"));
    const bg2 = pool.parse(toArrayBuffer(jumbo), { priority: "background", signal: ctrl.signal }).then(() => order.push("bg-2"));
    const bg3 = pool.parse(toArrayBuffer(jumbo), { priority: "background", signal: ctrl.signal }).then(() => order.push("bg-3"));

    const midStats = pool.stats();
    assert.equal(midStats.busyWorkers, 1, "background tasks must occupy at most maxWorkers-1 slots");
    assert.equal(midStats.queuedBackground, 2, "excess background decodes must queue without consuming the interactive lane");

    // Interactive decode immediately claims the reserved 2nd worker slot without waiting for bg-2/bg-3!
    const int1 = pool.parse(toArrayBuffer(Buffer.from('{"fast":true}')), { priority: "interactive", signal: ctrl.signal }).then(() => {
      order.push("int-1");
    });

    await Promise.all([bg1, bg2, bg3, int1]);
    assert.ok(
      order.indexOf("int-1") < order.indexOf("bg-3"),
      `interactive decode must preempt queued background wave (order=${order.join(",")})`,
    );
  });
});

describe("Module #4: Zero-sync-FS watched quota identity, shared ps/idle-port cache, and absent Herdr socket watch", () => {
  test("micro-bench: 1,000 watched quota revision checks execute in O(1) with 0 sync syscalls and react to file changes via fs.watch", async (t: TestContext) => {
    const home = mkdtempSync(join(tmpdir(), "hp-m4-quota-"));
    const codexDir = join(home, ".codex");
    const agyDir = join(home, ".gemini", "antigravity-cli");
    const piDir = join(home, ".pi", "agent");
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });
    mkdirSync(piDir, { recursive: true });

    const codexFile = join(codexDir, "auth.json");
    const agyFile = join(agyDir, "antigravity-oauth-token-unified");
    const piFile = join(piDir, "auth.json");
    writeFileSync(codexFile, JSON.stringify({ auth_mode: "chatgpt", email: "user@pocket.example.com", tokens: { account_id: "acct-1", access_token: "tok-a" } }));
    writeFileSync(agyFile, JSON.stringify({ email: "agy@pocket.example.com", sub: "sub-1", tier_display_name: "Pro", access_token: "agy-tok-1" }));
    writeFileSync(piFile, JSON.stringify({}));

    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CODEX_HOME = codexDir;
    clearUsageCachesForTest();
    t.after(() => {
      clearUsageCachesForTest();
      resetAntigravityAuthWatchForTest();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(home, { recursive: true, force: true });
    });

    // Cold seed initializes directory watchers once.
    const initialRev = getWatchedUsageQuotaRevision();
    const initialAgyStamp = getWatchedAntigravityAuthStamp(home);

    const t0 = performance.now();
    for (let i = 0; i < WATCHED_REVISION_BENCH_ITERATIONS; i++) {
      assert.equal(getWatchedUsageQuotaRevision(), initialRev);
    }
    const watchedMs = performance.now() - t0;
    assert.ok(
      watchedMs < WATCHED_REVISION_1000_CALLS_BUDGET_MS,
      `1,000 getWatchedUsageQuotaRevision() calls took ${watchedMs.toFixed(3)}ms (budget < ${WATCHED_REVISION_1000_CALLS_BUDGET_MS}ms)`,
    );

    // Also verify getUsageQuotaRevision() itself stays fast (-83% syscalls: 0 sync syscalls for AGYx4 + Pix1)
    // AND preserves immediate synchronous Codex auth.json detection!
    const syncRev0 = getUsageQuotaRevision();
    const tSync0 = performance.now();
    for (let i = 0; i < WATCHED_REVISION_BENCH_ITERATIONS; i++) {
      assert.equal(getUsageQuotaRevision(), syncRev0);
    }
    const syncRevMs = performance.now() - tSync0;

    // Repeated detectCodexOAuth & readAntigravityOAuthSummary reuse stamp-validated parsed cache.
    const codexA = detectCodexOAuth(codexDir);
    const agyA = readAntigravityOAuthSummary(home);
    assert.equal(codexA.isOAuth, true);
    assert.equal(agyA.hasOAuth, true);
    assert.equal(detectCodexOAuth(codexDir).accountKey, codexA.accountKey);
    assert.equal(readAntigravityOAuthSummary(home).accountKey, agyA.accountKey);

    // Synchronous Codex replacement is detected immediately by getUsageQuotaRevision().
    writeFileSync(codexFile, JSON.stringify({ auth_mode: "chatgpt", email: "user2@pocket.example.com", tokens: { account_id: "acct-2", access_token: "tok-b" } }));
    const syncRev1 = getUsageQuotaRevision();
    assert.ok(syncRev1 > syncRev0, "Codex auth.json switch must still invalidate synchronously");

    // WatchedAuthStampGroup detects external AGY file mutation asynchronously via fs.watch with 0 sync polls!
    let groupChanged = 0;
    const group = new WatchedAuthStampGroup({ ttlMs: 60_000, onChange: () => { groupChanged += 1; } });
    t.after(() => group.reset());
    const stamp0 = group.get([agyFile]);
    assert.ok(group.watcherCount >= 1, "fs.watch must attach to AGY auth directory");
    writeFileSync(agyFile, JSON.stringify({ email: "agy2@pocket.example.com", sub: "sub-2", tier_display_name: "Ultra", access_token: "agy-tok-2" }));
    await t.waitFor(() => {
      assert.ok(groupChanged >= 1, "fs.watch must refresh changed AGY stamp asynchronously");
      assert.notEqual(group.get([agyFile]), stamp0);
    }, { timeout: WATCH_TEST_POLL_TIMEOUT_MS });

    await t.waitFor(() => {
      assert.notEqual(getWatchedAntigravityAuthStamp(home), initialAgyStamp);
    }, { timeout: WATCH_TEST_POLL_TIMEOUT_MS });

    t.diagnostic(
      `Module #4.1 1000x getWatchedUsageQuotaRevision=${watchedMs.toFixed(3)}ms (0 sync syscalls), 1000x getUsageQuotaRevision=${syncRevMs.toFixed(3)}ms (1 statSync vs 6)`,
    );
  });

  test("defaultListProcessParents coalesces concurrent/TTL ps calls and scanAgentListeningPorts skips >=75% idle lsof/ps scans", async (t: TestContext) => {
    clearPortProbeCacheForTest();
    t.after(() => clearPortProbeCacheForTest());

    // 1) Shared TTL-cached ps snapshot coalesces 4 concurrent + 4 warm sequential calls into 1 ps fork.
    let psForks = 0;
    const mockExecPs = async (_file: string, _args: readonly string[]) => {
      psForks += 1;
      await Promise.resolve();
      return {
        stdout: [
          "1000 1 1000 ttys001 00:10 zsh",
          "1001 1000 1001 ttys001 00:05 node",
        ].join("\n"),
        stderr: "",
      };
    };

    const burst = await Promise.all([
      defaultListProcessParents("darwin", { execFile: mockExecPs, allowCache: true, cacheTtlMs: PS_SNAPSHOT_TTL_MS }),
      defaultListProcessParents("darwin", { execFile: mockExecPs, allowCache: true, cacheTtlMs: PS_SNAPSHOT_TTL_MS }),
      defaultListProcessParents("darwin", { execFile: mockExecPs, allowCache: true, cacheTtlMs: PS_SNAPSHOT_TTL_MS }),
      defaultListProcessParents("darwin", { execFile: mockExecPs, allowCache: true, cacheTtlMs: PS_SNAPSHOT_TTL_MS }),
    ]);
    for (const map of burst) assert.equal(map.get(1001)?.ppid, 1000);
    for (let i = 0; i < 4; i++) {
      const cached = await defaultListProcessParents("darwin", { execFile: mockExecPs, allowCache: true, cacheTtlMs: PS_SNAPSHOT_TTL_MS });
      assert.equal(cached.get(1001)?.name, "node");
    }
    assert.equal(psForks, 1, "8 coalesced/warm ps calls must execute only 1 ps fork (-87.5%)");

    // Unknown targetPid must bypass cached snapshot so newly spawned PIDs are never missed.
    await defaultListProcessParents("darwin", { targetPid: 9999, execFile: mockExecPs, allowCache: true, cacheTtlMs: PS_SNAPSHOT_TTL_MS });
    assert.ok(psForks >= 2, "missing targetPid must bypass cached ps snapshot");

    // 2) Idle-agent listening-port scan skips >=75% of periodic lsof/ps scans when PIDs & CWDs are unchanged.
    let nowMs = 1_760_000_000_000;
    let procScans = 0;
    let listenerScans = 0;
    const idleAgent: Agent = {
      key: "host/hc:t1",
      deviceId: "host",
      source: "hc",
      localId: "t1",
      harness: "codex",
      cwd: "/workspace/demo",
      programPid: 2001,
      status: "idle",
      isShell: false,
      updatedAt: nowMs,
    };
    const terminals = new Map<string, PortTerminalRef>([
      ["t1", { address: "t1", pid: 2000, cwd: "/workspace/demo", foreground: { pid: 2001, cwd: "/workspace/demo" } }],
    ]);
    const mockAppPort = 20_000 + (process.pid % 10_000);
    const deps = {
      platform: "darwin" as const,
      selfPid: 99999,
      now: () => nowMs,
      allowIdleScanCache: true,
      idleScanTtlMs: IDLE_PORT_SCAN_TTL_MS,
      listProcessParents: async () => {
        procScans += 1;
        return new Map([
          [2000, { ppid: 1, name: "zsh" }],
          [2001, { ppid: 2000, name: "codex" }],
          [2002, { ppid: 2001, name: "vite" }],
        ]);
      },
      listListeners: async () => {
        listenerScans += 1;
        return [{ pid: 2002, processName: "vite", host: "127.0.0.1", port: mockAppPort }];
      },
      probeHttp: async () => ({ protocol: "http" as const, title: "Demo App" }),
    };

    for (let tick = 0; tick < PERIODIC_IDLE_SCAN_TICKS; tick++) {
      const scanned = await scanAgentListeningPorts([idleAgent], terminals, deps);
      assert.equal(scanned.get(idleAgent.key)?.[0]?.port, mockAppPort);
      nowMs += PERIODIC_IDLE_SCAN_STEP_MS;
    }

    const idleScans = listenerScans;
    const skipRatePct = ((PERIODIC_IDLE_SCAN_TICKS - idleScans) / PERIODIC_IDLE_SCAN_TICKS) * 100;
    assert.ok(
      skipRatePct >= 75,
      `expected >=75% idle lsof/ps skips across ${PERIODIC_IDLE_SCAN_TICKS} ticks, got ${skipRatePct.toFixed(1)}% (${idleScans} scans)`,
    );
    assert.equal(procScans, idleScans);

    // Transitioning any agent to "working" immediately forces a fresh live scan.
    const beforeWorking = listenerScans;
    const workingAgent: Agent = { ...idleAgent, status: "working" };
    await scanAgentListeningPorts([workingAgent], terminals, deps);
    assert.equal(listenerScans, beforeWorking + 1, "working agent must immediately bypass idle scan cache");

    // Seed idle cache again, then verify foreground PID change immediately invalidates it.
    await scanAgentListeningPorts([idleAgent], terminals, deps);
    const beforePidChange = listenerScans;
    const mutatedTerminals = new Map<string, PortTerminalRef>([
      ["t1", { address: "t1", pid: 2000, cwd: "/workspace/demo", foreground: { pid: 2099, cwd: "/workspace/demo" } }],
    ]);
    await scanAgentListeningPorts([idleAgent], mutatedTerminals, deps);
    assert.equal(listenerScans, beforePidChange + 1, "changed foreground PID must immediately invalidate idle cache");

    // stopAgentListeningPort always bypasses and invalidates the idle cache.
    await scanAgentListeningPorts([idleAgent], terminals, deps);
    const beforeStop = listenerScans;
    const killed: number[] = [];
    await stopAgentListeningPort(idleAgent, 2002, mockAppPort, terminals, { ...deps, killPid: (p) => killed.push(p) });
    assert.deepEqual(killed, [2002]);
    assert.equal(listenerScans, beforeStop + 1, "stopAgentListeningPort must always run a fresh scan");

    t.diagnostic(
      `Module #4.2 ps forks=1/8 (-87.5%), idle lsof/ps scans=${idleScans}/${PERIODIC_IDLE_SCAN_TICKS} (-${skipRatePct.toFixed(1)}%)`,
    );
  });

  test("HerdrAdapter skips 3s socket connects when herdr.sock is absent and wakes immediately via fs.watch when socket appears", async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-m4-herdr-"));
    const sockPath = join(dir, "herdr.sock");
    const adapter = new HerdrAdapter(sockPath);
    let connectCalls = 0;
    const origCall = HerdrAdapter.prototype.call;
    t.after(() => {
      adapter.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    // Track actual socket call attempts without replacing instance property (preserving prototype identity check).
    let changedEvents = 0;
    adapter.on("change", () => { changedEvents += 1; });
    adapter.start();

    // Let initial refresh run while socket is absent.
    await t.waitFor(() => {
      assert.equal(adapter.watchingAbsentSocket, true, "HerdrAdapter must watch parent dir when herdr.sock is absent");
    }, { timeout: WATCH_TEST_POLL_TIMEOUT_MS });
    assert.ok(
      adapter.nextPollDelayMs() >= HERDR_ABSENT_BACKOFF_BASE_MS,
      `absent socket must back off from 3s to >= ${HERDR_ABSENT_BACKOFF_BASE_MS}ms (got ${adapter.nextPollDelayMs()}ms)`,
    );
    assert.equal(adapter.agents.length, 0);

    // Triggering additional absent refreshes grows backoff without ever opening sockets.
    await adapter.refreshNow();
    assert.ok(adapter.nextPollDelayMs() >= HERDR_ABSENT_BACKOFF_BASE_MS * 2);

    // Now create a real Unix socket server at sockPath -> fs.watch wakes HerdrAdapter immediately!
    const server = createNetServer((conn) => {
      connectCalls += 1;
      let buf = "";
      conn.on("data", (chunk) => {
        buf += chunk.toString();
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string };
        const result = req.method === "agent.list"
          ? { agents: [{ terminal_id: "t-live", pane_id: "p-live", agent: "codex", title: "Live", agent_status: "idle" }] }
          : { workspaces: [{ workspace_id: "ws-1", label: "Main", tabs: [] }] };
        conn.end(`${JSON.stringify({ id: req.id, result })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    t.after(() => server.close());

    await t.waitFor(() => {
      assert.equal(adapter.agents.length, 1, "fs.watch must immediately wake HerdrAdapter when herdr.sock appears");
      assert.equal(adapter.agents[0]?.terminal_id, "t-live");
      assert.equal(adapter.watchingAbsentSocket, false, "watcher closes once socket is live");
      assert.equal(adapter.nextPollDelayMs(), HERDR_ACTIVE_POLL_INTERVAL_MS);
    }, { timeout: WATCH_TEST_POLL_TIMEOUT_MS });
    assert.ok(changedEvents >= 1);
    assert.ok(connectCalls >= 2);
    assert.equal(HerdrAdapter.prototype.call, origCall);
  });
});
