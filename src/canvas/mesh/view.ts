import type { CanvasStore } from "../store.js";
import type { CanvasEdge, CanvasNode, Point, Viewport } from "../types.js";
import { drawGlow, drawRadar, MeshArtwork } from "./art.js";
import { detectMeshCommunities } from "./communities.js";
import type { MeshEngine } from "./engine.js";
import {
  meshHash,
  meshRadius,
  meshRanking,
  meshSimilarity,
  meshWeight,
  type MeshEdgeData,
  type MeshLayout,
} from "./simulation.js";

export type MeshNodeData = {
  label: string;
  // Given grouping: overview bubbles when communities are off, and names detected communities.
  group?: string;
  // Colour category; defaults to the group.
  category?: string;
  pinned?: boolean;
  // Artwork URL, clipped into the dot when zoomed in.
  image?: string;
  // 0..1 values for a radar chart behind the dot; needs at least three.
  scores?: readonly number[];
};

export type MeshDecorations = {
  glow: boolean;
  radar: boolean;
  images: boolean;
};

export type MeshStore = CanvasStore<MeshNodeData, MeshEdgeData>;
export type MeshNode = CanvasNode<MeshNodeData>;
type MeshEdge = CanvasEdge<MeshEdgeData>;

// Positions are node centres in world space.
export type MeshSnapshot = {
  positions: Record<string, [number, number]>;
  pinned: string[];
  frozen: boolean;
  viewport?: Viewport;
};

export type MeshInspection = {
  state: "loading" | "dragging" | "frozen" | "solving" | "idle";
  positions: Record<string, [number, number]>;
  viewport: Viewport;
};

// World-space drawing context for overlays; `layer` is "under" (below the dots) or "over".
export type MeshDrawFrame = {
  layer: "under" | "over";
  zoom: number;
  viewport: Viewport;
  position: (id: string) => Point | null;
  radius: (id: string) => number;
  // Resolves any CSS colour, including variables, for the canvas.
  color: (css: string) => string;
};

export type MeshViewOptions = {
  layout: MeshLayout;
  communities: boolean;
  // Louvain resolution for detected communities; higher splits into more groups.
  resolution: number;
  colorBy: "category" | "community" | "uniform";
  decorations: MeshDecorations;
  frozen: boolean;
  search: string;
  matches?: ReadonlySet<string>;
  match?: (node: MeshNode) => boolean;
  searchMode: "highlight" | "hide";
  highlight?: ReadonlySet<string>;
  follow?: string | null;
  sizeBy: "degree" | "uniform";
  labels: "auto" | "always" | "never";
  labelDensity: number;
  hoverHighlight: boolean;
  focus: string | null;
  depth: number;
  persistKey?: string;
  snapshot?: MeshSnapshot | null | "loading";
  nodeColor?: (node: MeshNode) => string | undefined;
  onDraw?: (ctx: CanvasRenderingContext2D, frame: MeshDrawFrame) => void;
  onNodeActivate?: (node: MeshNode, event: PointerEvent) => void;
  onNodePointerDown?: (node: MeshNode, event: PointerEvent) => boolean | void;
  onNodeContextMenu?: (node: MeshNode, event: MouseEvent) => void;
  onLayoutStable?: (snapshot: MeshSnapshot) => void;
  onLayoutError?: (error: Error, recovered: boolean) => void;
};

const categoryPalette = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--foreground)",
];
export const meshCategoryColor = (value: string) =>
  categoryPalette[meshHash(value) % categoryPalette.length];

const edgeColor =
  "color-mix(in srgb, var(--muted-foreground) 68%, var(--background))";
const weakEdgeColor =
  "color-mix(in srgb, var(--muted-foreground) 38%, var(--background))";
const backboneColor = `color-mix(in srgb, var(--chart-5) 65%, ${edgeColor})`;
const mutedNode =
  "color-mix(in srgb, var(--muted-foreground) 50%, var(--background))";

// Gamma's level-of-detail numbers: overview below 1/1.5 zoom, back above 1/1.35.
const OVERVIEW_ENTER = 1 / 1.5;
const OVERVIEW_EXIT = 1 / 1.35;
const OVERVIEW_MIN_NODES = 300;
const LABEL_BUDGET = 160;
const LABEL_BUDGET_BUSY = 24;
const LABEL_CELL = 64;
// Glow, radar and artwork go to at most this many nodes, fewer while interacting.
const ART_BUDGET = 160;
const ART_BUDGET_BUSY = 24;
// On-screen radius (px) from which radar charts and artwork appear.
const RADAR_MIN = 12;
const IMAGE_MIN = 6;
const SYNC_MS = 500;
const DRAG_THRESHOLD = 4;
const INTERACTIVE =
  "input, textarea, select, button, label, a[href], [contenteditable]:not([contenteditable='false']), [data-canvas-nodrag], [data-canvas-overlay]";

const storageKey = (key: string) => `nonanium-mesh:v2:${key}`;
const reducedMotion = () =>
  typeof matchMedia === "function" &&
  matchMedia("(prefers-reduced-motion: reduce)").matches;

export function readSavedMesh(key: string): MeshSnapshot | null {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(key)) ?? "null");
    if (
      !saved ||
      typeof saved.frozen !== "boolean" ||
      !Array.isArray(saved.pinned) ||
      !saved.positions ||
      typeof saved.positions !== "object" ||
      Array.isArray(saved.positions) ||
      !Object.values(saved.positions).every(
        (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite),
      )
    )
      return null;
    const v = saved.viewport;
    if (v && !([v.x, v.y, v.zoom].every(Number.isFinite) && v.zoom > 0))
      delete saved.viewport;
    return saved;
  } catch {
    return null;
  }
}

export function clearSavedMesh(key: string) {
  try {
    localStorage.removeItem(storageKey(key));
  } catch {
    // Storage may be disabled.
  }
}

// Resolves CSS colours (variables, color-mix) to canvas-ready rgba strings.
class Colors {
  private cache = new Map<string, string>();
  private pixel = document
    .createElement("canvas")
    .getContext("2d", { willReadFrequently: true })!;
  private probe: HTMLElement;
  constructor(probe: HTMLElement) {
    this.probe = probe;
  }

  get(css: string) {
    let value = this.cache.get(css);
    if (value) return value;
    this.probe.style.color = css;
    this.pixel.clearRect(0, 0, 1, 1);
    this.pixel.fillStyle = "#000";
    this.pixel.fillStyle = getComputedStyle(this.probe).color;
    this.pixel.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = this.pixel.getImageData(0, 0, 1, 1).data;
    value = `rgba(${r},${g},${b},${(a / 255).toFixed(3)})`;
    this.cache.set(css, value);
    return value;
  }

  clear() {
    this.cache.clear();
  }
}

// Dots under ~1.5px on screen draw as squares, which is much cheaper than arcs.
function dot(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  zoom: number,
) {
  if (r * zoom < 1.5) return ctx.rect(x - r, y - r, r * 2, r * 2);
  ctx.moveTo(x + r, y);
  ctx.arc(x, y, r, 0, Math.PI * 2);
}

type Drag = {
  pointer: number;
  index: number;
  start: { x: number; y: number };
  offset: { x: number; y: number };
  moved: boolean;
};

type Bubble = { x: number; y: number; r: number; group: number };

