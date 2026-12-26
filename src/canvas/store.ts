import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";

import {
  clamp,
  nodeRect,
  screenToWorld,
  unionRects,
  zoomAround,
} from "./geometry.js";
import type {
  CanvasConnection,
  CanvasDocument,
  CanvasEdge,
  CanvasEdgeDrop,
  CanvasNode,
  CanvasRails,
  CanvasSelection,
  CanvasState,
  DraggedEdge,
  MeasuredNode,
  PendingConnection,
  Point,
  Rect,
  Viewport,
} from "./types.js";

export type CanvasOptions<N = unknown, E = unknown> = {
  nodes?: CanvasNode<N>[];
  edges?: CanvasEdge<E>[];
  viewport?: Viewport;
  // Left/right canvas edges usable as graph-level input and output ports.
  rails?: CanvasRails;
  minZoom?: number;
  maxZoom?: number;
  historyLimit?: number;
  // Defaults to rejecting self-loops and duplicate edges.
  isValidConnection?: (
    connection: CanvasConnection,
    state: CanvasState<N, E>,
  ) => boolean;
  // Return null to reject the connection.
  createEdge?: (connection: CanvasConnection) => CanvasEdge<E> | null;
  // Reject a proposed edit before applying it or advancing history.
  onBeforeChange?: (document: CanvasDocument<N, E>) => boolean;
  // Lets edges be dragged onto ports, onto nodes or off the canvas. The app applies the drop.
  onEdgeDrop?: (edge: CanvasEdge<E>, drop: CanvasEdgeDrop) => void;
  isEdgeDraggable?: (edge: CanvasEdge<E>) => boolean;
  // Return false to reject a drop that would otherwise be possible.
  isValidEdgeDrop?: (edge: CanvasEdge<E>, drop: CanvasEdgeDrop) => boolean;
  onSelectionChange?: (selection: CanvasSelection) => void;
  onChange?: (document: CanvasDocument<N, E>) => void;
};

type Mutation = { history?: boolean };
type Updater<T> = T | ((previous: T) => T);

const emptySelection: CanvasSelection = { nodes: new Set(), edges: new Set() };
const reducedMotion = () =>
  typeof matchMedia === "function" &&
  matchMedia("(prefers-reduced-motion: reduce)").matches;

const sameIds = (
  a: readonly { id: string }[],
  b: readonly { id: string }[],
) => {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i].id !== b[i].id) return false;
  return true;
};

export class CanvasStore<N = unknown, E = unknown> {
  options: CanvasOptions<N, E>;
  container: HTMLElement | null = null;

  private state: CanvasState<N, E>;
  private listeners = new Set<() => void>();
  private past: CanvasDocument<N, E>[] = [];
  private future: CanvasDocument<N, E>[] = [];
  private frame = 0;
  private checkedSelection?: CanvasSelection;
  private attached?: CanvasDocument<N, E> & {
    leftRail?: string;
    rightRail?: string;
  };

  constructor(options: CanvasOptions<N, E> = {}) {
    this.options = options;
    this.state = {
      nodes: options.nodes ?? [],
      edges: options.edges ?? [],
      viewport: options.viewport ?? { x: 0, y: 0, zoom: 1 },
      size: { width: 0, height: 0 },
      selection: emptySelection,
      measured: Object.create(null),
      marquee: null,
      connection: null,
      edgeDrag: null,
      dragging: new Set(),
      canUndo: false,
      canRedo: false,
    };
  }

  getState = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private set(patch: Partial<CanvasState<N, E>>) {
    const previous = this.state;
    this.state = {
      ...previous,
      ...patch,
      canUndo: this.past.length > 0,
      canRedo: this.future.length > 0,
    };
    if (
      previous.nodes !== this.state.nodes ||
      previous.edges !== this.state.edges
    ) {
      this.options.onChange?.({
        nodes: this.state.nodes,
        edges: this.state.edges,
      });
    }
    if (previous.selection !== this.state.selection)
      this.options.onSelectionChange?.(this.state.selection);
    for (const listener of this.listeners) listener();
  }

  private checkpoint() {
    this.past.push({ nodes: this.state.nodes, edges: this.state.edges });
    const limit = this.options.historyLimit ?? 100;
    if (this.past.length > limit) this.past.splice(0, this.past.length - limit);
    this.future = [];
  }

  // Snapshot the document so the next change can be undone in one step.
  commit() {
    this.checkpoint();
    this.set({});
  }

  undo() {
    const previous = this.past.at(-1);
    if (!previous || this.options.onBeforeChange?.(previous) === false) return;
    this.past.pop();
    this.future.push({ nodes: this.state.nodes, edges: this.state.edges });
    this.restore(previous);
  }

