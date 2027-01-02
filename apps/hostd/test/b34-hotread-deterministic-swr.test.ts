import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HotRead } from "../src/hotRead.ts";

describe("b34 HotRead deterministic clock & Windows-safe SWR coalescing", () => {
  test("HotRead.getSwr uses injected clock deterministically without OS timer jitter", async () => {
    let clockMs = 1_000;
    const ttlMs = 50;
    const staleWindowMs = 60_000;
    const cache = new HotRead<string>(ttlMs, { now: () => clockMs });
    let loads = 0;

    // Initial cold load coalesces concurrent callers.
    const [a, b] = await Promise.all([
      cache.getSwr("k1", async () => {
        loads += 1;
        return `v${loads}`;
      }),
      cache.getSwr("k1", async () => {
        loads += 1;
        return `v${loads}`;
      }),
    ]);
    assert.equal(a, "v1");
    assert.equal(b, "v1");
    assert.equal(loads, 1);

    // Advance virtual clock past TTL (zero real setTimeout needed!).
    clockMs += ttlMs + 10;
    let releaseBg!: () => void;
    const bgGate = new Promise<void>((resolve) => {
      releaseBg = resolve;
    });
    const slowLoader = async () => {
      loads += 1;
      await bgGate;
      return `v${loads}`;
    };

    const [s1, s2] = await Promise.all([
      cache.getSwr("k1", slowLoader, { staleMaxAgeMs: staleWindowMs }),
      cache.getSwr("k1", slowLoader, { staleMaxAgeMs: staleWindowMs }),
    ]);
    assert.equal(s1, "v1");
    assert.equal(s2, "v1");
    assert.equal(loads, 2, "concurrent SWR reads must coalesce to 1 background refresh");

    // Complete background refresh -> fresh v2 stays valid until clockMs advances past ttlMs.
    releaseBg();
    await bgGate;
    await Promise.resolve();
    await Promise.resolve();
    clockMs += 10; // strictly < ttlMs even on slow Windows runners
    const fresh = await cache.getSwr("k1", slowLoader, { staleMaxAgeMs: staleWindowMs });
    assert.equal(fresh, "v2");
    assert.equal(loads, 2, "fresh value within TTL must not trigger a third refresh");

    // Explicit drop() forces reload.
    cache.drop("k1");
    const afterDrop = await cache.getSwr("k1", async () => {
      loads += 1;
      return `v${loads}`;
    });
    assert.equal(afterDrop, "v3");
    assert.equal(loads, 3);
  });
});