// Imperative renderer: positions stay out of React and draw straight to a 2D canvas.
export class MeshView {
  private ctx: CanvasRenderingContext2D;
  private colors: Colors;
  private options: MeshViewOptions;

  private nodes: readonly MeshNode[] = [];
  private edges: readonly MeshEdge[] = [];
  private groupNames: string[] = [];
  private groupLabels: string[] = [];
  private artwork = new MeshArtwork(() => this.invalidate());
  private group: Int32Array = new Int32Array(0);
  private es = new Int32Array(0);
  private et = new Int32Array(0);
  private adjStart = new Int32Array(1);
  private adj = new Int32Array(0);
  // Adjacency over drawn edges, for hover and local graphs.
  private shownStart = new Int32Array(1);
  private shown = new Int32Array(0);

  // Visual state, rebuilt when options or topology change.
  private hidden = new Uint8Array(0);
  private radius = new Float64Array(0);
  private degree = new Float64Array(0);
  private matched: Uint8Array | null = null;
  private forced = new Set<number>();
  private highlighted = new Uint8Array(0);
  private labelWidth = new Map<string, number>();

  private hovered = -1;
  private lastTap: { index: number; time: number } | null = null;
  private drag: Drag | null = null;
  private overview = false;
  private bubbles: Bubble[] = [];
  private drawn = new Int32Array(0);
  private drawnCount = 0;
  private drawnEdges: number[] = [];
  private frame = 0;
  private lastViewport = 0;
  private busyTimer = 0;
  private lastSync = 0;
  private syncTimer = 0;
  private syncing = false;
  private paused = false;
  private fitted = true;
  // Set while a topology change waits for a loading snapshot; `before` is the last placed document.
  private pending: { before?: readonly MeshNode[] } | null = null;
  private lastSaved = "";
  private lastReported = "";
  private cleanup: (() => void)[] = [];
  private font = "";

  private store: MeshStore;
  private engine: MeshEngine;
  private root: HTMLElement;
  private canvas: HTMLCanvasElement;

  constructor(
    store: MeshStore,
    engine: MeshEngine,
    root: HTMLElement,
    canvas: HTMLCanvasElement,
    probe: HTMLElement,
    options: MeshViewOptions,
  ) {
    this.store = store;
    this.engine = engine;
    this.root = root;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
    this.colors = new Colors(probe);
    this.options = options;
    engine.onTick = (settled) => this.tick(settled);
    engine.onError = (error, recovered) =>
      this.options.onLayoutError?.(error, recovered);

    this.nodes = store.getState().nodes;
    this.edges = store.getState().edges;
    engine.pause(document.hidden);
    engine.freeze(options.frozen);
    if (options.snapshot === "loading") {
      this.pending = {};
      engine.pause(true);
      this.build(this.nodes, this.edges);
    } else
      this.place(
        options.snapshot === undefined && options.persistKey
          ? readSavedMesh(options.persistKey)
          : (options.snapshot ?? null),
        undefined,
        undefined,
        true,
      );

    let previous = store.getState();
    this.cleanup.push(
      store.subscribe(() => {
        const next = store.getState();
        const before = previous;
        previous = next;
        if (next.nodes !== before.nodes || next.edges !== before.edges)
          this.documentChanged(next.nodes, next.edges);
        if (next.size !== before.size) this.follow(false);
        if (next.viewport !== before.viewport) {
          this.lastViewport = performance.now();
          clearTimeout(this.busyTimer);
          this.busyTimer = window.setTimeout(() => {
            this.invalidate();
            if (this.engine.settled && !this.drag) this.persist(false);
          }, 220);
        }
        this.invalidate();
      }),
    );

    // Theme changes swap the resolved colours.
    const theme = new MutationObserver(() => {
      this.colors.clear();
      this.font = "";
      this.labelWidth.clear();
      this.invalidate();
    });
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    const visibility = () => this.setPaused(this.paused);
    document.addEventListener("visibilitychange", visibility);
    // Off-screen maps stop simulating and drawing.
    const intersection = new IntersectionObserver(([entry]) =>
      this.setPaused(!entry.isIntersecting),
    );
    intersection.observe(root);

    const listen = <K extends keyof HTMLElementEventMap>(
      type: K,
      handler: (event: HTMLElementEventMap[K]) => void,
    ) => {
      root.addEventListener(type, handler);
      this.cleanup.push(() => root.removeEventListener(type, handler));
    };
    listen("pointerdown", (e) => this.pointerDown(e));
    listen("pointermove", (e) => this.pointerMove(e));
    listen("pointerup", (e) => this.pointerUp(e));
    listen("pointercancel", (e) => this.pointerUp(e));
    listen("lostpointercapture", (e) => this.pointerUp(e));
    listen("pointerleave", () => this.hover(-1));
    listen("contextmenu", (e) => {
      const handler = this.options.onNodeContextMenu;
      if (!handler || this.ignore(e)) return;
      const node = this.nodeAt(e.clientX, e.clientY);
      if (node) handler(node, e);
    });
    this.cleanup.push(() => {
      theme.disconnect();
      intersection.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      cancelAnimationFrame(this.frame);
      clearTimeout(this.busyTimer);
      clearTimeout(this.syncTimer);
    });
  }

  dispose() {
    this.endDrag();
    this.hover(-1);
    for (const fn of this.cleanup) fn();
    this.artwork.dispose();
    this.flush();
    this.persist(false);
  }

  setOptions(options: MeshViewOptions) {
    const old = this.options;
    this.options = options;
    if (old.frozen !== options.frozen) this.engine.freeze(options.frozen);

    const { snapshot } = options;
    const restore =
      old.snapshot !== snapshot && snapshot && snapshot !== "loading";
    const pending = snapshot !== "loading" ? this.pending : null;
    const regroup =
      old.communities !== options.communities ||
      (options.communities && old.resolution !== options.resolution);
    if (restore || pending || (regroup && !this.pending)) {
      this.endDrag();
      this.pending = null;
      if (restore) {
        this.lastTap = null;
        this.place(snapshot, undefined, undefined, true);
      } else this.place(null, pending?.before, regroup ? 0.5 : undefined);
    } else {
      if (regroup) this.build(this.nodes, this.edges);
      if (!this.pending && old.layout !== options.layout)
        this.engine.setLayout(
          options.layout,
          options.communities,
          0.4,
          old.layout.communityGap !== options.layout.communityGap ||
            old.layout.nodeSpacing !== options.layout.nodeSpacing,
        );
      if (
        !regroup &&
        (old.search !== options.search ||
          old.matches !== options.matches ||
          old.match !== options.match ||
          old.highlight !== options.highlight ||
          old.searchMode !== options.searchMode ||
          old.focus !== options.focus ||
          old.depth !== options.depth ||
          old.sizeBy !== options.sizeBy)
      ) {
        const radius = this.derive();
        if (!this.pending) this.engine.setRadius(radius);
      }
    }
    this.engine.pause(this.paused || document.hidden || !!this.pending);
    if (old.follow !== options.follow) this.follow(true);
    this.invalidate();
  }

  rearrange() {
    if (this.pending) return;
    this.endDrag();
    this.fitted = false;
    this.engine.rearrange();
  }

