import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createStore, isSnapshotShallowEqual } from "../src/lib/store.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..", "..");

function walkTsFiles(rootDir: string): string[] {
  const out: string[] = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "dist" || entry === "test" || entry === "tests") continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) stack.push(full);
      else if (/\.(?:ts|tsx)$/.test(entry) && !entry.endsWith(".d.ts")) out.push(full);
    }
  }
  return out.sort();
}

describe("P0 React #185 Shift-Left Guard: createStore.use() snapshot stability & zero inline fallback allocations", () => {
  test("isSnapshotShallowEqual stabilizes empty/derived arrays & plain objects while keeping distinct values and Maps/Sets unmerged", () => {
    assert.equal(isSnapshotShallowEqual([], []), true);
    assert.equal(isSnapshotShallowEqual([1, "a"], [1, "a"]), true);
    assert.equal(isSnapshotShallowEqual([1, "a"], [1, "b"]), false);
    assert.equal(isSnapshotShallowEqual({}, {}), true);
    assert.equal(isSnapshotShallowEqual({ a: 1, b: "x" }, { a: 1, b: "x" }), true);
    assert.equal(isSnapshotShallowEqual({ a: 1 }, { a: 2 }), false);
    assert.equal(isSnapshotShallowEqual(new Map(), new Map()), false, "non-plain Map instances must use reference identity");
    assert.equal(isSnapshotShallowEqual(new Set(), new Set()), false, "non-plain Set instances must use reference identity");
  });

  test("createStore.use() handles inline [] / ?? [] / .filter() / prop flips without throwing React #185", () => {
    const demoStore = createStore<{ items: string[]; byHost: Record<string, string[]>; count: number }>({
      items: ["alpha", "beta"],
      byHost: {},
      count: 0,
    });

    function Probe({ isMain, hostId }: { isMain: boolean; hostId: string }) {
      const items = demoStore.use((s) => (isMain ? s.items : []));
      const windows = demoStore.use((s) => s.byHost[hostId] ?? []);
      const filtered = demoStore.use((s) => s.items.filter((x) => x.startsWith("a")));
      const summary = demoStore.use((s) => ({ count: s.count, hasMain: isMain && s.items.length > 0 }));
      return React.createElement(
        "div",
        { "data-count": String(summary.count), "data-main": String(summary.hasMain) },
        `${items.join(",")}|${windows.join(",")}|${filtered.join(",")}`,
      );
    }

    // Non-main + missing hostId (exact crash triggers of AssistantPhoneJournalTab & PortalViewerModal)
    const htmlNonMain = renderToStaticMarkup(React.createElement(Probe, { isMain: false, hostId: "h-empty" }));
    assert.ok(htmlNonMain.includes("||alpha"), `unexpected non-main output: ${htmlNonMain}`);

    // Flip isMain true -> false -> true without mutating store state
    const htmlMain = renderToStaticMarkup(React.createElement(Probe, { isMain: true, hostId: "h-empty" }));
    assert.ok(htmlMain.includes("alpha,beta||alpha"), `unexpected main output: ${htmlMain}`);

    demoStore.set({ byHost: { "h-empty": ["win-1"] }, count: 1 });
    const htmlUpdated = renderToStaticMarkup(React.createElement(Probe, { isMain: false, hostId: "h-empty" }));
    assert.ok(htmlUpdated.includes("|win-1|alpha"), `unexpected updated output: ${htmlUpdated}`);
    assert.ok(htmlUpdated.includes('data-count="1"'));
  });

  test("Static ratchet: zero inline [] or {} fallback literals inside store .use(...) selectors in desktop & mobile src", () => {
    const INLINE_FALLBACK_RE = /\b[A-Za-z0-9_$]*[Ss]tore\.use\s*\([^)]*(?:\?\?|:)\s*(?:\[\s*\]|\{\s*\})\s*\)/g;
    const violations: string[] = [];
    for (const root of [join(REPO_ROOT, "apps/desktop/src"), join(REPO_ROOT, "apps/mobile/src")]) {
      for (const file of walkTsFiles(root)) {
        const src = readFileSync(file, "utf8");
        const lines = src.split(/\r?\n/);
        lines.forEach((line, idx) => {
          INLINE_FALLBACK_RE.lastIndex = 0;
          if (INLINE_FALLBACK_RE.test(line)) {
            violations.push(`${file.slice(REPO_ROOT.length + 1)}:${idx + 1}: ${line.trim()}`);
          }
        });
      }
    }
    assert.deepEqual(
      violations,
      [],
      `Found inline [] / {} fallback inside store.use(...) selector (causes React error #185):\n${violations.join("\n")}`,
    );
  });
});
