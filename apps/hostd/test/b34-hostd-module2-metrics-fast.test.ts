import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  HOST_METRICS_CACHE_MS,
  HOST_METRICS_SLOW_TIER_TTL_MS,
  HOST_METRICS_SWAP_TTL_MS,
  HostMetricsSampler,
  parseMacPmsetThermal,
  type MetricsSources,
} from "../src/hostMetrics.ts";

const MiB = 1024 * 1024;
const core = (user: number, idle: number) => ({
  model: "Apple Silicon",
  speed: 3200,
  times: { user, idle, sys: 0, nice: 0, irq: 0 },
});

describe("Hostd Module #2: HostMetricsSampler zero-stall warm telemetry", () => {
  test("parseMacPmsetThermal parses native pmset -g therm outputs and returns undefined for unrelated strings", () => {
    assert.equal(
      parseMacPmsetThermal(
        "Note: No thermal warning level has been recorded\nNote: No performance warning level has been recorded\n",
      ),
      "nominal",
    );
    assert.equal(parseMacPmsetThermal("CPU_Speed_Limit = 100\nCPU_Scheduler_Limit = 100"), "nominal");
    assert.equal(parseMacPmsetThermal("CPU_Speed_Limit = 85\nThermal_Level = 0"), "fair");
    assert.equal(parseMacPmsetThermal("CPU_Speed_Limit = 60"), "serious");
    assert.equal(parseMacPmsetThermal("CPU_Speed_Limit = 35"), "critical");
    assert.equal(parseMacPmsetThermal("Thermal_Level = 1"), "fair");
    assert.equal(parseMacPmsetThermal("Thermal_Level = 2"), "serious");
    assert.equal(parseMacPmsetThermal("Thermal_Level = 3"), "critical");
    assert.equal(parseMacPmsetThermal(" -InternalBattery-0\t82%; charging"), undefined);
    assert.equal(parseMacPmsetThermal(""), undefined);
  });

  test("macOS skips nvidia-smi & osascript, uses rolling os.cpus() baseline (0ms warm wait), and slashes warm spawns by >=70%", async (t) => {
    let clock = 1_000;
    t.mock.method(performance, "now", () => clock);

    let cpuTick = 0;
    let waitCalls = 0;
    let diskCalls = 0;
    const spawned: string[] = [];

    const overrides: Partial<MetricsSources> = {
      platform: "darwin",
      home: "/workspace/demo",
      cpus: () => {
        cpuTick += 1;
        return [core(100 + cpuTick * 30, 100 + cpuTick * 70)];
      },
      loadavg: () => [1.5, 1.4, 1.2],
      uptime: () => 50_000,
      totalmem: () => 64 * MiB,
      freemem: () => 12 * MiB,
      wait: async () => {
        waitCalls += 1;
      },
      disk: async (p) => {
        diskCalls += 1;
        return { device: p === "/" ? "root" : "home", bsize: 4096, blocks: 1000, bfree: 400, bavail: 380 };
      },
      run: async (cmd, args) => {
        spawned.push(`${cmd} ${args.join(" ")}`.trim());
        if (cmd.endsWith("vm_stat")) {
          return "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 512.\nPages inactive: 512.\n";
        }
        if (cmd.endsWith("sysctl")) return "total = 4096.00M  used = 1.00G  free = 3096.00M  (encrypted)";
        if (cmd.endsWith("pmset") && args.includes("batt")) return " -InternalBattery-0\t88%; AC attached";
        if (cmd.endsWith("pmset") && args.includes("therm")) {
          return "Note: No thermal warning level has been recorded\n";
        }
        throw new Error(`unexpected command: ${cmd}`);
      },
    };

    const sampler = new HostMetricsSampler(overrides);

    // 1) Cold sample: populates rolling CPU baseline + slow-tier caches (0 nvidia-smi, 0 osascript).
    const cold = await sampler.read([]);
    assert.equal(cold.cpu.usagePct, 30);
    assert.equal(cold.memory.availableBytes, 16 * MiB);
    assert.equal(cold.memory.swapTotalBytes, 4096 * MiB);
    assert.equal(cold.memory.swapUsedBytes, 1024 * MiB);
    assert.equal(cold.batteryPct, 88);
    assert.equal(cold.thermalState, "nominal");
    assert.deepEqual(cold.gpus, []);
    assert.equal(cold.disks.length, 2);
    assert.equal(waitCalls, 1, "cold sample performs one baseline CPU wait");
    assert.equal(
      spawned.some((s) => s.includes("nvidia-smi")),
      false,
      "macOS must never spawn nvidia-smi",
    );
    assert.equal(
      spawned.some((s) => s.includes("osascript")),
      false,
      "macOS must use native pmset -g therm without spawning osascript",
    );

    // 2) Warm sample after 1s cache expiry (2s later): 0ms wait, 0 disk probes, only 1 fast fork (vm_stat) = -83% spawns vs legacy 6!
    const spawnsBeforeWarm = spawned.length;
    const waitsBeforeWarm = waitCalls;
    const disksBeforeWarm = diskCalls;
    clock += HOST_METRICS_CACHE_MS + 1_000;

    const warmStart = Date.now();
    const warm = await sampler.read([]);
    const warmElapsedMs = Date.now() - warmStart;

    const warmSpawns = spawned.length - spawnsBeforeWarm;
    assert.equal(waitCalls - waitsBeforeWarm, 0, "warm sample must use rolling CPU baseline with 0ms wait");
    assert.equal(diskCalls - disksBeforeWarm, 0, "warm sample must reuse slow-tier disk cache");
    assert.equal(warmSpawns, 1, `warm sample must spawn only vm_stat (got ${warmSpawns}: ${spawned.slice(spawnsBeforeWarm).join(", ")})`);
    assert.ok(warmElapsedMs < 8, `warm synthetic sample must be < 8ms, got ${warmElapsedMs}ms`);
    assert.equal(warm.cpu.usagePct, 30, "rolling CPU delta must preserve exact CPU percentage");
    assert.equal(warm.memory.swapTotalBytes, 4096 * MiB, "warm sample must preserve cached swap");
    assert.equal(warm.batteryPct, 88, "warm sample must preserve cached battery");
    assert.equal(warm.thermalState, "nominal", "warm sample must preserve cached thermal state");
    assert.equal(warm.disks.length, 2, "warm sample must preserve cached disks");

    // 3) After swap TTL (5s) but before slow tier TTL (12s): refreshes vm_stat + sysctl only (still 0 batt/therm/disk/wait).
    const spawnsBeforeMid = spawned.length;
    clock += HOST_METRICS_SWAP_TTL_MS;
    await sampler.read([]);
    assert.equal(spawned.length - spawnsBeforeMid, 2, "mid-tier tick refreshes vm_stat + sysctl only");
    assert.equal(waitCalls - waitsBeforeWarm, 0);
    assert.equal(diskCalls - disksBeforeWarm, 0);

    // 4) After slow tier TTL (12s): refreshes disks + batt + pmset therm cleanly (still 0 osascript / 0 nvidia-smi).
    const disksBeforeSlow = diskCalls;
    clock += HOST_METRICS_SLOW_TIER_TTL_MS;
    const refreshed = await sampler.read([]);
    assert.ok(diskCalls > disksBeforeSlow, "expired slow tier must re-probe disks");
    assert.equal(refreshed.thermalState, "nominal");
    assert.equal(spawned.some((s) => s.includes("osascript") || s.includes("nvidia-smi")), false);
  });

  test("micro-benchmark: real warm HostMetricsSampler reads stay fast without 200ms CPU sleep", async (t) => {
    // Run against real OS syscalls on this host while advancing performance.now() past the 1s cache window
    // so every warm iteration executes real warm collection (rolling os.cpus() + vm_stat / /proc/meminfo).
    const realNow = performance.now.bind(performance);
    let offsetMs = 0;
    t.mock.method(performance, "now", () => realNow() + offsetMs);

    const sampler = new HostMetricsSampler();
    const cold = await sampler.read([]);
    assert.ok(cold.cpu.cores >= 1 && cold.memory.totalBytes > 0);

    const warmDurationsMs: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      offsetMs += HOST_METRICS_CACHE_MS + 500;
      const t0 = realNow();
      const snap = await sampler.read([]);
      warmDurationsMs.push(realNow() - t0);
      assert.ok(snap.memory.totalBytes > 0);
      assert.ok(snap.disks.length >= 1);
    }
    const sorted = [...warmDurationsMs].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length * 0.5)]!;
    const p95 = sorted[sorted.length - 1]!;
    t.diagnostic(
      `HostMetricsSampler warm real-OS (${process.platform}): p50=${p50.toFixed(2)}ms, p95=${p95.toFixed(2)}ms, samples=[${warmDurationsMs.map((d) => d.toFixed(2)).join(", ")}]`,
    );
    // Warm real-OS sample has 0ms sleep (before: >= 200ms mandatory sleep + osascript 46ms = 250-1792ms).
    assert.ok(p50 < 40, `real-OS warm p50 should stay well below 200ms legacy sleep floor (got ${p50.toFixed(2)}ms)`);
  });
});