  // Writes live positions into the store, e.g. before fitting the view.
  flush() {
    clearTimeout(this.syncTimer);
    this.syncTimer = 0;
    this.lastSync = performance.now();
    const { x, y, radius, ready } = this.engine;
    if (!ready || this.pending || x.length !== this.nodes.length) return;
    let changed = false;
    const nodes = this.nodes.map((node, i) => {
      const size = radius[i] * 2;
      const px = x[i] - radius[i];
      const py = y[i] - radius[i];
      if (
        node.position.x === px &&
        node.position.y === py &&
        node.width === size &&
        node.height === size
      )
        return node;
      changed = true;
      return { ...node, position: { x: px, y: py }, width: size, height: size };
    });
    if (!changed) return;
    this.syncing = true;
    this.store.setNodes(nodes, { history: false });
    this.syncing = false;
  }

  private positions() {
    const { x, y } = this.engine;
    return Object.fromEntries(
      this.nodes.map((n, i) => [
        n.id,
        [Math.round(x[i] * 10) / 10, Math.round(y[i] * 10) / 10],
      ]),
    ) as Record<string, [number, number]>;
  }

  private placed() {
    const { x, ready } = this.engine;
    return ready && !this.pending && x.length === this.nodes.length;
  }

  snapshot(): MeshSnapshot | null {
    if (!this.placed()) return null;
    return {
      positions: this.positions(),
      pinned: this.nodes.filter((n) => n.data.pinned).map((n) => n.id),
      frozen: this.options.frozen,
      viewport: this.store.getState().viewport,
    };
  }

  inspect(): MeshInspection {
    const placed = this.placed();
    return {
      state: !placed
        ? "loading"
        : this.drag?.moved
          ? "dragging"
          : this.options.frozen
            ? "frozen"
            : this.engine.settled
              ? "idle"
              : "solving",
      positions: placed ? this.positions() : {},
      viewport: this.store.getState().viewport,
    };
  }

  // Node centre in world space.
  position(id: string): Point | null {
    const i = this.engine.index.get(id);
    if (i === undefined || !this.placed()) return null;
    return { x: this.engine.x[i], y: this.engine.y[i] };
  }

  // Closest drawn node under a client (viewport) point.
  nodeAt(clientX: number, clientY: number) {
    if (!this.placed() || this.overview) return null;
    const index = this.indexAt(this.local({ clientX, clientY }));
    return index >= 0 ? this.nodes[index] : null;
  }

  // Keeps the followed node centred while it moves.
  private follow(animate: boolean) {
    const id = this.options.follow;
    const point = id ? this.position(id) : null;
    if (!point || this.drag?.moved) return;
    const { viewport: v, size } = this.store.getState();
    const dx = size.width / 2 - (point.x * v.zoom + v.x);
    const dy = size.height / 2 - (point.y * v.zoom + v.y);
    if (Math.hypot(dx, dy) < 0.5) return;
    this.store.centerOn(point, { animate });
  }

  // ---- Topology ----

  private build(nodes: readonly MeshNode[], edges: readonly MeshEdge[]) {
    const index = new Map(nodes.map((n, i) => [n.id, i]));
    this.es = Int32Array.from(edges, (e) => index.get(e.source) ?? -1);
    this.et = Int32Array.from(edges, (e) => index.get(e.target) ?? -1);
    if (this.options.communities) {
      // Groups similar nodes by the links between them, as Gamma's community detection does.
      const links = edges.flatMap((e, k) =>
        this.es[k] < 0 || this.et[k] < 0 || e.data?.learned
          ? []
          : [
              {
                source: this.es[k],
                target: this.et[k],
                weight: meshRanking(e.data),
              },
            ],
      );
      this.group = detectMeshCommunities(
        nodes.length,
        links,
        this.options.resolution,
      );
      // Lone nodes stay ungrouped, so community placement only handles real groups.
      const sizes = new Int32Array(nodes.length + 1);
      for (const g of this.group) sizes[g]++;
      let count = 0;
      while (count < sizes.length && sizes[count] > 1) count++;
      this.group = this.group.map((g) => (g < count ? g : -1));
      this.groupNames = Array.from(
        { length: count },
        (_, g) => `community:${g}`,
      );
    } else {
      const groupIndex = new Map<string, number>();
      this.group = Int32Array.from(nodes, (n) => {
        if (!n.data.group) return -1;
        if (!groupIndex.has(n.data.group))
          groupIndex.set(n.data.group, groupIndex.size);
        return groupIndex.get(n.data.group)!;
      });
      this.groupNames = [...groupIndex.keys()];
    }
    [this.adjStart, this.adj] = this.adjacency(() => true);
    [this.shownStart, this.shown] = this.adjacency(
      (k) => edges[k].data?.shown !== false,
    );
    this.derive();
    this.nameGroups();
  }

  // Compressed adjacency over the edges that pass `keep`.
  private adjacency(keep: (k: number) => boolean) {
    const n = this.nodes.length;
    const { es, et } = this;
    const edges = [...es.keys()].filter(
      (k) => es[k] >= 0 && et[k] >= 0 && keep(k),
    );
    const start = new Int32Array(n + 1);
    for (const k of edges) {
      start[es[k] + 1]++;
      start[et[k] + 1]++;
    }
    for (let i = 0; i < n; i++) start[i + 1] += start[i];
    const fill = start.slice(0, n);
    const adj = new Int32Array(start[n]);
    for (const k of edges) {
      adj[fill[es[k]]++] = et[k];
      adj[fill[et[k]]++] = es[k];
    }
    return [start, adj] as const;
  }

  // Name detected groups from the full layout graph, not the current search or focus.
  private nameGroups() {
    if (!this.options.communities) {
      this.groupLabels = this.groupNames;
      return;
    }
    const { nodes, group, edges, es, et } = this;
    const degree = new Uint32Array(nodes.length);
    edges.forEach((edge, k) => {
      const a = es[k];
      const b = et[k];
      if (a < 0 || b < 0 || edge.data?.learned) return;
      degree[a]++;
      degree[b]++;
    });
    const groups = this.groupNames.map(() => ({
      tally: new Map<string, number>(),
      size: 0,
      hub: -1,
    }));
    nodes.forEach((node, i) => {
      if (group[i] < 0) return;
      const community = groups[group[i]];
      community.size++;
      const key = node.data.group ?? node.data.category;
      if (key) community.tally.set(key, (community.tally.get(key) ?? 0) + 1);
      if (community.hub < 0 || degree[i] > degree[community.hub])
        community.hub = i;
    });
    this.groupLabels = groups.map(({ tally, size, hub }) => {
      let best: string | undefined;
      let votes = 0;
      for (const [label, count] of tally) {
        if (count <= votes) continue;
        best = label;
        votes = count;
      }
      return best && votes >= size * 0.4 ? best : nodes[hub].data.label;
    });
  }