  redo() {
    const next = this.future.at(-1);
    if (!next || this.options.onBeforeChange?.(next) === false) return;
    this.future.pop();
    this.past.push({ nodes: this.state.nodes, edges: this.state.edges });
    this.restore(next);
  }

  private restore(document: CanvasDocument<N, E>) {
    const { selection } = this.state;
    // Only a selection already pruned against the same ids is safe to reuse.
    const keep = this.checkedSelection === selection;
    const prune = (
      ids: ReadonlySet<string>,
      items: readonly { id: string }[],
      previous: readonly { id: string }[],
    ) => {
      if (!ids.size || (keep && sameIds(items, previous))) return ids;
      const available = new Set(items.map(({ id }) => id));
      const remaining = [...ids].filter((id) => available.has(id));
      return remaining.length === ids.size ? ids : new Set(remaining);
    };
    const nodes = prune(selection.nodes, document.nodes, this.state.nodes);
    const edges = prune(selection.edges, document.edges, this.state.edges);
    this.checkedSelection =
      nodes === selection.nodes && edges === selection.edges
        ? selection
        : { nodes, edges };
    this.set({ ...document, selection: this.checkedSelection });
  }

  setDocument(document: Partial<CanvasDocument<N, E>>, mutation?: Mutation) {
    this.applyDocument(document, mutation);
  }

  private applyDocument(
    document: Partial<CanvasDocument<N, E>>,
    { history = true }: Mutation = {},
  ) {
    const nodes = document.nodes ?? this.state.nodes;
    let edges = document.edges ?? this.state.edges;
    // Attachment depends on both document nodes and the current rails.
    const checked = this.attached;
    const leftRail = this.options.rails?.left?.id;
    const rightRail = this.options.rails?.right?.id;
    if (
      document.nodes &&
      edges.length &&
      !(
        checked?.edges === edges &&
        checked.leftRail === leftRail &&
        checked.rightRail === rightRail &&
        sameIds(nodes, checked.nodes)
      )
    ) {
      const ids = new Set([...nodes.map((node) => node.id), ...this.railIds()]);
      const attached = (edge: CanvasEdge<E>) =>
        ids.has(edge.source) && ids.has(edge.target);
      if (!edges.every(attached)) edges = edges.filter(attached);
      this.attached = { nodes, edges, leftRail, rightRail };
    }
    const next = { nodes, edges };
    if (this.options.onBeforeChange?.(next) === false) return false;
    if (history) this.checkpoint();
    this.restore(next);
    return true;
  }

  setNodes(nodes: Updater<CanvasNode<N>[]>, mutation?: Mutation) {
    this.setDocument(
      { nodes: typeof nodes === "function" ? nodes(this.state.nodes) : nodes },
      mutation,
    );
  }

  setEdges(edges: Updater<CanvasEdge<E>[]>, mutation?: Mutation) {
    this.setDocument(
      { edges: typeof edges === "function" ? edges(this.state.edges) : edges },
      mutation,
    );
  }

  addNodes(nodes: CanvasNode<N>[], mutation?: Mutation) {
    this.setNodes((current) => [...current, ...nodes], mutation);
  }

  updateNode(id: string, update: Updater<CanvasNode<N>>, mutation?: Mutation) {
    this.setNodes(
      (nodes) =>
        nodes.map((node) =>
          node.id !== id
            ? node
            : typeof update === "function"
              ? update(node)
              : update,
        ),
      mutation,
    );
  }

  addEdges(edges: CanvasEdge<E>[], mutation?: Mutation) {
    this.setEdges((current) => [...current, ...edges], mutation);
  }

  // Removes nodes with their attached edges.
  remove(
    {
      nodes = [],
      edges = [],
    }: { nodes?: Iterable<string>; edges?: Iterable<string> },
    mutation?: Mutation,
  ) {
    const nodeIds = new Set(nodes);
    const edgeIds = new Set(edges);
    if (nodeIds.size === 0 && edgeIds.size === 0) return;
    this.setDocument(
      {
        nodes: nodeIds.size
          ? this.state.nodes.filter((n) => !nodeIds.has(n.id))
          : undefined,
        edges: edgeIds.size
          ? this.state.edges.filter((e) => !edgeIds.has(e.id))
          : undefined,
      },
      mutation,
    );
  }

  deleteSelection() {
    this.remove(this.state.selection);
  }

