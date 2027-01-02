import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AggregatedHostUsage } from "../src/lib/hostUsageStore.ts";
import {
  getMermaidDiagramRenderer,
  registerMermaidDiagramRenderer,
  useMermaidDiagramRenderer,
} from "../src/lib/mermaidRendererRegistry.ts";
import { computeSpacesAutoMaxHeight } from "../src/shell/sidebarViewportFit.ts";

function installTsxLoader() {
  return registerHooks({
    load(url, context, next) {
      if (/\.(css|png|jpg|webp|svg|woff2?)$/.test(url)) {
        return { format: "module", source: "export default '';", shortCircuit: true };
      }
      if (!url.endsWith(".tsx")) return next(url, context);
      const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", source: outputText, shortCircuit: true };
    },
  });
}

describe("v0.3.46-beta.34 Desktop CI regressions", () => {
  test("mermaidRendererRegistry updates RichMarkdown reactively without lib -> components edges", async () => {
    const hooks = installTsxLoader();
    const previous = getMermaidDiagramRenderer();
    try {
      const { RichMarkdown } = await import("../src/lib/markdown.tsx");
      const probeRenderer = ({ code }: { code: string }) =>
        createElement("div", { "data-testid": "custom-mermaid-probe" }, `SVG:${code.trim()}`);

      registerMermaidDiagramRenderer(probeRenderer);
      assert.equal(getMermaidDiagramRenderer(), probeRenderer);

      function HookProbe() {
        const Current = useMermaidDiagramRenderer();
        return Current ? createElement(Current, { code: "graph LR; A-->B" }) : createElement("span", null, "none");
      }

      const hookHtml = renderToStaticMarkup(createElement(HookProbe));
      assert.match(hookHtml, /data-testid="custom-mermaid-probe"/);
      assert.match(hookHtml, /SVG:graph LR; A--&gt;B/);

      const markdownHtml = renderToStaticMarkup(
        createElement(RichMarkdown, { text: "```mermaid\nsequenceDiagram\nA->>B: hi\n```" }),
      );
      assert.match(markdownHtml, /data-testid="custom-mermaid-probe"/);
      assert.match(markdownHtml, /sequenceDiagram/);
    } finally {
      if (previous) registerMermaidDiagramRenderer(previous);
      hooks.deregister();
    }
  });

  test("SpendOverviewPanel hero clarifies API equivalent estimate (折算估值) in both compact and full modes", async () => {
    const hooks = installTsxLoader();
    try {
      const { SpendOverviewPanel } = await import("../src/components/SpendOverviewPanel.tsx");
      const usage: AggregatedHostUsage = {
        window: "7d",
        available: true,
        anyLoaded: true,
        loading: false,
        updatedAt: 1_767_312_000_000,
        total: {
          key: "total",
          label: "total",
          sessions: 4,
          steps: 18,
          prompts: 12,
          input: 450_000,
          output: 150_000,
          cacheRead: 550_000,
          cacheWrite: 100_000,
          costUsd: 12.5,
        },
        byDay: [
          {
            key: "2027-01-02",
            label: "2027-01-02",
            sessions: 4,
            steps: 18,
            prompts: 12,
            input: 450_000,
            output: 150_000,
            cacheRead: 550_000,
            cacheWrite: 100_000,
            costUsd: 12.5,
          },
        ],
        byProject: [],
        byHarness: [],
        byModel: [],
      };

      for (const compact of [true, false]) {
        const html = renderToStaticMarkup(
          createElement(SpendOverviewPanel, {
            usage,
            window: "7d",
            onWindowChange: () => {},
            compact,
          }),
        );
        assert.match(html, /spend-hero-meta/);
        assert.match(html, /折算估值/);
        assert.match(html, /\$12\.5/);
      }
    } finally {
      hooks.deregister();
    }
  });

  test("computeSpacesAutoMaxHeight expands snapped height when sidebar viewport grows", () => {
    const rowStepPx = 30;
    const itemBottoms = Array.from({ length: 12 }, (_, idx) => (idx + 1) * rowStepPx);
    const compactCap = computeSpacesAutoMaxHeight({
      availableHeight: 492,
      headerHeight: 28,
      itemBottoms,
      paddingBottom: 6,
      maxRatio: 0.36,
      minHeight: 84,
    });
    const tallCap = computeSpacesAutoMaxHeight({
      availableHeight: 672,
      headerHeight: 28,
      itemBottoms,
      paddingBottom: 6,
      maxRatio: 0.36,
      minHeight: 84,
    });
    assert.ok(compactCap !== null && tallCap !== null);
    assert.ok(tallCap > compactCap, `expected taller viewport cap (${tallCap}) > compact cap (${compactCap})`);
  });
});