  // A restore overrides live and store positions; topology changes keep existing positions.
  private place(
    saved: MeshSnapshot | null,
    before?: readonly MeshNode[],
    reheat?: number,
    restore = false,
  ) {
    const { nodes, edges, options, engine } = this;
    const previous = engine.index;
    const oldX = engine.x;
    const oldY = engine.y;
    this.build(nodes, edges);
    const n = nodes.length;
    const x = new Float64Array(n);
    const y = new Float64Array(n);
    const placed = new Uint8Array(n);
    const pinned = new Uint8Array(n);
    const savedPins = new Set(saved?.pinned);
    const missing: number[] = [];
    nodes.forEach((node, i) => {
      const old = previous.get(node.id);
      const live = engine.ready && old !== undefined;
      const prior = old === undefined ? undefined : before?.[old];
      const moved =
        prior &&
        (node.position.x !== prior.position.x ||
          node.position.y !== prior.position.y);
      const p =
        saved && Object.hasOwn(saved.positions, node.id)
          ? saved.positions[node.id]
          : undefined;
      const useSaved = p && (restore || (!live && node.width === undefined));
      pinned[i] = (useSaved ? savedPins.has(node.id) : node.data.pinned)
        ? 1
        : 0;
      if (useSaved) {
        [x[i], y[i]] = p;
      } else if (live && !moved) {
        x[i] = oldX[old];
        y[i] = oldY[old];
      } else if (moved || node.width !== undefined) {
        const width =
          node.width ??
          (old === undefined ? this.radius[i] : engine.radius[old]) * 2;
        x[i] = node.position.x + width / 2;
        y[i] = node.position.y + (node.height ?? width) / 2;
      } else return void missing.push(i);
      placed[i] = 1;
    });

    for (const i of missing) {
      let sx = 0;
      let sy = 0;
      let count = 0;
      for (let p = this.adjStart[i]; p < this.adjStart[i + 1]; p++) {
        const j = this.adj[p];
        if (!placed[j]) continue;
        sx += x[j];
        sy += y[j];
        count++;
      }
      if (count && !pinned[i]) {
        x[i] = sx / count;
        y[i] = sy / count;
      } else {
        const r = (nodes[i].width ?? this.radius[i] * 2) / 2;
        const angle = meshHash(nodes[i].id) % 360;
        x[i] = nodes[i].position.x + r + (pinned[i] ? 0 : Math.cos(angle));
        y[i] = nodes[i].position.y + r + (pinned[i] ? 0 : Math.sin(angle));
      }
    }

    const links = edges
      .map((_, k) => k)
      .filter(
        (k) => this.es[k] >= 0 && this.et[k] >= 0 && !edges[k].data?.learned,
      );
    const fresh = previous.size === 0;
    const scatter =
      !saved && n > 0 && (fresh || !engine.ready) && placed.every((p) => !p);
    if (restore && saved?.viewport) {
      this.store.setViewport(saved.viewport);
      this.fitted = true;
    } else if (fresh) this.fitted = false;
    engine.setGraph({
      ids: nodes.map((n) => n.id),
      x,
      y,
      radius: this.radius,
      group: this.group,
      groupNames: this.groupNames,
      pinned,
      ls: Int32Array.from(links, (k) => this.es[k]),
      lt: Int32Array.from(links, (k) => this.et[k]),
      lsim: Float64Array.from(links, (k) => meshSimilarity(edges[k].data)),
      lrank: Float64Array.from(links, (k) => meshRanking(edges[k].data)),
      lback: Uint8Array.from(links, (k) =>
        edges[k].data?.kind === "backbone" ? 1 : 0,
      ),
      layout: options.layout,
      communities: options.communities,
      rearrange: scatter,
      keepAlpha: !fresh && !restore,
      reheat: scatter
        ? 0
        : (reheat ?? (before ? 0.45 : missing.length ? 0.3 : 0)),
      local:
        !fresh && missing.length && missing.length <= 48 ? missing : undefined,
    });
    if (saved && nodes.some((node, i) => !!node.data.pinned !== !!pinned[i])) {
      this.syncing = true;
      this.store.setNodes(
        nodes.map((node, i) =>
          !!node.data.pinned === !!pinned[i]
            ? node
            : { ...node, data: { ...node.data, pinned: !!pinned[i] } },
        ),
        { history: false },
      );
      this.syncing = false;
      this.nodes = this.store.getState().nodes;
      if (options.match && !options.matches) engine.setRadius(this.derive());
    }
  }

  private documentChanged(
    nodes: readonly MeshNode[],
    edges: readonly MeshEdge[],
  ) {
    const before = this.nodes;
    this.nodes = nodes;
    if (this.syncing) return;
    const topology =
      edges !== this.edges ||
      nodes.length !== before.length ||
      nodes.some(
        (n, i) =>
          n.id !== before[i].id || n.data.group !== before[i].data.group,
      );
    this.edges = edges;
    if (topology) {
      this.endDrag();
      this.hover(-1);
      this.lastTap = null;
      this.drawnCount = 0;
      this.drawnEdges = [];
      const { snapshot } = this.options;
      if (snapshot === "loading" || this.pending) {
        this.pending ??= { before };
        this.engine.pause(true);
        // Placement waits for the snapshot; derived state still follows the document.
        return this.build(nodes, edges);
      }
      return this.place(snapshot ?? null, before);
    }
    if (this.pending) return;
    let pins = false;
    let labels = false;
    let categories = false;
    const moved: number[] = [];
    nodes.forEach((node, i) => {
      const old = before[i];
      if (node === old) return;
      if (!!node.data.pinned !== !!old.data.pinned) pins = true;
      if (
        node.position.x !== old.position.x ||
        node.position.y !== old.position.y
      )
        moved.push(i);
      if (node.data.label !== old.data.label) labels = true;
      if (node.data.category !== old.data.category) categories = true;
    });
    if (labels || (this.options.match && !this.options.matches))
      this.engine.setRadius(this.derive());
    if (this.options.communities && (labels || categories)) this.nameGroups();
    if (pins)
      this.engine.setPins(
        Uint8Array.from(nodes, (n) => (n.data.pinned ? 1 : 0)),
      );
    if (moved.length) {
      // Undo, nudges and programmatic moves: positions arrive as top-left corners.
      const x = this.engine.x.slice();
      const y = this.engine.y.slice();
      for (const i of moved) {
        const {
          position,
          width = this.engine.radius[i] * 2,
          height = width,
        } = nodes[i];
        x[i] = position.x + width / 2;
        y[i] = position.y + height / 2;
      }
      this.engine.setPositions(x, y, moved.length <= 48 ? moved : null);
    }
  }