  moveNodes(
    origins: ReadonlyMap<string, Point>,
    delta: Point,
    { history = false }: Mutation = {},
  ) {
    let changed = false;
    const nodes = this.state.nodes.map((node) => {
      const origin = origins.get(node.id);
      if (!origin) return node;
      const position = { x: origin.x + delta.x, y: origin.y + delta.y };
      if (position.x === node.position.x && position.y === node.position.y)
        return node;
      changed = true;
      return { ...node, position };
    });
    if (!changed) return false;
    if (
      this.options.onBeforeChange?.({ nodes, edges: this.state.edges }) ===
      false
    )
      return false;
    if (history) this.checkpoint();
    this.set({ nodes });
    return true;
  }

  railIds() {
    const { left, right } = this.options.rails ?? {};
    return [left?.id, right?.id].filter((id): id is string => !!id);
  }

  isValidConnection(connection: CanvasConnection) {
    const ids = new Set([
      ...this.state.nodes.map((n) => n.id),
      ...this.railIds(),
    ]);
    if (!ids.has(connection.source) || !ids.has(connection.target))
      return false;
    const { left, right } = this.options.rails ?? {};
    if (
      connection.target === left?.id ||
      connection.source === right?.id ||
      (connection.source === left?.id && connection.target === right?.id)
    )
      return false;
    if (this.options.isValidConnection)
      return this.options.isValidConnection(connection, this.state);
    if (connection.source === connection.target) return false;
    return !this.state.edges.some(
      (e) =>
        e.source === connection.source &&
        e.target === connection.target &&
        e.sourcePort === connection.sourcePort &&
        e.targetPort === connection.targetPort,
    );
  }

  isValidEdgeDrop(edge: CanvasEdge<E>, drop: CanvasEdgeDrop) {
    if (drop.type === "insert") {
      if (drop.node === edge.source || drop.node === edge.target) return false;
    } else if (drop.type === "reconnect") {
      const { end, node, port } = drop;
      if (edge[end] === node && edge[`${end}Port`] === port) return false;
      const connection = {
        source: edge.source,
        sourcePort: edge.sourcePort,
        target: edge.target,
        targetPort: edge.targetPort,
        [end]: node,
        [`${end}Port`]: port,
      };
      if (!this.isValidConnection(connection)) return false;
    }
    return this.options.isValidEdgeDrop?.(edge, drop) !== false;
  }

  connect(connection: CanvasConnection) {
    if (!this.isValidConnection(connection)) return null;
    const { edges } = this.state;
    let edge: CanvasEdge<E> | null;
    if (this.options.createEdge) {
      edge = this.options.createEdge(connection);
      if (!edge) return null;
      const { id } = edge;
      if (edges.some((existing) => existing.id === id)) return null;
    } else {
      const base = JSON.stringify([
        connection.source,
        connection.sourcePort,
        connection.target,
        connection.targetPort,
      ]);
      const ids = new Set(edges.map(({ id }) => id));
      let id = base;
      for (let suffix = 1; ids.has(id); suffix++) id = `${base}:${suffix}`;
      edge = { ...connection, id };
    }
    return this.applyDocument({ edges: [...edges, edge] }) ? edge : null;
  }

  select(
    selection: Partial<CanvasSelection>,
    mode: "replace" | "add" | "toggle" = "replace",
  ) {
    const current = this.state.selection;
    const combine = (
      base: ReadonlySet<string>,
      ids: ReadonlySet<string> = new Set(),
    ) => {
      const next = mode === "replace" ? new Set(ids) : new Set(base);
      if (mode !== "replace") {
        for (const id of ids) {
          if (mode === "toggle" && next.has(id)) next.delete(id);
          else next.add(id);
        }
      }
      return next.size === base.size && [...next].every((id) => base.has(id))
        ? base
        : next;
    };
    const nodes = combine(current.nodes, selection.nodes);
    const edges = combine(current.edges, selection.edges);
    if (nodes !== current.nodes || edges !== current.edges)
      this.set({ selection: { nodes, edges } });
  }

  clearSelection() {
    const { nodes, edges } = this.state.selection;
    if (nodes.size || edges.size) this.set({ selection: emptySelection });
  }

  selectAll() {
    this.select({
      nodes: new Set(this.state.nodes.map((n) => n.id)),
      edges: new Set(this.state.edges.map((e) => e.id)),
    });
  }

  nodeRects(ids?: ReadonlySet<string>): Map<string, Rect> {
    const rects = new Map<string, Rect>();
    for (const node of this.state.nodes) {
      if (!ids || ids.has(node.id))
        rects.set(node.id, nodeRect(node, this.state.measured[node.id]));
    }
    return rects;
  }

  screenToWorld(point: Point) {
    return screenToWorld(point, this.state.viewport);
  }

  clampZoom(zoom: number) {
    return clamp(zoom, this.options.minZoom ?? 0.1, this.options.maxZoom ?? 4);
  }

