import { useSyncExternalStore, type ComponentType } from "react";

export type MermaidRendererComponent = ComponentType<{ code: string; streaming?: boolean }>;

let registeredMermaidRenderer: MermaidRendererComponent | null = null;
const listeners = new Set<() => void>();

/** Registers the UI-layer Mermaid diagram component without introducing a `lib/ -> components/` edge. */
export function registerMermaidDiagramRenderer(renderer: MermaidRendererComponent): void {
  if (registeredMermaidRenderer === renderer) return;
  registeredMermaidRenderer = renderer;
  for (const fn of listeners) fn();
}

export function getMermaidDiagramRenderer(): MermaidRendererComponent | null {
  return registeredMermaidRenderer;
}

export function useMermaidDiagramRenderer(): MermaidRendererComponent | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    getMermaidDiagramRenderer,
    getMermaidDiagramRenderer,
  );
}