  // Visibility, sizes and search matches.
  private derive() {
    const { nodes, edges, options } = this;
    const n = nodes.length;
    const query = options.search.trim().toLowerCase();
    const { matches, match } = options;
    const test = matches
      ? (node: MeshNode) => matches.has(node.id)
      : match
        ? match
        : query
          ? (node: MeshNode) => node.data.label.toLowerCase().includes(query)
          : null;
    this.matched = test
      ? Uint8Array.from(nodes, (node) => (test(node) ? 1 : 0))
      : null;
    const hidden = new Uint8Array(n);
    const focus = options.focus
      ? nodes.findIndex((node) => node.id === options.focus)
      : -1;
    if (focus >= 0) {
      hidden.fill(1);
      hidden[focus] = 0;
      let frontier = [focus];
      for (let level = 0; level < options.depth; level++) {
        const next: number[] = [];
        for (const i of frontier)
          for (let p = this.shownStart[i]; p < this.shownStart[i + 1]; p++) {
            const j = this.shown[p];
            if (!hidden[j]) continue;
            hidden[j] = 0;
            next.push(j);
          }
        frontier = next;
      }
    }
    if (this.matched && options.searchMode === "hide")
      for (let i = 0; i < n; i++) if (!this.matched[i]) hidden[i] = 1;
    this.hidden = hidden;

    // Degree counts visible, laid-out edges only.
    const degree = new Float64Array(n);
    edges.forEach((edge, k) => {
      const [a, b] = [this.es[k], this.et[k]];
      if (a < 0 || b < 0 || edge.data?.learned || hidden[a] || hidden[b])
        return;
      degree[a]++;
      degree[b]++;
    });
    this.degree = degree;
    const radius = Float64Array.from(degree, (d) =>
      options.sizeBy === "uniform" ? 5 : meshRadius(d),
    );
    if (
      radius.length !== this.radius.length ||
      radius.some((r, i) => r !== this.radius[i])
    )
      this.radius = radius;
    // Give the 24 best-connected matches priority in the label budget.
    this.forced = new Set(
      this.matched
        ? [...this.matched.keys()]
            .filter((i) => this.matched![i])
            .sort((a, b) => degree[b] - degree[a])
            .slice(0, 24)
        : [],
    );
    const { highlight } = options;
    this.highlighted = highlight?.size
      ? Uint8Array.from(nodes, (node) => (highlight.has(node.id) ? 1 : 0))
      : new Uint8Array(n);
    return this.radius;
  }

  // ---- Engine and visibility ----

  private tick(settled: boolean) {
    this.invalidate();
    if (this.pending) return;
    this.follow(false);
    if (settled) {
      this.flush();
      if (!this.fitted && this.nodes.length) {
        this.fitted = true;
        if (!this.position(this.options.follow ?? ""))
          this.store.fitView({ animate: true });
      }
      if (!this.drag) this.persist();
    } else if (!this.syncTimer)
      this.syncTimer = window.setTimeout(
        () => this.flush(),
        Math.max(0, SYNC_MS - (performance.now() - this.lastSync)),
      );
  }