  setViewport(
    viewport: Updater<Viewport>,
    { animate = false }: { animate?: boolean } = {},
  ) {
    const target =
      typeof viewport === "function" ? viewport(this.state.viewport) : viewport;
    const next = { ...target, zoom: this.clampZoom(target.zoom) };
    cancelAnimationFrame(this.frame);
    if (!animate || reducedMotion()) return this.set({ viewport: next });

    const from = this.state.viewport;
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / 220);
      const k = 1 - (1 - t) ** 3;
      this.set({
        viewport: {
          x: from.x + (next.x - from.x) * k,
          y: from.y + (next.y - from.y) * k,
          zoom: from.zoom + (next.zoom - from.zoom) * k,
        },
      });
      if (t < 1) this.frame = requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }

  zoomBy(factor: number, around?: Point, options?: { animate?: boolean }) {
    this.zoomTo(this.state.viewport.zoom * factor, around, options);
  }

  zoomTo(zoom: number, around?: Point, options?: { animate?: boolean }) {
    const { width, height } = this.state.size;
    const point = around ?? { x: width / 2, y: height / 2 };
    this.setViewport(
      zoomAround(this.state.viewport, this.clampZoom(zoom), point),
      options,
    );
  }

  centerOn(point: Point, options?: { animate?: boolean; zoom?: number }) {
    const zoom = this.clampZoom(options?.zoom ?? this.state.viewport.zoom);
    const { width, height } = this.state.size;
    this.setViewport(
      { zoom, x: width / 2 - point.x * zoom, y: height / 2 - point.y * zoom },
      options,
    );
  }

  fitView({
    padding = 48,
    maxZoom = 1,
    animate = false,
    nodes,
  }: {
    padding?: number;
    maxZoom?: number;
    animate?: boolean;
    nodes?: Iterable<string>;
  } = {}) {
    const bounds = unionRects([
      ...this.nodeRects(nodes ? new Set(nodes) : undefined).values(),
    ]);
    const { width, height } = this.state.size;
    if (!bounds || !width || !height) return;
    const zoom = this.clampZoom(
      Math.min(
        maxZoom,
        (width - padding * 2) / (bounds.width || 1),
        (height - padding * 2) / (bounds.height || 1),
      ),
    );
    this.centerOn(
      { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
      { zoom, animate },
    );
  }

  setSize(size: { width: number; height: number }) {
    const current = this.state.size;
    if (current.width !== size.width || current.height !== size.height)
      this.set({ size });
  }

  setMeasured(id: string, measured: MeasuredNode | null) {
    const current = this.state.measured[id];
    if (
      measured &&
      current &&
      JSON.stringify(current) === JSON.stringify(measured)
    )
      return;
    if (!measured && !current) return;
    const next: Record<string, MeasuredNode> = Object.assign(
      Object.create(null),
      this.state.measured,
    );
    if (measured) next[id] = measured;
    else delete next[id];
    this.set({ measured: next });
  }

  setMarquee(marquee: Rect | null) {
    this.set({ marquee });
  }

  setDragging(ids: Iterable<string>) {
    const dragging = new Set(ids);
    if (dragging.size || this.state.dragging.size) this.set({ dragging });
  }

  setConnection(connection: PendingConnection | null) {
    this.set({ connection });
  }

  setEdgeDrag(edgeDrag: DraggedEdge | null) {
    if (edgeDrag || this.state.edgeDrag) this.set({ edgeDrag });
  }
}

export function useCanvas<N = unknown, E = unknown>(
  options: CanvasOptions<N, E> = {},
) {
  const [store] = useState(() => new CanvasStore<N, E>(options));
  useLayoutEffect(() => {
    store.options = options;
  });
  return store;
}

// Only re-render when crossing the detail threshold, not on every zoom frame.
export function useCanvasDetail(minZoom: number) {
  return useCanvasSelector((state) => state.viewport.zoom >= minZoom);
}

export const CanvasContext = createContext<CanvasStore<any, any> | null>(null);

export function useCanvasStore<N = unknown, E = unknown>(): CanvasStore<N, E> {
  const store = useContext(CanvasContext);
  if (!store) throw new Error("useCanvasStore must be used inside <Canvas>");
  return store;
}

// Selectors must return existing references or primitives, not new objects.
export function useCanvasSelector<T, N = unknown, E = unknown>(
  selector: (state: CanvasState<N, E>) => T,
  store?: CanvasStore<N, E>,
): T {
  const context = useContext(CanvasContext) as CanvasStore<N, E> | null;
  const target = store ?? context;
  if (!target)
    throw new Error(
      "useCanvasSelector needs a store or a surrounding <Canvas>",
    );
  return useSyncExternalStore(
    target.subscribe,
    () => selector(target.getState()),
    () => selector(target.getState()),
  );
}
