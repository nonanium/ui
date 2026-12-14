import { useCallback, useEffect, useState } from "react";

import { unionRects } from "../geometry.js";
import type { CanvasStore } from "../store.js";
import type { CanvasEdge, CanvasNode, CanvasState, Point } from "../types.js";
import { ROUTE_INPUT, ROUTE_OUTPUT } from "./compile.js";
import type { RouteNodeData } from "./types.js";

export type RoutePreset = {
  id: string;
  name: string;
  createdAt: number;
  // Positions are relative to the preset's top-left corner.
  nodes: CanvasNode<RouteNodeData>[];
  edges: CanvasEdge<unknown>[];
};

const uid = (prefix: string) =>
  `${prefix}-${Math.random().toString(36).slice(2, 9)}`;

// Include rail connections when saving the whole route.
export function createRoutePreset(
  state: CanvasState<RouteNodeData, unknown>,
  name: string,
  ids?: Iterable<string>,
): RoutePreset {
  const keep = ids ? new Set(ids) : null;
  const nodes = state.nodes.filter((n) => !keep || keep.has(n.id));
  const included = new Set(nodes.map((n) => n.id));
  const origin = unionRects(
    nodes.map((n) => ({ ...n.position, width: 0, height: 0 })),
  ) ?? { x: 0, y: 0 };
  return {
    id: uid("preset"),
    name,
    createdAt: Date.now(),
    nodes: nodes.map((n) => ({
      ...n,
      position: { x: n.position.x - origin.x, y: n.position.y - origin.y },
    })),
    edges: state.edges.filter(
      (e) =>
        (included.has(e.source) || (!keep && e.source === ROUTE_INPUT)) &&
        (included.has(e.target) || (!keep && e.target === ROUTE_OUTPUT)) &&
        !(e.source === ROUTE_INPUT && e.target === ROUTE_OUTPUT),
    ),
  };
}

// Adds a copy of the preset with fresh ids at `at`, as one undo step, and selects it.
export function insertRoutePreset(
  store: CanvasStore<RouteNodeData, unknown>,
  preset: RoutePreset,
  at: Point,
) {
  const ids = new Map(preset.nodes.map((n) => [n.id, uid(n.data.part)]));
  const nodes = preset.nodes.map((n) => ({
    ...n,
    id: ids.get(n.id)!,
    position: { x: n.position.x + at.x, y: n.position.y + at.y },
  }));
  const edges = preset.edges.flatMap((e) => {
    const source = e.source === ROUTE_INPUT ? e.source : ids.get(e.source);
    const target = e.target === ROUTE_OUTPUT ? e.target : ids.get(e.target);
    return source && target ? [{ ...e, id: uid("edge"), source, target }] : [];
  });
  const { nodes: current, edges: currentEdges } = store.getState();
  store.setDocument({
    nodes: [...current, ...nodes],
    edges: [...currentEdges, ...edges],
  });
  store.select({ nodes: new Set(ids.values()) });
  return [...ids.values()];
}

// Replaces the whole graph with the preset at its saved positions.
export function loadRoutePreset(
  store: CanvasStore<RouteNodeData, unknown>,
  preset: RoutePreset,
) {
  store.setDocument({ nodes: preset.nodes, edges: preset.edges });
  store.clearSelection();
  requestAnimationFrame(() => store.fitView({ animate: true }));
}

export type RoutePresets = {
  presets: RoutePreset[];
  save: (preset: RoutePreset) => void;
  remove: (id: string) => void;
};

// Presets persisted in localStorage under `storageKey`.
export function useRoutePresets(
  storageKey = "nonanium-route-presets",
): RoutePresets {
  const read = useCallback((): RoutePreset[] => {
    try {
      return JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    } catch {
      return [];
    }
  }, [storageKey]);
  const [presets, setPresets] = useState<RoutePreset[]>(() =>
    typeof localStorage === "undefined" ? [] : read(),
  );

  useEffect(() => {
    const sync = (event: StorageEvent) =>
      event.key === storageKey && setPresets(read());
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [storageKey, read]);

  const write = (next: RoutePreset[]) => {
    setPresets(next);
    localStorage.setItem(storageKey, JSON.stringify(next));
  };

  return {
    presets,
    save: (preset) =>
      write([...presets.filter((p) => p.id !== preset.id), preset]),
    remove: (id) => write(presets.filter((p) => p.id !== id)),
  };
}