  private setPaused(offscreen: boolean) {
    this.paused = offscreen;
    const pause = offscreen || document.hidden;
    this.engine.pause(pause || !!this.pending);
    if (pause) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    } else this.invalidate();
  }

  // Saves to `persistKey` and reports to `onLayoutStable`, skipping unchanged snapshots.
  private persist(report = true) {
    const { persistKey, onLayoutStable } = this.options;
    if (!persistKey && !(report && onLayoutStable)) return;
    const snapshot = this.snapshot();
    if (!snapshot) return;
    const json = JSON.stringify(snapshot);
    if (persistKey && this.nodes.length && json !== this.lastSaved)
      try {
        localStorage.setItem(storageKey(persistKey), json);
        this.lastSaved = json;
      } catch {
        // Layout still works when storage is disabled or full.
      }
    if (report && onLayoutStable && json !== this.lastReported) {
      this.lastReported = json;
      onLayoutStable(snapshot);
    }
  }

  // ---- Pointer ----

  private local(event: { clientX: number; clientY: number }) {
    const box = this.root.getBoundingClientRect();
    return {
      x: event.clientX - box.left - this.root.clientLeft,
      y: event.clientY - box.top - this.root.clientTop,
    };
  }

  private indexAt(point: { x: number; y: number }) {
    if (!this.placed()) return -1;
    const { x: vx, y: vy, zoom } = this.store.getState().viewport;
    const { x, y } = this.engine;
    let best = -1;
    let bestDistance = Infinity;
    for (let k = 0; k < this.drawnCount; k++) {
      const i = this.drawn[k];
      if (this.hidden[i]) continue;
      const dx = x[i] * zoom + vx - point.x;
      const dy = y[i] * zoom + vy - point.y;
      const reach = Math.max(this.radius[i] * zoom, 2) + 4;
      const d = dx * dx + dy * dy;
      if (d < reach * reach && d < bestDistance) {
        best = i;
        bestDistance = d;
      }
    }
    return best;
  }

  private edgeAt(point: { x: number; y: number }) {
    const { x: vx, y: vy, zoom } = this.store.getState().viewport;
    const { x, y } = this.engine;
    for (const k of this.drawnEdges) {
      if (this.hidden[this.es[k]] || this.hidden[this.et[k]]) continue;
      const ax = x[this.es[k]] * zoom + vx;
      const ay = y[this.es[k]] * zoom + vy;
      const bx = x[this.et[k]] * zoom + vx;
      const by = y[this.et[k]] * zoom + vy;
      const dx = bx - ax;
      const dy = by - ay;
      const t = Math.max(
        0,
        Math.min(
          1,
          ((point.x - ax) * dx + (point.y - ay) * dy) /
            (dx * dx + dy * dy || 1),
        ),
      );
      if (Math.hypot(ax + dx * t - point.x, ay + dy * t - point.y) < 6)
        return k;
    }
    return -1;
  }

  private ignore(event: PointerEvent | MouseEvent) {
    const target = event.target as Element;
    return (
      event.defaultPrevented ||
      target.closest('[data-slot="canvas"]') !== this.root ||
      !!target.closest(INTERACTIVE)
    );
  }

  private pointerDown(event: PointerEvent) {
    if (
      !this.engine.ready ||
      this.pending ||
      this.drag ||
      event.button !== 0 ||
      this.ignore(event)
    )
      return;
    const point = this.local(event);
    if (this.overview) {
      const world = this.store.screenToWorld(point);
      const bubble = this.bubbles.find(
        (b) => Math.hypot(b.x - world.x, b.y - world.y) <= b.r,
      );
      if (bubble) {
        event.preventDefault();
        this.store.centerOn(bubble, { zoom: 1.25, animate: true });
      }
      return;
    }
    const index = this.indexAt(point);
    const additive = event.shiftKey || event.metaKey || event.ctrlKey;
    if (index < 0) {
      const edge = this.edgeAt(point);
      if (edge < 0) return;
      event.preventDefault();
      this.root.focus({ preventScroll: true });
      this.store.select(
        { edges: new Set([this.edges[edge].id]) },
        additive ? "toggle" : "replace",
      );
      return;
    }
    const node = this.nodes[index];
    event.preventDefault();
    this.root.focus({ preventScroll: true });
    // Double activation is detected here, since cancelled pointerdowns don't reliably produce dblclick.
    const now = performance.now();
    const tap = this.lastTap;
    this.lastTap = { index, time: now };
    if (tap && tap.index === index && now - tap.time < 400) {
      this.lastTap = null;
      this.options.onNodeActivate?.(node, event);
      return;
    }
    // Activation comes first so modified double clicks still work when the app claims presses.
    if (this.options.onNodePointerDown?.(node, event) === true) return;
    const id = node.id;
    const selection = this.store.getState().selection.nodes;
    if (additive) {
      this.store.select({ nodes: new Set([id]) }, "toggle");
      if (selection.has(id)) return;
    } else if (!selection.has(id)) this.store.select({ nodes: new Set([id]) });
    const world = this.store.screenToWorld(point);
    this.drag = {
      pointer: event.pointerId,
      index,
      start: point,
      offset: {
        x: world.x - this.engine.x[index],
        y: world.y - this.engine.y[index],
      },
      moved: false,
    };
    this.root.setPointerCapture(event.pointerId);
    this.root.style.cursor = "grabbing";
  }

  private pointerMove(event: PointerEvent) {
    const drag = this.drag;
    if (!drag) {
      if (event.buttons || this.overview || this.ignore(event))
        return this.hover(-1);
      return this.hover(this.indexAt(this.local(event)));
    }
    if (event.pointerId !== drag.pointer) return;
    event.preventDefault();
    const point = this.local(event);
    if (
      !drag.moved &&
      Math.hypot(point.x - drag.start.x, point.y - drag.start.y) <
        DRAG_THRESHOLD
    )
      return;
    const world = this.store.screenToWorld(point);
    const start = !drag.moved;
    if (start) {
      drag.moved = true;
      this.lastTap = null;
      // Reduced motion: only the dragged node moves until release.
      if (reducedMotion()) this.engine.suspend(true);
      this.flush();
      this.store.commit();
      this.store.setDragging([this.nodes[drag.index].id]);
    }
    this.engine.drag(
      drag.index,
      world.x - drag.offset.x,
      world.y - drag.offset.y,
      start,
    );
    this.invalidate();
  }

  private pointerUp(event: PointerEvent) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointer) return;
    event.preventDefault();
    this.endDrag();
    if (!drag.moved) return;
    this.flush();
    this.persist();
  }

  private endDrag() {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    this.root.style.cursor = this.hovered >= 0 ? "grab" : "";
    if (this.root.hasPointerCapture(drag.pointer))
      this.root.releasePointerCapture(drag.pointer);
    if (drag.moved) {
      this.engine.suspend(false);
      this.engine.release(drag.index);
      this.store.setDragging([]);
    }
    this.invalidate();
  }

  private hover(index: number) {
    if (index === this.hovered) return;
    this.hovered = index;
    this.root.style.cursor = index >= 0 ? "grab" : "";
    this.invalidate();
  }

  // ---- Drawing ----

  invalidate() {
    if (!this.frame && !this.paused && !document.hidden)
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.draw();
      });
  }

  private fontFamily() {
    return (this.font ||= getComputedStyle(this.root).fontFamily);
  }

  private nodeColor(i: number, picked: boolean) {
    if (picked) return "var(--primary)";
    if (this.matched) return mutedNode;
    const node = this.nodes[i];
    const custom = this.options.nodeColor?.(node);
    if (custom) return custom;
    const { colorBy } = this.options;
    const key =
      colorBy === "community"
        ? this.group[i] >= 0
          ? this.groupNames[this.group[i]]
          : undefined
        : colorBy === "category"
          ? (node.data.category ?? node.data.group)
          : undefined;
    return key ? meshCategoryColor(key) : "var(--muted-foreground)";
  }

  private draw() {
    const { ctx, canvas, engine, nodes, edges, options, colors } = this;
    const state = this.store.getState();
    const { width, height } = state.size;
    const dpr = window.devicePixelRatio || 1;
    if (
      canvas.width !== Math.round(width * dpr) ||
      canvas.height !== Math.round(height * dpr)
    ) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const { x, y } = engine;
    const n = nodes.length;
    if (!this.placed() || !width || !height) return;

    const { x: vx, y: vy, zoom } = state.viewport;
    this.overview =
      n >= OVERVIEW_MIN_NODES &&
      this.groupNames.length > 1 &&
      (this.overview ? zoom < OVERVIEW_EXIT : zoom < OVERVIEW_ENTER);
    const margin = 40 / zoom;
    const left = -vx / zoom - margin;
    const top = -vy / zoom - margin;
    const right = (width - vx) / zoom + margin;
    const bottom = (height - vy) / zoom + margin;
    const inView = (i: number) =>
      x[i] >= left && x[i] <= right && y[i] >= top && y[i] <= bottom;

    const selection = state.selection;
    const picked = new Uint8Array(n);
    for (let i = 0; i < n; i++)
      if (
        selection.nodes.has(nodes[i].id) ||
        this.matched?.[i] ||
        this.highlighted[i]
      )
        picked[i] = 1;
    this.edges.forEach((edge, k) => {
      if (!selection.edges.has(edge.id)) return;
      if (this.es[k] >= 0) picked[this.es[k]] = 1;
      if (this.et[k] >= 0) picked[this.et[k]] = 1;
    });
    const hovered =
      this.hovered >= 0 && !this.hidden[this.hovered] ? this.hovered : -1;
    let lit: Uint8Array | null = null;
    if (options.hoverHighlight && hovered >= 0) {
      lit = new Uint8Array(n);
      lit[hovered] = 1;
      for (
        let p = this.shownStart[hovered];
        p < this.shownStart[hovered + 1];
        p++
      )
        lit[this.shown[p]] = 1;
    }
    const highlight =
      this.matched && options.searchMode === "highlight" ? this.matched : null;

    ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, dpr * vx, dpr * vy);
    ctx.lineCap = "round";

    const frame = options.onDraw && this.drawFrame(zoom, state.viewport);
    if (this.overview && !this.drag)
      return this.drawOverview(dpr, zoom, vx, vy, inView, frame);
    this.bubbles = [];

    // Visible nodes, collected before drawing so decorations can sit under the dots.
    if (this.drawn.length < n) this.drawn = new Int32Array(n);
    this.drawnCount = 0;
    for (let i = 0; i < n; i++)
      if (!this.hidden[i] && inView(i)) this.drawn[this.drawnCount++] = i;

    // Edges, batched by colour, width and dimming.
    const batches = new Map<string, number[]>();
    this.drawnEdges = [];
    for (let k = 0; k < edges.length; k++) {
      const a = this.es[k];
      const b = this.et[k];
      if (
        a < 0 ||
        b < 0 ||
        this.hidden[a] ||
        this.hidden[b] ||
        edges[k].data?.shown === false
      )
        continue;
      if (
        Math.max(x[a], x[b]) < left ||
        Math.min(x[a], x[b]) > right ||
        Math.max(y[a], y[b]) < top ||
        Math.min(y[a], y[b]) > bottom
      )
        continue;
      this.drawnEdges.push(k);
      const data = edges[k].data;
      const selected = selection.edges.has(edges[k].id);
      let width = 1 + meshWeight(data) * 2;
      let color: string;
      if (selected) {
        color = "var(--primary)";
        width += 0.5;
      } else if (lit && (a === hovered || b === hovered))
        color = "var(--primary)";
      else {
        const between = options.communities && this.group[a] !== this.group[b];
        color =
          data?.kind === "backbone" || between
            ? backboneColor
            : !data?.learned && (data?.coverage ?? 1) < 0.55
              ? weakEdgeColor
              : edgeColor;
      }
      const dim =
        !selected &&
        ((lit && !(lit[a] && lit[b])) ||
          (highlight && !(highlight[a] && highlight[b])));
      const key = `${color}|${Math.round(width * 2) / 2}|${dim ? 1 : 0}`;
      let batch = batches.get(key);
      if (!batch) batches.set(key, (batch = []));
      batch.push(x[a], y[a], x[b], y[b]);
    }
    for (const [key, coords] of batches) {
      const [color, width, dim] = key.split("|");
      ctx.strokeStyle = colors.get(color);
      ctx.lineWidth = Math.max(+width, 0.6 / zoom);
      ctx.globalAlpha = dim === "1" ? 0.25 : 1;
      ctx.beginPath();
      for (let p = 0; p < coords.length; p += 4) {
        ctx.moveTo(coords[p], coords[p + 1]);
        ctx.lineTo(coords[p + 2], coords[p + 3]);
      }
      ctx.stroke();
    }

    ctx.globalAlpha = 1;
    if (frame) this.drawOverlay("under", frame);

    const { glow, radar, images } = options.decorations;
    const art = glow || radar || images ? this.decorated(lit, hovered) : [];
    const charted = this.drawDecorations(art, zoom, picked, lit, highlight);

    // Dots, batched by colour and dimming.
    const dots = new Map<string, number[]>();
    const rings: number[] = [];
    for (let k = 0; k < this.drawnCount; k++) {
      const i = this.drawn[k];
      const dim = lit !== null && !lit[i];
      const key = `${this.nodeColor(i, !!picked[i])}|${dim ? 1 : 0}`;
      let batch = dots.get(key);
      if (!batch) dots.set(key, (batch = []));
      batch.push(i);
      if (nodes[i].data.pinned) rings.push(i);
    }
    const minRadius = 1 / zoom;
    for (const [key, list] of dots) {
      const [color, dim] = key.split("|");
      ctx.fillStyle = colors.get(color);
      ctx.globalAlpha = dim === "1" ? 0.3 : 1;
      ctx.beginPath();
      for (const i of list)
        dot(ctx, x[i], y[i], Math.max(this.radius[i], minRadius), zoom);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    if (images) this.drawArtwork(art, zoom, picked, lit, highlight);
    if (rings.length) {
      ctx.strokeStyle = colors.get(
        "color-mix(in srgb, var(--foreground) 50%, transparent)",
      );
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (const i of rings) {
        const r = this.radius[i] + 2.5;
        ctx.moveTo(x[i] + r, y[i]);
        ctx.arc(x[i], y[i], r, 0, Math.PI * 2);
      }
      ctx.stroke();
    }
    if (frame) this.drawOverlay("over", frame);

    this.drawLabels(dpr, zoom, vx, vy, lit, hovered, charted);
  }

  private drawFrame(zoom: number, viewport: Viewport) {
    const { engine } = this;
    return {
      zoom,
      viewport,
      position: (id: string) => this.position(id),
      radius: (id: string) => {
        const i = engine.index.get(id);
        return i === undefined ? 0 : this.radius[i];
      },
      color: (css: string) => this.colors.get(css),
    };
  }

  // The app's world-space overlay; state is restored so it cannot leak into the graph.
  private drawOverlay(
    layer: MeshDrawFrame["layer"],
    frame: Omit<MeshDrawFrame, "layer">,
  ) {
    const draw = this.options.onDraw;
    if (!draw) return;
    const { ctx } = this;
    ctx.save();
    ctx.beginPath();
    try {
      draw(ctx, { ...frame, layer });
    } finally {
      ctx.restore();
      ctx.beginPath();
    }
  }

  // Nodes that get glow, radar and artwork: hovered and selected first, then matches and hubs.
  private decorated(lit: Uint8Array | null, hovered: number) {
    const selection = this.store.getState().selection.nodes;
    const busy =
      this.drag?.moved || performance.now() - this.lastViewport < 200;
    const ranked: { i: number; rank: number }[] = [];
    for (let k = 0; k < this.drawnCount; k++) {
      const i = this.drawn[k];
      const rank =
        i === hovered
          ? 4
          : selection.has(this.nodes[i].id)
            ? 3
            : this.matched?.[i] || lit?.[i]
              ? 2
              : 1;
      ranked.push({ i, rank: rank * 1e6 + this.degree[i] });
    }
    ranked.sort((a, b) => b.rank - a.rank);
    return ranked.slice(0, busy ? ART_BUDGET_BUSY : ART_BUDGET).map((r) => r.i);
  }

  private artAlpha(
    i: number,
    lit: Uint8Array | null,
    highlight: Uint8Array | null,
  ) {
    return (lit && !lit[i]) || (highlight && !highlight[i]) ? 0.28 : 1;
  }

  // Glows and radar charts behind the dots; returns the nodes whose labels must clear a chart.
  private drawDecorations(
    art: number[],
    zoom: number,
    picked: Uint8Array,
    lit: Uint8Array | null,
    highlight: Uint8Array | null,
  ) {
    const { ctx, nodes, colors } = this;
    const { x, y } = this.engine;
    const { glow, radar } = this.options.decorations;
    const charted = new Uint8Array(nodes.length);
    if (!glow && !radar) return charted;
    for (const i of art) {
      const r = this.radius[i];
      const color = colors.get(this.nodeColor(i, !!picked[i]));
      const alpha = this.artAlpha(i, lit, highlight);
      const scores = nodes[i].data.scores;
      if (glow) {
        ctx.globalAlpha = 0.55 * alpha;
        drawGlow(ctx, x[i], y[i], r, color);
      }
      if (radar && scores && scores.length >= 3 && r * zoom >= RADAR_MIN) {
        drawRadar(
          ctx,
          x[i],
          y[i],
          r,
          r * 2.2,
          scores,
          color,
          1.25 / zoom,
          alpha,
        );
        charted[i] = 1;
      }
    }
    ctx.globalAlpha = 1;
    return charted;
  }

  // Artwork clipped into the dot, ringed in the node's colour.
  private drawArtwork(
    art: number[],
    zoom: number,
    picked: Uint8Array,
    lit: Uint8Array | null,
    highlight: Uint8Array | null,
  ) {
    const { ctx, nodes, colors } = this;
    const { x, y } = this.engine;
    for (const i of art) {
      const url = nodes[i].data.image;
      const r = this.radius[i];
      if (!url || r * zoom < IMAGE_MIN) continue;
      const image = this.artwork.get(url);
      if (!image) continue;
      const alpha = this.artAlpha(i, lit, highlight);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(x[i], y[i], r, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(image, x[i] - r, y[i] - r, r * 2, r * 2);
      ctx.restore();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = colors.get(this.nodeColor(i, !!picked[i]));
      ctx.lineWidth = Math.max(r * 0.16, 1.5 / zoom);
      ctx.beginPath();
      ctx.arc(x[i], y[i], r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  private drawLabels(
    dpr: number,
    zoom: number,
    vx: number,
    vy: number,
    lit: Uint8Array | null,
    hovered: number,
    charted: Uint8Array,
  ) {
    const { ctx, options, nodes, colors } = this;
    if (options.labels === "never") return;
    const { x, y } = this.engine;
    const selection = this.store.getState().selection.nodes;
    const busy =
      this.drag?.moved || performance.now() - this.lastViewport < 200;
    const budget = Math.round(
      (busy ? LABEL_BUDGET_BUSY : LABEL_BUDGET) *
        Math.min(2, Math.max(0, options.labelDensity)),
    );
    const candidates: { i: number; rank: number }[] = [];
    for (let k = 0; k < this.drawnCount; k++) {
      const i = this.drawn[k];
      const rank =
        i === hovered
          ? 4
          : selection.has(nodes[i].id) || this.highlighted[i]
            ? 3
            : this.forced.has(i) || lit?.[i]
              ? 2
              : options.labels === "always" || this.radius[i] * zoom >= 7
                ? 1
                : 0;
      if (rank) candidates.push({ i, rank: rank * 1e6 + this.degree[i] });
    }
    candidates.sort((a, b) => b.rank - a.rank);

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = `12px ${this.fontFamily()}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    const cells = new Map<number, number[]>();
    const boxes: number[] = [];
    const pill = colors.get(
      "color-mix(in srgb, var(--background) 82%, transparent)",
    );
    const solid = colors.get("var(--background)");
    const text = colors.get("var(--foreground)");
    let shown = 0;
    for (const { i, rank } of candidates) {
      // Hovered, selected and highlighted labels sit outside the budget.
      if (shown >= budget && rank < 3e6) break;
      const label = nodes[i].data.label;
      let w = this.labelWidth.get(label);
      if (w === undefined)
        this.labelWidth.set(label, (w = ctx.measureText(label).width));
      const bw = w + 12;
      const bh = 18;
      const bx = x[i] * zoom + vx - bw / 2;
      const by =
        y[i] * zoom + vy + this.radius[i] * (charted[i] ? 2.2 : 1) * zoom + 5;
      // Skips labels that would overlap one already placed.
      const c0 = Math.floor(bx / LABEL_CELL);
      const c1 = Math.floor((bx + bw) / LABEL_CELL);
      const r0 = Math.floor(by / LABEL_CELL);
      const r1 = Math.floor((by + bh) / LABEL_CELL);
      let clash = false;
      for (let cx = c0; cx <= c1 && !clash; cx++)
        for (let cy = r0; cy <= r1 && !clash; cy++)
          for (const b of cells.get(cx * 73856093 + cy) ?? [])
            if (
              bx < boxes[b] + boxes[b + 2] &&
              bx + bw > boxes[b] &&
              by < boxes[b + 1] + boxes[b + 3] &&
              by + bh > boxes[b + 1]
            ) {
              clash = true;
              break;
            }
      if (clash) continue;
      const b = boxes.length;
      boxes.push(bx, by, bw, bh);
      for (let cx = c0; cx <= c1; cx++)
        for (let cy = r0; cy <= r1; cy++) {
          const key = cx * 73856093 + cy;
          const list = cells.get(key);
          if (list) list.push(b);
          else cells.set(key, [b]);
        }
      ctx.globalAlpha = lit && !lit[i] ? 0.4 : 1;
      ctx.fillStyle = i === hovered ? solid : pill;
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 5);
      ctx.fill();
      ctx.fillStyle = text;
      ctx.fillText(label, bx + bw / 2, by + bh / 2 + 0.5);
      if (rank < 3e6) shown++;
    }
    ctx.globalAlpha = 1;
  }

  // Zoomed out: each community collapses into a bubble with its size and name.
  private drawOverview(
    dpr: number,
    zoom: number,
    vx: number,
    vy: number,
    inView: (i: number) => boolean,
    frame?: Omit<MeshDrawFrame, "layer">,
  ) {
    const { ctx, engine, colors, nodes } = this;
    const { x, y } = engine;
    const groups = this.groupNames.length;
    const sx = new Float64Array(groups);
    const sy = new Float64Array(groups);
    const count = new Float64Array(groups);
    this.drawnCount = 0;
    this.drawnEdges = [];
    ctx.globalAlpha = 1;
    if (frame) this.drawOverlay("under", frame);
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = colors.get(mutedNode);
    ctx.beginPath();
    for (let i = 0; i < nodes.length; i++) {
      if (this.hidden[i]) continue;
      const g = this.group[i];
      if (g >= 0) {
        sx[g] += x[i];
        sy[g] += y[i];
        count[g]++;
      }
      if (!inView(i)) continue;
      dot(ctx, x[i], y[i], Math.max(this.radius[i] * 0.6, 1 / zoom), zoom);
    }
    ctx.fill();

    const bubbles: Bubble[] = [];
    for (let g = 0; g < groups; g++)
      if (count[g])
        bubbles.push({
          x: sx[g] / count[g],
          y: sy[g] / count[g],
          r: Math.max(24, Math.sqrt(count[g]) * 14),
          group: g,
        });
    // Links between communities, thicker with more edges.
    const between = new Map<number, number>();
    for (let k = 0; k < this.es.length; k++) {
      const a = this.es[k];
      const b = this.et[k];
      if (
        a < 0 ||
        b < 0 ||
        this.hidden[a] ||
        this.hidden[b] ||
        this.edges[k].data?.shown === false
      )
        continue;
      const ga = this.group[a];
      const gb = this.group[b];
      if (ga < 0 || gb < 0 || ga === gb) continue;
      const key = Math.min(ga, gb) * groups + Math.max(ga, gb);
      between.set(key, (between.get(key) ?? 0) + 1);
    }
    const byGroup = new Map(bubbles.map((b) => [b.group, b]));
    ctx.globalAlpha = 0.6;
    ctx.strokeStyle = colors.get(backboneColor);
    for (const [key, links] of between) {
      const a = byGroup.get(Math.floor(key / groups));
      const b = byGroup.get(key % groups);
      if (!a || !b) continue;
      ctx.lineWidth = Math.min(1 + Math.sqrt(links), 8) / zoom;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    // Each bubble averages visible members matching its first scored member's axes.
    const radars = new Map<number, { sums: Float64Array; count: number }>();
    if (this.options.decorations.radar)
      nodes.forEach((node, i) => {
        const g = this.group[i];
        const scores = node.data.scores;
        if (g < 0 || this.hidden[i] || !scores || scores.length < 3) return;
        let radar = radars.get(g);
        if (!radar) {
          radar = { sums: new Float64Array(scores.length), count: 0 };
          radars.set(g, radar);
        }
        if (scores.length !== radar.sums.length) return;
        radar.count++;
        for (let j = 0; j < scores.length; j++)
          radar.sums[j] += Math.min(1, Math.max(0, scores[j] || 0));
      });
    const { colorBy } = this.options;
    for (const bubble of bubbles) {
      const g = bubble.group;
      const color = colors.get(
        colorBy === "uniform"
          ? "var(--muted-foreground)"
          : meshCategoryColor(
              colorBy === "community"
                ? this.groupNames[g]
                : this.groupLabels[g],
            ),
      );
      ctx.globalAlpha = 0.28;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(bubble.x, bubble.y, bubble.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 0.9;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5 / zoom;
      ctx.stroke();
      const radar = radars.get(g);
      if (radar)
        drawRadar(
          ctx,
          bubble.x,
          bubble.y,
          bubble.r * 0.2,
          bubble.r * 0.92,
          Array.from(radar.sums, (sum) => sum / radar.count),
          color,
          1.5 / zoom,
          0.8,
        );
    }
    this.bubbles = bubbles;

    ctx.globalAlpha = 1;
    if (frame) this.drawOverlay("over", frame);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = `500 13px ${this.fontFamily()}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = colors.get("var(--foreground)");
    for (const bubble of bubbles) {
      const px = bubble.x * zoom + vx;
      const py = bubble.y * zoom + vy;
      ctx.fillText(this.groupLabels[bubble.group], px, py - 7);
      ctx.fillStyle = colors.get("var(--muted-foreground)");
      ctx.fillText(String(count[bubble.group]), px, py + 9);
      ctx.fillStyle = colors.get("var(--foreground)");
    }
  }
}
