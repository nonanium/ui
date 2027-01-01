import type { CanvasStore } from "../store.js";
import type { CanvasEdge, CanvasNode, Point, Viewport } from "../types.js";
import { drawGlow, drawRadar, MeshArtwork } from "./art.js";
import { MeshAtlas, type MeshOverview } from "./atlas.js";
import { detectMeshCommunities } from "./communities.js";
import type { MeshEngine } from "./engine.js";
import { meshNeighborhoods, meshNeighborhoodLinks } from "./neighborhoods.js";
import { MeshReveal } from "./reveal.js";
import {
  COMMUNITY_PADDING,
  CommunityRegions,
  regionExit,
  type Region,
  type RegionFrame,
} from "./regions.js";
import {
  meshHash,
  meshPulls,
  meshRadius,
  meshRanking,
  meshSimilarity,
  meshWeight,
  type MeshEdgeData,
  type MeshLayout,
} from "./simulation.js";
import { planMeshTransition } from "./transition.js";

// A segment meets the viewport if its parameter intervals for both axes overlap.
function inViewport(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
) {
  const dx = bx - ax,
    dy = by - ay;
  if ((!dx && (ax < left || ax > right)) || (!dy && (ay < top || ay > bottom)))
    return false;
  const x = dx > 0 ? left : right,
    y = dy > 0 ? top : bottom;
  return (
    Math.max(0, dx ? (x - ax) / dx : 0, dy ? (y - ay) / dy : 0) <=
    Math.min(
      1,
      dx ? (left + right - x - ax) / dx : 1,
      dy ? (top + bottom - y - ay) / dy : 1,
    )
  );
}

export type MeshNodeData = {
  label: string;
  // Given grouping: overview bubbles when communities are off, and names detected communities.
  group?: string;
  // Colour category; defaults to the group.
  category?: string;
  // A community found elsewhere; used instead of detection when `detectCommunities` is off.
  community?: string;
  pinned?: boolean;
  // Artwork URL, clipped into the dot when zoomed in.
  image?: string;
  // 0..1 values for a radar chart behind the dot; needs at least three.
  scores?: readonly number[];
  // Size in connection-count units, used instead of the degree when `sizeBy` is `"weight"`.
  weight?: number;
};

export type MeshDecorations = {
  glow: boolean;
  radar: boolean;
  images: boolean;
};

export type MeshStore = CanvasStore<MeshNodeData, MeshEdgeData>;
export type MeshNode = CanvasNode<MeshNodeData>;
export type MeshEdge = CanvasEdge<MeshEdgeData>;

// Positions are node centres in world space.
export type MeshSnapshot = {
  positions: Record<string, [number, number]>;
  pinned: string[];
  frozen: boolean;
  viewport?: Viewport;
  // Each node's community when the positions were saved, so nodes that changed community since can move over.
  communities?: Readonly<Record<string, string>>;
};

export type MeshInspection = {
  state: "loading" | "dragging" | "frozen" | "solving" | "idle";
  positions: Record<string, [number, number]>;
  viewport: Viewport;
};

// A drawn line in world space, with every edge it stands for.
export type MeshLine = { from: Point; to: Point; edges: MeshEdge[] };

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
  // Off to group communities by each node's `community` instead of detecting them.
  detectCommunities: boolean;
  // How the given communities relate; ignored while communities are detected.
  overview?: MeshOverview;
  overviewLinks: boolean;
  colorBy: "category" | "community" | "uniform";
  decorations: MeshDecorations;
  frozen: boolean;
  search: string;
  matches?: ReadonlySet<string>;
  match?: (node: MeshNode) => boolean;
  searchMode: "highlight" | "hide";
  highlight?: ReadonlySet<string>;
  follow?: string | null;
  sizeBy: "degree" | "uniform" | "weight";
  labels: "auto" | "always" | "never";
  labelDensity: number;
  hoverHighlight: boolean;
  backgroundDrag: boolean;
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
const edgeColors = [edgeColor, weakEdgeColor, backboneColor, "var(--primary)"];
const mutedNode =
  "color-mix(in srgb, var(--muted-foreground) 50%, var(--background))";

// Different enter/exit thresholds keep the representations stable during small zoom changes.
const OVERVIEW_ENTER = 1 / 1.5;
const OVERVIEW_EXIT = 1 / 1.35;
const OVERVIEW_MIN_NODES = 300;
const GROUPS_ENTER = 0.24;
const NEIGHBORHOOD_DETAIL = 1.35;
const GROUPS_EXIT = 0.32;
const GROUP_DRILL_ZOOM = 0.45;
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
let motionQuery: MediaQueryList | undefined;
const reducedMotion = () =>
  typeof matchMedia === "function" &&
  (motionQuery ??= matchMedia("(prefers-reduced-motion: reduce)")).matches;

// Numbers given communities by size, largest first, as detection does; nodes without one get -1.
function givenCommunities(nodes: readonly MeshNode[]) {
  const index = new Map<string, number>();
  const raw = Int32Array.from(nodes, ({ data: { community } }) => {
    if (community === undefined) return -1;
    if (!index.has(community)) index.set(community, index.size);
    return index.get(community)!;
  });
  const sizes = new Int32Array(index.size);
  for (const g of raw) if (g >= 0) sizes[g]++;
  const order = [...sizes.keys()].sort((a, b) => sizes[b] - sizes[a] || a - b);
  const rank = new Int32Array(index.size);
  order.forEach((g, k) => (rank[g] = k));
  return raw.map((g) => (g < 0 ? -1 : rank[g]));
}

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
    const c = saved.communities;
    if (
      c &&
      (typeof c !== "object" ||
        Array.isArray(c) ||
        Object.values(c).some((name) => typeof name !== "string"))
    )
      delete saved.communities;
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
  start: Point;
  offset: Point;
  moved: boolean;
} & ({ index: number } | { region: Region; viewport: Viewport });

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
  // Freshly placed nodes pop in; until they are all out, drawing and hit tests use its veil.
  private reveal = new MeshReveal();
  private built: {
    nodes: readonly MeshNode[];
    edges: readonly MeshEdge[];
    communities: boolean;
    resolution: number;
    detect: boolean;
  } | null = null;
  // Set while the view moves the camera to follow a reveal; any other move is the user's.
  private steering = false;
  private steered = false;
  private radius = new Float64Array(0);
  private degree = new Float64Array(0);
  private matched: Uint8Array | null = null;
  private forced = new Set<number>();
  private highlighted = new Uint8Array(0);
  private labelWidth = new Map<string, number>();
  // Category colours by key, cleared with the topology.
  private categoryColors = new Map<string, string>();

  private hovered = -1;
  private lastTap: { index: number; time: number } | null = null;
  private drag: Drag | null = null;
  private overview = false;
  private far = false;
  private hoveredRegion = -1;
  private members: number[][] = [];
  private communities = new CommunityRegions();
  private atlas: MeshAtlas | null = null;
  // Outlines around each region's communities, and the communities themselves, for the current frame.
  private territories: RegionFrame[] = [];
  private places: RegionFrame[] = [];
  private neighborhoods: ReturnType<typeof meshNeighborhoods> | null = null;
  private neighborhoodLinks: ReturnType<typeof meshNeighborhoodLinks> | null =
    null;
  private bundleGeometry = -1;
  private neighborhoodCenters: {
    x: number;
    y: number;
    group: number;
    dx: number;
    dy: number;
    count: number;
  }[] = [];
  private drawn = new Int32Array(0);
  private drawnCount = 0;
  private drawnEdges: number[] = [];
  private picked = new Uint8Array(0);
  // Selected nodes for the current frame.
  private chosen = new Uint8Array(0);
  private lit = new Uint8Array(0);
  private secondHop = new Uint8Array(0);
  private charted = new Uint8Array(0);
  private edgeBatches: number[][] = [];
  private edgeOrder: number[] = [];
  private dots = new Map<
    string,
    { color: string; dim: boolean; list: number[] }
  >();
  private regionLinks: {
    links: CommunityRegions["links"];
    frames: RegionFrame[];
    segments: number[];
    pairs: number[];
    indices: Map<number, number>;
  } | null = null;
  private rings: number[] = [];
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
  // The communities and edges the engine last laid out; a topology change moves on from them.
  private laidOut: {
    group: Int32Array | null;
    edges: readonly MeshEdge[];
  } | null = null;
  // Nodes excluded from their new community's outline while they travel.
  private journey: Uint8Array | null = null;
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
          if (this.reveal.active && !this.steering) this.fitted = true;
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
      (options.communities &&
        (old.resolution !== options.resolution ||
          old.detectCommunities !== options.detectCommunities));
    if (restore || pending || (regroup && !this.pending)) {
      this.endDrag();
      this.pending = null;
      if (restore) {
        this.lastTap = null;
        this.place(snapshot, undefined, undefined, true);
      } else this.place(null, pending?.before, regroup ? 0.5 : undefined);
    } else {
      if (!regroup && old.overview !== options.overview) {
        this.chart();
        if (!this.pending) this.engine.setRelations(this.atlas?.relations);
      }
      if (regroup) this.build(this.nodes, this.edges);
      if (!this.pending && old.layout !== options.layout)
        this.engine.setLayout(options.layout, 0.4);
      if (old.decorations.radar !== options.decorations.radar)
        this.communities.invalidate();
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

  // Writes resting positions into the store, e.g. before fitting the view.
  flush() {
    clearTimeout(this.syncTimer);
    this.syncTimer = 0;
    this.lastSync = performance.now();
    const { radius, ready } = this.engine;
    const { x, y } = this.engine.resting();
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

  private positions({ x, y }: Pick<MeshEngine, "x" | "y"> = this.engine) {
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

  // Streamed groups draw before placement finishes.
  private drawable() {
    const { x, ready, placing } = this.engine;
    return (
      (ready || placing) && !this.pending && x.length === this.nodes.length
    );
  }

  private get veil() {
    return this.reveal.active ? this.reveal.veil : this.hidden;
  }

  // Regions and neighbourhood links follow the veil.
  private veilChanged() {
    this.communities.invalidate(true);
    this.neighborhoodLinks = null;
    this.bundleGeometry = -1;
  }

  snapshot(): MeshSnapshot | null {
    if (!this.placed()) return null;
    return {
      positions: this.positions(this.engine.resting()),
      communities: this.options.communities
        ? Object.fromEntries(
            this.nodes.flatMap(({ id }, i) =>
              this.group[i] < 0 ? [] : [[id, this.groupNames[this.group[i]]]],
            ),
          )
        : undefined,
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

  // Drawn edge under a client (viewport) point, unless a node covers it.
  edgeAt(clientX: number, clientY: number) {
    if (!this.placed() || this.overview) return null;
    const point = this.local({ clientX, clientY });
    const index = this.indexAt(point) < 0 ? this.edgeIndexAt(point) : -1;
    return index >= 0 ? this.edges[index] : null;
  }

  // Nodes of the community whose outline is under a client (viewport) point.
  communityAt(clientX: number, clientY: number, includeMerged = false) {
    if (!this.placed() || !this.options.communities) return null;
    const groups = this.regionAt(this.local({ clientX, clientY }))?.region
      .groups;
    return groups && (includeMerged || groups.length === 1)
      ? groups.flatMap((g) => this.members[g].map((i) => this.nodes[i]))
      : null;
  }

  // The lines on screen; zoomed out, one line can stand for many edges.
  lines(): MeshLine[] {
    if (!this.drawable()) return [];
    const { edges, es, et, group, veil, overview } = this;
    const { x, y } = this.engine;
    const {
      size,
      viewport: { x: vx, y: vy, zoom },
    } = this.store.getState();
    if (!size.width || !size.height) return [];
    const left = -vx / zoom,
      top = -vy / zoom;
    const right = (size.width - vx) / zoom,
      bottom = (size.height - vy) / zoom;
    const visible = (k: number) =>
      es[k] >= 0 &&
      et[k] >= 0 &&
      !veil[es[k]] &&
      !veil[et[k]] &&
      edges[k].data?.shown !== false;
    const lines: MeshLine[] = [];
    const add = (
      ax: number,
      ay: number,
      bx: number,
      by: number,
      edges: MeshEdge[],
    ) => {
      if (inViewport(ax, ay, bx, by, left, top, right, bottom))
        lines.push({ from: { x: ax, y: ay }, to: { x: bx, y: by }, edges });
    };
    const links = this.options.focus ? null : this.neighborhoodLinks;
    const bundled = !overview && zoom < NEIGHBORHOOD_DETAIL;
    for (const k of this.drawnEdges) {
      if (!visible(k)) continue;
      const a = es[k],
        b = et[k];
      const represented = bundled ? undefined : links?.representatives.get(k);
      add(
        x[a],
        y[a],
        x[b],
        y[b],
        represented?.filter(visible).map((e) => edges[e]) ?? [edges[k]],
      );
    }
    if (overview)
      this.communities.hairSegments.forEach((value, i, segments) => {
        if (i % 5 === 0 && visible(value))
          add(
            segments[i + 1],
            segments[i + 2],
            segments[i + 3],
            segments[i + 4],
            [edges[value]],
          );
      });
    if (links && bundled)
      this.visitNeighborhoodSegments(
        zoom,
        left - 40 / zoom,
        top - 40 / zoom,
        right + 40 / zoom,
        bottom + 40 / zoom,
        (ax, ay, bx, by, bundle) => {
          const represented = bundle.filter(visible).map((k) => edges[k]);
          if (represented.length) add(ax, ay, bx, by, represented);
        },
      );

    if (!overview && !this.linksRegions(zoom)) return lines;
    if (this.atlas && !this.options.overviewLinks) return lines;
    const { segments, pairs, indices, frames } = this.regionLinkSegments();
    const stride = frames.length;
    const between = new Map<number, MeshEdge[]>(pairs.map((key) => [key, []]));
    edges.forEach((edge, k) => {
      if (!visible(k)) return;
      const ga = group[es[k]],
        gb = group[et[k]];
      const find = (a?: number, b?: number) =>
        a === undefined || b === undefined || a === b
          ? undefined
          : between.get(Math.min(a, b) * stride + Math.max(a, b));
      const represented =
        find(indices.get(ga), indices.get(gb)) ??
        (this.atlas && ga >= 0 && gb >= 0
          ? find(
              indices.get(this.atlas.territoryOf(ga)),
              indices.get(this.atlas.territoryOf(gb)),
            )
          : undefined);
      represented?.push(edge);
    });
    pairs.forEach((key, i) => {
      const p = i * 5,
        represented = between.get(key)!;
      if (represented.length)
        add(
          segments[p],
          segments[p + 1],
          segments[p + 2],
          segments[p + 3],
          represented,
        );
    });
    return lines;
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
    // Placing a document built while its snapshot loaded reuses the communities found then.
    const { communities, resolution, detectCommunities } = this.options;
    const built = this.built;
    if (
      built?.nodes === nodes &&
      built.edges === edges &&
      built.communities === communities &&
      built.resolution === resolution &&
      built.detect === detectCommunities
    ) {
      this.chart();
      return void this.derive();
    }
    this.built = {
      nodes,
      edges,
      communities,
      resolution,
      detect: detectCommunities,
    };
    const index = new Map(nodes.map((n, i) => [n.id, i]));
    this.indexEdges(index, edges);
    if (communities) {
      // Groups similar nodes by the links between them, as Gamma's community detection does.
      const group = detectCommunities
        ? detectMeshCommunities(
            nodes.length,
            edges.flatMap((e, k) =>
              this.es[k] < 0 ||
              this.et[k] < 0 ||
              e.data?.learned ||
              e.data?.kind === "closest"
                ? []
                : [
                    {
                      source: this.es[k],
                      target: this.et[k],
                      weight: meshRanking(e.data),
                    },
                  ],
            ),
            resolution,
          )
        : givenCommunities(nodes);
      // Lone nodes stay ungrouped, so community placement only handles real groups.
      const sizes = new Int32Array(nodes.length + 1);
      for (const g of group) if (g >= 0) sizes[g]++;
      let count = 0;
      while (count < sizes.length && sizes[count] > 1) count++;
      this.group = group.map((g) => (g >= 0 && g < count ? g : -1));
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
    [this.adjStart, this.adj] = this.adjacency(
      (k) => edges[k].data?.pull !== false,
    );
    [this.shownStart, this.shown] = this.adjacency(
      (k) => edges[k].data?.shown !== false,
    );
    this.communities.invalidate(true);
    this.categoryColors.clear();
    this.members = this.groupNames.map(() => []);
    this.group.forEach((g, i) => this.members[g]?.push(i));
    this.rebuildNeighborhoods();
    this.derive();
    this.nameGroups();
    this.chart();
  }

  // Resolves the given overview for the current communities.
  private chart() {
    const { overview, communities, detectCommunities } = this.options;
    this.territories = [];
    this.regionLinks = null;
    this.atlas =
      overview && communities && !detectCommunities && this.members.length
        ? new MeshAtlas(
            overview,
            this.members.map(([i]) => this.nodes[i]?.data.community),
          )
        : null;
  }

  private indexEdges(
    index: ReadonlyMap<string, number>,
    edges: readonly MeshEdge[],
  ) {
    this.es = Int32Array.from(edges, (e) => index.get(e.source) ?? -1);
    this.et = Int32Array.from(edges, (e) => index.get(e.target) ?? -1);
  }

  private rebuildNeighborhoods() {
    const { edges } = this;
    this.neighborhoods =
      this.options.communities && this.members.length
        ? meshNeighborhoods(this.group, this.members, this.es, this.et, edges)
        : null;
    this.neighborhoodLinks = null;
    this.bundleGeometry = -1;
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

  // Moves a placed map on to its new communities, or returns null when it has none to move on from.
  private planUpdate(
    x: Float64Array,
    y: Float64Array,
    placed: Uint8Array,
    pinned: Uint8Array,
    saved: MeshSnapshot | null,
  ) {
    const { nodes, edges, group, es, et, engine, laidOut, journey } = this;
    const n = nodes.length;
    let before: Int32Array;
    if (saved) {
      const { communities } = saved;
      if (!communities) return null;
      const ids = new Map<string, number>();
      before = Int32Array.from(nodes, ({ id }) => {
        const name = Object.hasOwn(communities, id) ? communities[id] : null;
        if (name === null) return -1;
        if (!ids.has(name)) ids.set(name, ids.size);
        return ids.get(name)!;
      });
    } else {
      const old = laidOut?.group;
      if (!old || !engine.ready) return null;
      before = Int32Array.from(
        nodes,
        ({ id }) => old[engine.index.get(id) ?? -1] ?? -1,
      );
    }
    let known = 0;
    for (const p of placed) known += p;
    // A mostly different map has too little to move on from.
    if (known < n / 2) return null;

    const hanging = new Uint8Array(n);
    const inner: number[] = [];
    edges.forEach(({ data }, k) => {
      const a = es[k],
        b = et[k];
      if (a < 0 || b < 0 || !meshPulls(data)) return;
      if (data?.kind !== "closest") inner.push(k);
      else if (group[a] < 0) hanging[a] = 1;
    });
    const changed = new Set<number>();
    if (!saved && laidOut!.edges !== edges) {
      const strength = ({ data }: MeshEdge) =>
        `${data?.kind ?? "mutual"} ${meshRanking(data)} ${meshSimilarity(data)}`;
      const old = new Map(
        laidOut!.edges.flatMap((edge) =>
          meshPulls(edge.data)
            ? [[`${edge.source}\n${edge.target}`, edge] as [string, MeshEdge]]
            : [],
        ),
      );
      const touch = (edge: MeshEdge, a?: number, b?: number) => {
        if (a === undefined || b === undefined || !placed[a] || !placed[b])
          return;
        if (
          edge.data?.kind !== "closest" &&
          before[a] >= 0 &&
          before[a] === before[b] &&
          group[a] !== group[b]
        )
          return;
        changed.add(a);
        if (edge.data?.kind !== "closest") changed.add(b);
      };
      edges.forEach((edge, k) => {
        if (!meshPulls(edge.data) || es[k] < 0 || et[k] < 0) return;
        const key = `${edge.source}\n${edge.target}`;
        const previous = old.get(key);
        old.delete(key);
        if (!previous || strength(previous) !== strength(edge))
          touch(edge, es[k], et[k]);
      });
      if (old.size) {
        const index = new Map(nodes.map(({ id }, i) => [id, i]));
        for (const edge of old.values())
          touch(edge, index.get(edge.source), index.get(edge.target));
      }
    }
    const plan = planMeshTransition({
      x,
      y,
      radius: this.radius,
      group,
      members: this.members,
      before,
      fresh: placed.map((p) => 1 - p),
      pinned,
      hanging,
      travelling:
        journey && engine.travelling && !saved
          ? Uint8Array.from(
              nodes,
              ({ id }) => journey[engine.index.get(id) ?? -1] ?? 0,
            )
          : undefined,
      links: {
        source: Int32Array.from(inner, (k) => es[k]),
        target: Int32Array.from(inner, (k) => et[k]),
        weight: Float64Array.from(inner, (k) => meshRanking(edges[k].data)),
      },
      changed,
      layout: this.options.layout,
      padding: COMMUNITY_PADDING,
    });
    return { ...plan, hanging };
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
    const { x: oldX, y: oldY } = this.engine.resting();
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
        x[i] = pinned[i] ? engine.x[old] : oldX[old];
        y[i] = pinned[i] ? engine.y[old] : oldY[old];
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
        (k) => this.es[k] >= 0 && this.et[k] >= 0 && meshPulls(edges[k].data),
      );
    const fresh = previous.size === 0;
    const scatter =
      !saved && n > 0 && (fresh || !engine.ready) && placed.every((p) => !p);
    if (!scatter && this.reveal.active) {
      this.reveal.stop();
      this.veilChanged();
    }
    if (restore && saved?.viewport) {
      this.store.setViewport(saved.viewport);
      this.fitted = true;
    } else if (fresh) this.fitted = false;

    const plan =
      options.communities && !scatter && n > 0
        ? this.planUpdate(x, y, placed, pinned, restore ? saved : null)
        : null;
    // Nodes set off from where they are drawn right now; new ones appear in their place.
    const animate =
      plan && !restore && !options.frozen && !reducedMotion() && engine.ready;
    let startX = plan?.x ?? x;
    let startY = plan?.y ?? y;
    if (animate) {
      const live = (xs: Float64Array, to: Float64Array) =>
        to.map((value, i) =>
          placed[i] ? (xs[previous.get(nodes[i].id) ?? -1] ?? value) : value,
        );
      startX = live(engine.x, plan.x);
      startY = live(engine.y, plan.y);
    }
    const transition =
      animate &&
      (plan.x.some(
        (value, i) =>
          Math.abs(value - startX[i]) > 0.05 ||
          Math.abs(plan.y[i] - startY[i]) > 0.05,
      ) ||
        plan.wake.some((i) => placed[i] && !pinned[i] && plan.hanging[i]))
        ? plan
        : null;
    this.journey = transition?.solo ?? null;
    this.laidOut = { group: options.communities ? this.group : null, edges };
    const repair = plan
      ? [...new Set([...missing, ...plan.wake])]
      : missing.length && (restore || (!fresh && missing.length <= 48))
        ? missing
        : [];
    engine.setGraph({
      ids: nodes.map((n) => n.id),
      x: startX,
      y: startY,
      radius: this.radius,
      group: this.group,
      neighborhood:
        this.neighborhoods?.neighborhood ?? new Int32Array(n).fill(-1),
      priority: this.neighborhoods
        ? Uint8Array.from(links, (k) => this.neighborhoods!.priority[k])
        : new Uint8Array(0),
      groupNames: this.groupNames,
      pinned,
      ls: Int32Array.from(links, (k) => this.es[k]),
      lt: Int32Array.from(links, (k) => this.et[k]),
      lsim: Float64Array.from(links, (k) => meshSimilarity(edges[k].data)),
      lrank: Float64Array.from(links, (k) => meshRanking(edges[k].data)),
      lback: Uint8Array.from(links, (k) =>
        edges[k].data?.kind === "closest"
          ? 2
          : edges[k].data?.kind === "backbone"
            ? 1
            : 0,
      ),
      layout: options.layout,
      communities: options.communities,
      relations: this.atlas?.relations,
      preservePositions: !!plan || (!!saved && restore),
      rearrange: scatter,
      keepAlpha: !plan && !fresh && !restore,
      reheat: plan
        ? repair.length
          ? 0.3
          : 0
        : scatter || (saved && restore && !missing.length)
          ? 0
          : (reheat ?? (before ? 0.45 : missing.length ? 0.3 : 0)),
      local: repair.length ? repair : undefined,
      update: plan
        ? {
            moved: nodes.flatMap((_, i) =>
              plan.x[i] !== x[i] || plan.y[i] !== y[i] ? [i] : [],
            ),
            restore,
          }
        : undefined,
      transition: transition
        ? {
            x: transition.x,
            y: transition.y,
            hanging: transition.hanging,
            wake: repair,
          }
        : undefined,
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

  private sameLayoutEdges(
    before: readonly MeshEdge[],
    after: readonly MeshEdge[],
  ) {
    const analytical = before.filter((edge) => meshPulls(edge.data));
    let i = 0;
    for (const edge of after) {
      if (!meshPulls(edge.data)) continue;
      const previous = analytical[i++];
      if (
        !previous ||
        previous.source !== edge.source ||
        previous.target !== edge.target ||
        meshRanking(previous.data) !== meshRanking(edge.data) ||
        meshSimilarity(previous.data) !== meshSimilarity(edge.data) ||
        (previous.data?.kind ?? "mutual") !== (edge.data?.kind ?? "mutual")
      )
        return false;
    }
    return i === analytical.length;
  }

  private documentChanged(
    nodes: readonly MeshNode[],
    edges: readonly MeshEdge[],
  ) {
    const before = this.nodes;
    this.nodes = nodes;
    if (this.syncing) return;
    // Communities only take their names from `group`, so renaming one moves nothing.
    const { communities, detectCommunities } = this.options;
    const nodesChanged =
      nodes.length !== before.length ||
      nodes.some(
        (n, i) =>
          n.id !== before[i].id ||
          (communities
            ? !detectCommunities &&
              n.data.community !== before[i].data.community
            : n.data.group !== before[i].data.group),
      );
    const oldEdges = this.edges;
    this.edges = edges;
    const edgesChanged = edges !== oldEdges;
    if (nodesChanged || edgesChanged) {
      this.endDrag();
      this.hover(-1);
      this.lastTap = null;
      this.drawnCount = 0;
      this.drawnEdges.length = 0;
      const { snapshot } = this.options;
      if (snapshot === "loading" || this.pending) {
        this.pending ??= { before };
        this.engine.pause(true);
        // Placement waits for the snapshot; derived state still follows the document.
        return this.build(nodes, edges);
      }
      if (
        nodesChanged ||
        !this.engine.ready ||
        !this.sameLayoutEdges(oldEdges, edges)
      )
        return this.place(snapshot ?? null, before);
      if (this.laidOut) this.laidOut.edges = edges;
      this.indexEdges(this.engine.index, edges);
      [this.adjStart, this.adj] = this.adjacency(
        (k) => edges[k].data?.pull !== false,
      );
      [this.shownStart, this.shown] = this.adjacency(
        (k) => edges[k].data?.shown !== false,
      );
      this.rebuildNeighborhoods();
      this.communities.invalidate(true);
      this.engine.setRadius(this.derive());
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
      if (
        node.data.category !== old.data.category ||
        node.data.group !== old.data.group
      )
        categories = true;
      if (node.data.scores !== old.data.scores) this.communities.invalidate();
    });
    if (labels || (this.options.match && !this.options.matches))
      this.engine.setRadius(this.derive());
    if (categories) this.categoryColors.clear();
    if (this.options.communities && (labels || categories)) this.nameGroups();
    if (pins)
      this.engine.setPins(
        Uint8Array.from(nodes, (n) => (n.data.pinned ? 1 : 0)),
      );
    if (moved.length) {
      if (this.journey) this.communities.invalidate();
      // Undo, nudges and programmatic moves: positions arrive as top-left corners.
      const resting = this.engine.resting();
      const x = resting.x.slice();
      const y = resting.y.slice();
      this.journey = null;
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
    if (
      hidden.length !== this.hidden.length ||
      hidden.some((value, i) => value !== this.hidden[i])
    ) {
      this.communities.invalidate(true);
      this.neighborhoodLinks = null;
      this.bundleGeometry = -1;
    }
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
    const radius = Float64Array.from(degree, (d, i) =>
      options.sizeBy === "uniform"
        ? 5
        : meshRadius(
            options.sizeBy === "weight" ? (nodes[i].data?.weight ?? d) : d,
          ),
    );
    if (
      radius.length !== this.radius.length ||
      radius.some((r, i) => r !== this.radius[i])
    ) {
      this.radius = radius;
      this.communities.invalidate();
    }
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
    if (this.journey && !this.engine.travelling) {
      this.journey = null;
      this.communities.invalidate();
    }
    if (this.pending) return;
    this.trackReveal();
    this.follow(false);
    if (settled) {
      this.flush();
      if (!this.fitted && this.nodes.length) {
        this.fitted = true;
        if (!this.position(this.options.follow ?? ""))
          this.store.fitView({ animate: true });
      }
      if (!this.drag) this.persist();
    } else if (!this.drag?.moved && !this.syncTimer)
      this.syncTimer = window.setTimeout(
        () => this.flush(),
        Math.max(0, SYNC_MS - (performance.now() - this.lastSync)),
      );
  }

  // Pops nodes as the layout places them, keeping the growing map in view until the user moves it.
  private trackReveal() {
    const { engine, reveal } = this;
    const now = performance.now();
    if (engine.placement !== reveal.placement) {
      if (engine.ready && !engine.revealed.length) return;
      reveal.start(engine.placement, this.nodes.length, now, reducedMotion());
      this.steered = false;
    }
    if (!reveal.active) return;
    reveal.add(engine.revealed, now);
    if (engine.ready) reveal.finish(now);
    if (this.fitted || this.drag) return;
    const { width, height } = this.store.getState().size;
    let left = Infinity,
      top = Infinity,
      right = -Infinity,
      bottom = -Infinity;
    for (let i = 0; i < this.nodes.length; i++) {
      if (!reveal.placed(i) || this.hidden[i]) continue;
      const r = this.radius[i];
      left = Math.min(left, engine.x[i] - r);
      right = Math.max(right, engine.x[i] + r);
      top = Math.min(top, engine.y[i] - r);
      bottom = Math.max(bottom, engine.y[i] + r);
    }
    if (left === Infinity || !width || !height) return;
    const padding = 48;
    const zoom = this.store.clampZoom(
      Math.min(
        1,
        (width - padding * 2) / Math.max(1, right - left),
        (height - padding * 2) / Math.max(1, bottom - top),
      ),
    );
    const current = this.store.getState().viewport;
    // Ease towards the fit so the camera pulls back smoothly as groups arrive.
    const k = this.steered && !reducedMotion() ? 0.25 : 1;
    const nextZoom = current.zoom * (zoom / current.zoom) ** k;
    const cx = (left + right) / 2,
      cy = (top + bottom) / 2;
    const centreX = (width / 2 - current.x) / current.zoom;
    const centreY = (height / 2 - current.y) / current.zoom;
    const px = centreX + (cx - centreX) * k,
      py = centreY + (cy - centreY) * k;
    this.steering = true;
    this.store.setViewport({
      zoom: nextZoom,
      x: width / 2 - px * nextZoom,
      y: height / 2 - py * nextZoom,
    });
    this.steering = false;
    this.steered = true;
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
      if (this.veil[i]) continue;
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

  private edgeIndexAt(point: { x: number; y: number }) {
    const { x: vx, y: vy, zoom } = this.store.getState().viewport;
    const { x, y } = this.engine;
    for (const k of this.drawnEdges) {
      if (this.veil[this.es[k]] || this.veil[this.et[k]]) continue;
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
      const ex = ax + dx * t - point.x;
      const ey = ay + dy * t - point.y;
      if (ex * ex + ey * ey < 36) return k;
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
    const index = this.overview ? -1 : this.indexAt(point);
    const edge = index < 0 && !this.overview ? this.edgeIndexAt(point) : -1;
    if (
      index < 0 &&
      edge < 0 &&
      (this.overview || this.options.backgroundDrag) &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      const hit = this.regionAt(point);
      if (
        hit &&
        this.options.communities &&
        (this.overview || this.canDragRegion(hit.region))
      ) {
        event.preventDefault();
        this.root.focus({ preventScroll: true });
        const { region } = hit;
        const world = this.store.screenToWorld(point);
        this.drag = {
          pointer: event.pointerId,
          region,
          start: point,
          offset: {
            x: world.x - (this.engine.groupX[region.groups[0]] ?? 0),
            y: world.y - (this.engine.groupY[region.groups[0]] ?? 0),
          },
          moved: false,
          viewport: this.store.getState().viewport,
        };
        this.root.setPointerCapture(event.pointerId);
        if (this.canDragRegion(region)) this.root.style.cursor = "grabbing";
        return;
      }
      if (hit && this.overview) {
        event.preventDefault();
        this.store.centerOn(
          { x: hit.region.shape.x + hit.dx, y: hit.region.shape.y + hit.dy },
          { zoom: 1.25, animate: true },
        );
        return;
      }
    }
    if (this.overview) return;
    const additive = event.shiftKey || event.metaKey || event.ctrlKey;
    if (index < 0) {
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
      if (event.buttons || this.ignore(event)) return this.hover(-1);
      const point = this.local(event);
      const index = this.overview ? -1 : this.indexAt(point);
      const hit =
        index < 0 && (this.overview || this.options.communities)
          ? this.regionAt(point)
          : undefined;
      return this.hover(
        index,
        hit && (this.overview || this.edgeIndexAt(point) < 0)
          ? hit.region
          : undefined,
      );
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
    if ("region" in drag) {
      if (!this.canDragRegion(drag.region)) {
        // Regions fill most of a distant map, so dragging one moves the view.
        if (drag.region.territory === undefined) return;
        drag.moved = true;
        const { viewport } = drag;
        this.store.setViewport({
          zoom: viewport.zoom,
          x: viewport.x + point.x - drag.start.x,
          y: viewport.y + point.y - drag.start.y,
        });
        return;
      }
      const start = !drag.moved;
      if (start) {
        drag.moved = true;
        this.flush();
        this.store.commit();
      }
      this.engine.dragGroup(
        drag.region.groups[0],
        world.x - drag.offset.x,
        world.y - drag.offset.y,
        drag.offset,
        reducedMotion(),
        start,
      );
      return;
    }
    const start = !drag.moved;
    if (start) {
      drag.moved = true;
      this.lastTap = null;
      this.flush();
      this.store.commit();
      this.store.setDragging([this.nodes[drag.index].id]);
    }
    this.engine.drag(
      drag.index,
      world.x - drag.offset.x,
      world.y - drag.offset.y,
      start,
      reducedMotion(),
    );
    this.invalidate();
  }

  private pointerUp(event: PointerEvent) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointer) return;
    event.preventDefault();
    const point = this.local(event);
    const hit =
      "region" in drag &&
      !drag.moved &&
      event.type === "pointerup" &&
      !this.options.follow &&
      Math.hypot(point.x - drag.start.x, point.y - drag.start.y) <
        DRAG_THRESHOLD
        ? this.regionAt(drag.start)
        : undefined;
    if (drag.moved) this.flush();
    this.endDrag();
    if ("region" in drag) {
      if (hit?.region.main) this.openRegion(hit.region.main);
      else if (hit && this.overview)
        this.store.centerOn(
          { x: hit.region.shape.x + hit.dx, y: hit.region.shape.y + hit.dy },
          {
            zoom: hit.region.groups.length > 1 ? GROUP_DRILL_ZOOM : 1.25,
            animate: true,
          },
        );
      return;
    }
    if (
      !drag.moved ||
      ("index" in drag &&
        this.options.communities &&
        this.group[drag.index] >= 0)
    )
      return;
    this.persist();
  }

  private endDrag() {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    this.root.style.cursor = "";
    this.hovered = this.hoveredRegion = -1;
    if (this.root.hasPointerCapture(drag.pointer))
      this.root.releasePointerCapture(drag.pointer);
    if (drag.moved) {
      if ("region" in drag) {
        if (this.canDragRegion(drag.region)) this.engine.releaseGroup();
      } else {
        this.engine.release(drag.index);
        this.store.setDragging([]);
      }
    }
    this.invalidate();
  }

  // Zooms in until the region fills the view and its communities can be told apart.
  private openRegion({ left, right, top, bottom }: Region["shape"]) {
    const { width, height } = this.store.getState().size;
    this.store.centerOn(
      { x: (left + right) / 2, y: (top + bottom) / 2 },
      {
        zoom: Math.min(
          1,
          Math.max(
            0.9 * Math.min(width / (right - left), height / (bottom - top)),
            this.atlas?.detailZoom() ?? 0,
          ),
        ),
        animate: true,
      },
    );
  }

  private canDragRegion(region: Region) {
    return (
      this.options.backgroundDrag &&
      region.groups.length === 1 &&
      this.members[region.groups[0]].every((i) => !this.nodes[i].data.pinned)
    );
  }

  private regionAt(point: Point) {
    return this.communities.at(this.store.screenToWorld(point));
  }

  private hover(index: number, region?: Region) {
    const group = region?.groups[0] ?? -1;
    const cursor =
      index >= 0 ||
      (region && this.options.communities && this.canDragRegion(region))
        ? "grab"
        : region && this.overview
          ? "pointer"
          : "";
    if (this.root.style.cursor !== cursor) this.root.style.cursor = cursor;
    if (index === this.hovered && group === this.hoveredRegion) return;
    this.hovered = index;
    this.hoveredRegion = group;
    this.invalidate();
  }

  // One line stands for all edges between two communities, without an overview only until the map is close.
  private linksRegions(zoom: number) {
    return (
      this.options.communities &&
      !this.options.focus &&
      (!!this.atlas || zoom < 1.15)
    );
  }

  private overviewAt(zoom: number) {
    return (
      (this.options.communities
        ? !this.options.focus &&
          !this.options.follow &&
          this.groupNames.length > 0
        : this.nodes.length >= OVERVIEW_MIN_NODES &&
          this.groupNames.length > 1) &&
      zoom < (this.overview ? OVERVIEW_EXIT : OVERVIEW_ENTER)
    );
  }

  // ---- Drawing ----

  invalidate() {
    if (!this.frame && !this.paused && !document.hidden)
      this.frame = requestAnimationFrame((time) => {
        this.frame = 0;
        const blending = this.engine.interpolate(time);
        this.draw();
        if (blending) this.invalidate();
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
    return key ? this.categoryColor(key) : "var(--muted-foreground)";
  }

  private categoryColor(key: string) {
    let color = this.categoryColors.get(key);
    if (color === undefined)
      this.categoryColors.set(key, (color = meshCategoryColor(key)));
    return color;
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
    if (!this.drawable() || !width || !height) return;
    const now = performance.now();
    if (this.reveal.update(now, this.hidden)) this.veilChanged();
    if (this.reveal.active) this.invalidate();

    const { x: vx, y: vy, zoom } = state.viewport;
    this.overview =
      this.overviewAt(zoom) && !(this.drag && "index" in this.drag);
    engine.simplify(this.overview);
    // Given regions replace the blobs that nearby communities otherwise merge into.
    const regions = !!this.atlas?.hasRegions;
    let far =
      options.communities &&
      this.overview &&
      !regions &&
      zoom < (this.far ? GROUPS_EXIT : GROUPS_ENTER);
    ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, dpr * vx, dpr * vy);
    ctx.lineCap = "round";
    const frame = options.onDraw && this.drawFrame(zoom, state.viewport);
    if (this.overview || options.communities)
      this.communities.prepare(
        zoom,
        far,
        engine,
        this.regionInput(),
        options.decorations.radar,
        this.overview,
      );
    else if (this.communities.displayed.length) this.communities.displayed = [];
    this.places = this.communities.displayed;
    this.territories = [];
    if (this.atlas && regions && !options.focus) {
      const width = this.atlas.communityWidth(this.places, engine.geometry);
      far = this.overview && this.atlas.farAt(zoom, width, this.far);
      const { alone, territories } = this.atlas.outlines(
        this.places,
        options.layout.communityGap,
        engine,
        now,
      );
      this.territories = territories;
      if (far) this.communities.displayed = [...territories, ...alone];
      if (this.atlas.stale) this.invalidate();
    }
    if (far !== this.far) this.communities.resetPairs();
    this.far = far;
    if (this.overview)
      return this.drawOverview(dpr, zoom, vx, vy, width, height, frame);
    const linked = this.linksRegions(zoom);
    if (linked && this.atlas) this.drawAtlasLinks(zoom);
    this.drawTerritories(zoom);
    this.drawRegions(
      zoom,
      false,
      -vx / zoom,
      -vy / zoom,
      (width - vx) / zoom,
      (height - vy) / zoom,
    );
    if (linked && !this.atlas) this.drawRegionLinks(zoom, true);

    const margin = 40 / zoom;
    const left = -vx / zoom - margin;
    const top = -vy / zoom - margin;
    const right = (width - vx) / zoom + margin;
    const bottom = (height - vy) / zoom + margin;
    const inView = (i: number) =>
      x[i] >= left && x[i] <= right && y[i] >= top && y[i] <= bottom;

    const selection = state.selection;
    const topology = this.neighborhoods;
    const sparse =
      topology && !options.focus
        ? (this.neighborhoodLinks ??= meshNeighborhoodLinks(
            topology,
            (k) =>
              !this.veil[this.es[k]] &&
              !this.veil[this.et[k]] &&
              edges[k].data?.shown !== false,
          ))
        : null;
    const bundled = sparse && zoom < NEIGHBORHOOD_DETAIL;
    const representatives =
      sparse && !bundled ? sparse.representatives : undefined;
    if (bundled) this.drawNeighborhoodLinks(zoom, left, top, right, bottom);
    if (this.picked.length !== n) {
      this.picked = new Uint8Array(n);
      this.chosen = new Uint8Array(n);
      this.lit = new Uint8Array(n);
      this.secondHop = new Uint8Array(n);
      this.charted = new Uint8Array(n);
    }
    const picked = this.picked.fill(0);
    const chosen = this.chosen.fill(0);
    const anyNode = selection.nodes.size > 0;
    const anyEdge = selection.edges.size > 0;
    for (let i = 0; i < n; i++) {
      if (anyNode && selection.nodes.has(nodes[i].id)) chosen[i] = 1;
      if (chosen[i] || this.matched?.[i] || this.highlighted[i]) picked[i] = 1;
    }
    if (anyEdge)
      this.edges.forEach((edge, k) => {
        if (!selection.edges.has(edge.id)) return;
        if (this.es[k] >= 0) picked[this.es[k]] = 1;
        if (this.et[k] >= 0) picked[this.et[k]] = 1;
      });
    const hovered =
      this.hovered >= 0 && !this.hidden[this.hovered] ? this.hovered : -1;
    let lit: Uint8Array | null = null;
    let secondHop: Uint8Array | null = null;
    if (options.hoverHighlight && hovered >= 0) {
      lit = this.lit.fill(0);
      secondHop = this.secondHop.fill(0);
      lit[hovered] = 1;
      for (
        let p = this.shownStart[hovered];
        p < this.shownStart[hovered + 1];
        p++
      ) {
        const neighbor = this.shown[p];
        if (this.hidden[neighbor] || lit[neighbor]) continue;
        lit[neighbor] = 1;
        for (
          let q = this.shownStart[neighbor];
          q < this.shownStart[neighbor + 1];
          q++
        )
          secondHop[this.shown[q]] = 1;
      }
    }
    const highlight =
      this.matched && options.searchMode === "highlight" ? this.matched : null;

    // Visible nodes, collected before drawing so decorations can sit under the dots.
    if (this.drawn.length < n) this.drawn = new Int32Array(n);
    this.drawnCount = 0;
    for (let i = 0; i < n; i++)
      if (!this.veil[i] && inView(i)) this.drawn[this.drawnCount++] = i;

    // Edges, batched by colour, width and dimming.
    const { edgeBatches, edgeOrder } = this;
    for (const key of edgeOrder) edgeBatches[key].length = 0;
    edgeOrder.length = 0;
    this.drawnEdges.length = 0;
    for (let k = 0; k < edges.length; k++) {
      const a = this.es[k];
      const b = this.et[k];
      if (
        a < 0 ||
        b < 0 ||
        this.veil[a] ||
        this.veil[b] ||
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
      const data = edges[k].data;
      const selected = anyEdge && selection.edges.has(edges[k].id);
      const incident = chosen[a] === 1 || chosen[b] === 1;
      const revealed = selected || incident || a === hovered || b === hovered;
      const internal = this.group[a] >= 0 && this.group[a] === this.group[b];
      if (
        sparse &&
        internal &&
        !revealed &&
        !sparse.shown.has(k) &&
        !representatives?.has(k)
      )
        continue;
      if (
        linked &&
        this.group[a] >= 0 &&
        this.group[b] >= 0 &&
        this.group[a] !== this.group[b] &&
        !revealed &&
        (this.atlas || (!picked[a] && !picked[b]))
      )
        continue;
      this.drawnEdges.push(k);
      let width = 1 + meshWeight(data) * 2;
      if (selected) width += 0.5;
      // The nearer endpoint determines the edge highlight, even in cycles.
      let color = 3;
      let alpha = 1;
      if (!selected && !(sparse && incident)) {
        if (lit && (lit[a] || lit[b])) {
          if (a !== hovered && b !== hovered) alpha = 0.4;
        } else if (secondHop && (secondHop[a] || secondHop[b])) {
          alpha = 0.2;
        } else {
          if (lit) alpha = 0.25;
          color =
            data?.kind === "backbone" ||
            (options.communities && this.group[a] !== this.group[b])
              ? 2
              : !data?.learned && (data?.coverage ?? 1) < 0.55
                ? 1
                : 0;
        }
      }
      if (
        !selected &&
        !(sparse && revealed) &&
        highlight &&
        !(highlight[a] && highlight[b])
      )
        alpha = Math.min(alpha, 0.25);
      const dashed = data?.kind === "closest";
      if (dashed && color === 2) color = 0;
      // Pack half-pixel widths, dashes, four colours and opacity in five-percent steps.
      const key =
        Math.round(width * 2) * 256 +
        (dashed ? 128 : 0) +
        color * 32 +
        Math.round(alpha * 20);
      const batch = (edgeBatches[key] ??= []);
      if (!batch.length) edgeOrder.push(key);
      batch.push(x[a], y[a], x[b], y[b]);
    }
    let dashed = false;
    for (const key of edgeOrder) {
      const coords = edgeBatches[key];
      ctx.strokeStyle = colors.get(edgeColors[(key >> 5) & 3]);
      const width = Math.max((key >> 8) / 2, 0.6 / zoom);
      ctx.lineWidth = width;
      const nextDash = (key & 128) !== 0;
      if (dashed || nextDash)
        ctx.setLineDash(nextDash ? [width * 1.5, width * 2.5] : []);
      dashed = nextDash;
      ctx.globalAlpha = (key & 31) / 20;
      ctx.beginPath();
      for (let p = 0; p < coords.length; p += 4) {
        ctx.moveTo(coords[p], coords[p + 1]);
        ctx.lineTo(coords[p + 2], coords[p + 3]);
      }
      ctx.stroke();
    }
    if (dashed) ctx.setLineDash([]);

    ctx.globalAlpha = 1;
    if (frame) this.drawOverlay("under", frame);

    const { glow, radar, images } = options.decorations;
    const art = glow || radar || images ? this.decorated(lit, hovered) : [];
    const charted = this.drawDecorations(art, zoom, picked, lit, highlight);

    // Dots, batched by colour and dimming.
    const { dots, rings } = this;
    rings.length = 0;
    for (const batch of dots.values()) batch.list.length = 0;
    for (let k = 0; k < this.drawnCount; k++) {
      const i = this.drawn[k];
      const dim = lit !== null && !lit[i];
      const color = this.nodeColor(i, !!picked[i]);
      const key = dim ? `${color}|1` : color;
      let batch = dots.get(key);
      if (!batch) dots.set(key, (batch = { color, dim, list: [] }));
      batch.list.push(i);
      if (nodes[i].data.pinned) rings.push(i);
    }
    const minRadius = 1 / zoom;
    for (const [key, { color, dim, list }] of dots) {
      if (!list.length) {
        dots.delete(key);
        continue;
      }
      ctx.fillStyle = colors.get(color);
      ctx.globalAlpha = dim ? 0.3 : 1;
      ctx.beginPath();
      for (const i of list)
        dot(
          ctx,
          x[i],
          y[i],
          Math.max(this.radius[i], minRadius) * this.reveal.scale(i, now),
          zoom,
        );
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
    const busy =
      this.drag?.moved || performance.now() - this.lastViewport < 200;
    const ranked: { i: number; rank: number }[] = [];
    for (let k = 0; k < this.drawnCount; k++) {
      const i = this.drawn[k];
      const rank =
        i === hovered
          ? 4
          : this.chosen[i]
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
    const charted = this.charted.fill(0);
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
      ctx.globalAlpha = alpha;
      ctx.drawImage(image, x[i] - r, y[i] - r, r * 2, r * 2);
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
          : this.chosen[i] || this.highlighted[i]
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

  private regionInput() {
    const { nodes, edges, group, veil: hidden, radius, es, et, members } = this;
    const travelling = this.engine.travelling
      ? (this.journey ?? undefined)
      : undefined;
    return {
      nodes,
      edges,
      group,
      hidden,
      travelling,
      radius,
      es,
      et,
      members,
    };
  }

  // The region whose outline the pointer is on, while it is drawn.
  private hotRegion() {
    const group =
      this.drag && "region" in this.drag
        ? this.drag.region.groups[0]
        : this.hoveredRegion;
    return group < 0
      ? undefined
      : this.communities.displayed.find(({ region }) =>
          region.groups.includes(group),
        )?.region;
  }

  // Links run behind communities and regions, so one that passes others on its way doesn't seem to join them.
  private drawAtlasLinks(zoom: number) {
    const { ctx } = this;
    if (!this.options.overviewLinks) return;
    const { segments, pairs, frames } = this.regionLinkSegments();
    if (!segments.length) return;
    const hot = this.hotRegion();
    const reach = Math.max(200, this.options.layout.communityGap * 4);
    const layer = (regions: boolean) => {
      ctx.strokeStyle = this.colors.get(
        regions ? "var(--foreground)" : "var(--muted-foreground)",
      );
      pairs.forEach((key, i) => {
        const a = frames[Math.floor(key / frames.length)].region,
          b = frames[key % frames.length].region;
        if (
          (a.territory !== undefined && b.territory !== undefined) !== regions
        )
          return;
        const p = i * 5;
        const strength = segments[p + 4];
        const touched = !!hot && (a === hot || b === hot);
        // The farther apart two similar groups ended up, the less their link may cover.
        const length = Math.hypot(
          segments[p + 2] - segments[p],
          segments[p + 3] - segments[p + 1],
        );
        const fade = Math.min(1, Math.max(0.3, reach / length));
        ctx.globalAlpha = touched
          ? 0.9
          : (0.2 + 0.45 * strength) * fade * (hot ? 0.45 : 1);
        ctx.lineWidth = (1 + strength * (regions ? 5 : 2.5)) / zoom;
        ctx.beginPath();
        ctx.moveTo(segments[p], segments[p + 1]);
        ctx.lineTo(segments[p + 2], segments[p + 3]);
        ctx.stroke();
      });
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "destination-out";
      for (const { region, dx, dy } of regions
        ? this.territories
        : this.communities.displayed) {
        ctx.translate(dx, dy);
        ctx.fill(region.shape.path);
        ctx.translate(-dx, -dy);
      }
      ctx.globalCompositeOperation = "source-over";
    };
    layer(true);
    layer(false);
  }

  private territoryColor(territory: number) {
    return this.colors.get(
      this.options.colorBy === "uniform"
        ? "var(--muted-foreground)"
        : this.categoryColor(
            this.atlas!.labels[territory] ?? this.atlas!.names[territory],
          ),
    );
  }

  // Zoomed out, regions are the map's content; closer up they only back their communities.
  private drawTerritories(zoom: number) {
    const { ctx, far } = this;
    for (const { region } of this.territories) {
      const hot = far && region.groups[0] === this.hoveredRegion;
      ctx.fillStyle = ctx.strokeStyle = far
        ? this.territoryColor(region.territory!)
        : this.colors.get("var(--muted-foreground)");
      ctx.lineJoin = "round";
      ctx.globalAlpha = far ? (hot ? 0.3 : 0.18) : 0.09;
      ctx.fill(region.shape.path);
      ctx.globalAlpha = far ? (hot ? 0.9 : 0.55) : 0.3;
      ctx.lineWidth = (far ? 1.5 : 1) / zoom;
      ctx.stroke(region.shape.path);
    }
    if (far) {
      // Faint communities show what each region is made of.
      ctx.globalAlpha = 0.16;
      for (const { region, dx, dy } of this.places) {
        ctx.fillStyle = this.colors.get("var(--foreground)");
        ctx.translate(dx, dy);
        ctx.fill(region.shape.path);
        ctx.translate(-dx, -dy);
      }
    }
    ctx.globalAlpha = 1;
  }

  private drawRegions(
    zoom: number,
    overview: boolean,
    left: number,
    top: number,
    right: number,
    bottom: number,
  ) {
    const { ctx } = this;
    for (const { region, dx, dy } of this.communities.displayed) {
      const { shape } = region;
      if (region.territory !== undefined) continue;
      if (
        shape.right + dx < left ||
        shape.left + dx > right ||
        shape.bottom + dy < top ||
        shape.top + dy > bottom
      )
        continue;
      const g = region.groups[0];
      const hot =
        g === this.hoveredRegion ||
        (this.drag &&
          "region" in this.drag &&
          this.drag.region.groups[0] === g);
      const color = this.colors.get(
        this.options.colorBy === "uniform" || region.groups.length > 1
          ? "var(--muted-foreground)"
          : this.categoryColor(
              this.options.colorBy === "community"
                ? this.groupNames[g]
                : this.groupLabels[g],
            ),
      );
      ctx.save();
      ctx.translate(dx, dy);
      ctx.lineJoin = "round";
      ctx.globalAlpha = overview ? 0.24 : hot ? 0.13 : 0.06;
      ctx.fillStyle = ctx.strokeStyle = color;
      ctx.fill(shape.path);
      ctx.globalAlpha = overview ? 0.64 : hot ? 0.52 : 0.22;
      ctx.lineWidth = Math.min(1.25 / zoom, COMMUNITY_PADDING / 2);
      ctx.stroke(shape.path);
      if (overview && region.radar) {
        if (shape.contours) ctx.clip(shape.path);
        const r =
          Math.min(shape.right - shape.left, shape.bottom - shape.top) * 0.36;
        drawRadar(
          ctx,
          shape.x,
          shape.y,
          r * 0.2,
          r,
          region.radar,
          color,
          1.5 / zoom,
          0.65,
        );
      }
      ctx.restore();
    }
  }

  private visitNeighborhoodSegments(
    zoom: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    visit: (
      ax: number,
      ay: number,
      bx: number,
      by: number,
      bundle: number[],
    ) => void,
  ) {
    const { engine } = this;
    const { bundles } = this.neighborhoodLinks!;
    if (!bundles.length) return;
    if (engine.geometry !== this.bundleGeometry) {
      this.bundleGeometry = engine.geometry;
      this.neighborhoodCenters = this.neighborhoods!.lists.map((list) => {
        let x = 0,
          y = 0,
          count = 0;
        for (const i of list) {
          if (this.veil[i]) continue;
          x += engine.x[i];
          y += engine.y[i];
          count++;
        }
        const group = this.group[list[0]];
        return {
          x: x / (count || 1),
          y: y / (count || 1),
          group,
          dx: engine.groupX[group] ?? 0,
          dy: engine.groupY[group] ?? 0,
          count,
        };
      });
    }
    for (const { a: from, b: to, edges: bundle } of bundles) {
      const a = this.neighborhoodCenters[from],
        b = this.neighborhoodCenters[to];
      if (!a.count || !b.count) continue;
      const ax = a.x + (engine.groupX[a.group] ?? 0) - a.dx;
      const ay = a.y + (engine.groupY[a.group] ?? 0) - a.dy;
      const bx = b.x + (engine.groupX[b.group] ?? 0) - b.dx;
      const by = b.y + (engine.groupY[b.group] ?? 0) - b.dy;
      if (
        Math.max(ax, bx) < left ||
        Math.min(ax, bx) > right ||
        Math.max(ay, by) < top ||
        Math.min(ay, by) > bottom
      )
        continue;
      const dx = bx - ax,
        dy = by - ay;
      const length = Math.hypot(dx, dy);
      if (length * zoom < 10) continue;
      const start = Math.min(0.28, (12 * Math.sqrt(a.count)) / length);
      const end = Math.min(0.28, (12 * Math.sqrt(b.count)) / length);
      visit(
        ax + dx * start,
        ay + dy * start,
        bx - dx * end,
        by - dy * end,
        bundle,
      );
    }
  }

  private drawNeighborhoodLinks(
    zoom: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
  ) {
    const { ctx } = this;
    if (!this.neighborhoodLinks!.bundles.length) return;
    ctx.strokeStyle = this.colors.get("var(--muted-foreground)");
    ctx.globalAlpha = 0.58;
    this.visitNeighborhoodSegments(
      zoom,
      left,
      top,
      right,
      bottom,
      (ax, ay, bx, by, bundle) => {
        ctx.lineWidth =
          Math.min(3.5, 0.85 + Math.log2(bundle.length) * 0.55) / zoom;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
      },
    );
    ctx.globalAlpha = 1;
  }

  private drawRegionLinks(zoom: number, detail: boolean) {
    const { ctx } = this;
    const { segments } = this.regionLinkSegments();
    ctx.globalAlpha = detail ? 0.27 : 0.58;
    ctx.strokeStyle = this.colors.get(backboneColor);
    for (let p = 0; p < segments.length; p += 5) {
      ctx.lineWidth =
        Math.min(1 + Math.log2(1 + segments[p + 4]) * 0.65, detail ? 3 : 6) /
        zoom;
      ctx.beginPath();
      ctx.moveTo(segments[p], segments[p + 1]);
      ctx.lineTo(segments[p + 2], segments[p + 3]);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  // Link segments between displayed regions, reused while regions and offsets are unchanged.
  private regionLinkSegments() {
    const { atlas } = this;
    // Close up, regions link behind the communities.
    const displayed = this.far
      ? this.communities.displayed
      : [...this.communities.displayed, ...this.territories];
    const links = atlas
      ? atlas.visibleLinks(this.far && atlas.hasRegions, this.hotRegion())
      : this.communities.links;
    const cache = this.regionLinks;
    if (
      cache &&
      cache.links === links &&
      cache.frames.length === displayed.length &&
      displayed.every(
        ({ region, dx, dy }, i) =>
          cache.frames[i].region === region &&
          cache.frames[i].dx === dx &&
          cache.frames[i].dy === dy,
      )
    )
      return cache;
    const indices = new Map<number, number>();
    displayed.forEach(({ region }, i) =>
      region.groups.forEach((g) => indices.has(g) || indices.set(g, i)),
    );
    displayed.forEach(
      ({ region: { territory } }, i) =>
        territory !== undefined && indices.set(-1 - territory, i),
    );
    const stride = displayed.length;
    const merged = new Map<number, number>();
    for (const { a, b, count } of links ?? []) {
      const i = indices.get(a),
        j = indices.get(b);
      if (i === undefined || j === undefined || i === j) continue;
      const key = Math.min(i, j) * stride + Math.max(i, j);
      const sum = merged.get(key) ?? 0;
      merged.set(key, atlas ? Math.max(sum, count) : sum + count);
    }
    const segments: number[] = [];
    const pairs: number[] = [];
    for (const [key, count] of merged) {
      const a = displayed[Math.floor(key / stride)],
        b = displayed[key % stride];
      const from = a.region.main ?? a.region.shape,
        to = b.region.main ?? b.region.shape;
      const x = from.x + a.dx,
        y = from.y + a.dy;
      const dx = to.x + b.dx - x,
        dy = to.y + b.dy - y;
      const start = regionExit(from, dx, dy);
      const reverse = regionExit(to, -dx, -dy);
      if (start === undefined || reverse === undefined) continue;
      const end = 1 - reverse;
      if (start >= end) continue;
      pairs.push(key);
      segments.push(
        x + dx * start,
        y + dy * start,
        x + dx * end,
        y + dy * end,
        count,
      );
    }
    return (this.regionLinks = {
      links,
      frames: displayed,
      segments,
      pairs,
      indices,
    });
  }

  private drawOverview(
    dpr: number,
    zoom: number,
    vx: number,
    vy: number,
    width: number,
    height: number,
    frame?: Omit<MeshDrawFrame, "layer">,
  ) {
    const { ctx, colors } = this;
    this.drawnCount = 0;
    this.drawnEdges.length = 0;
    if (this.atlas) this.drawAtlasLinks(zoom);
    if (frame) this.drawOverlay("under", frame);
    ctx.globalAlpha = 0.45;
    ctx.fillStyle = colors.get(mutedNode);
    if (this.communities.loose) ctx.fill(this.communities.loose);
    if (this.communities.hairs) {
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = 1 / zoom;
      ctx.setLineDash([2 / zoom, 3 / zoom]);
      ctx.stroke(this.communities.hairs);
      ctx.setLineDash([]);
    }
    ctx.globalAlpha = 1;
    if (!this.atlas) this.drawRegionLinks(zoom, false);
    this.drawTerritories(zoom);
    this.drawRegions(
      zoom,
      true,
      -vx / zoom,
      -vy / zoom,
      (width - vx) / zoom,
      (height - vy) / zoom,
    );
    if (frame) this.drawOverlay("over", frame);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = `500 12px ${this.fontFamily()}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    this.labelTerritories(zoom, vx, vy, width, height);
    ctx.font = `500 12px ${this.fontFamily()}`;
    for (const { region, dx, dy } of this.communities.displayed) {
      const { shape } = region;
      if (region.territory !== undefined) continue;
      const x = (shape.x + dx) * zoom + vx,
        y = (shape.y + dy) * zoom + vy;
      if (x < 0 || x > width || y < 0 || y > height) continue;
      const space = (shape.right - shape.left) * zoom;
      if (space < 14 || (shape.bottom - shape.top) * zoom < 12) continue;
      const label =
        region.groups.length > 1
          ? `${region.groups.length} communities`
          : this.groupLabels[region.groups[0]];
      const room = space >= 65 && (shape.bottom - shape.top) * zoom >= 32;
      if (room) {
        ctx.fillStyle = colors.get("var(--foreground)");
        ctx.fillText(label, x, y - 7, space - 8);
      }
      ctx.fillStyle = colors.get("var(--muted-foreground)");
      ctx.fillText(String(region.count), x, y + (room ? 8 : 0), space);
    }
  }

  // Region names: over the region while it stands for its communities, otherwise above it.
  private labelTerritories(
    zoom: number,
    vx: number,
    vy: number,
    width: number,
    height: number,
  ) {
    const { ctx, colors, far } = this;
    const boxes: { x: number; y: number; w: number; h: number }[] = [];
    const ordered = this.territories
      .slice()
      .sort((a, b) => b.region.count - a.region.count);
    for (const { region } of ordered) {
      const main = region.main!;
      const space = (main.right - main.left) * zoom;
      const label =
        this.atlas!.labels[region.territory!] ??
        `${region.groups.length} communities`;
      const x = (far ? main.x : region.crown!.x) * zoom + vx;
      const y = far ? main.y * zoom + vy : region.crown!.y * zoom + vy - 9;
      const limit = far ? Math.max(64, space * 0.92) : Infinity;
      // Names shrink to fit their region and past the names of larger ones, and give way if that isn't enough.
      const set = (size: number) => {
        ctx.font = `600 ${size}px ${this.fontFamily()}`;
        const w = Math.min(limit, ctx.measureText(label).width);
        const h = far ? size * 2.3 : size;
        const free =
          x + w / 2 >= 0 &&
          x - w / 2 <= width &&
          y + h >= 0 &&
          y - h <= height &&
          !boxes.some(
            (b) =>
              Math.abs(b.x - x) < (b.w + w) / 2 + 4 &&
              Math.abs(b.y - y) < (b.h + h) / 2 + 2,
          );
        return free ? { x, y, w, h } : null;
      };
      let size = far ? Math.min(20, Math.max(12, space / 9)) : 13;
      ctx.font = `600 ${size}px ${this.fontFamily()}`;
      size = Math.min(
        size,
        Math.max(10.5, (size * limit) / (ctx.measureText(label).width || 1)),
      );
      let box = set(size);
      if (!box && far) box = set((size = 10.5));
      if (!box) continue;
      boxes.push(box);
      const write = (text: string, at: number, color: string) => {
        ctx.lineJoin = "round";
        ctx.lineWidth = 4;
        ctx.strokeStyle = colors.get(
          "color-mix(in srgb, var(--background) 80%, transparent)",
        );
        ctx.strokeText(text, x, at, box.w + 1);
        ctx.fillStyle = colors.get(color);
        ctx.fillText(text, x, at, box.w + 1);
      };
      write(
        label,
        far ? y - size * 0.45 : y,
        far ? "var(--foreground)" : "var(--muted-foreground)",
      );
      if (!far) continue;
      ctx.font = `500 ${Math.max(11, size * 0.65)}px ${this.fontFamily()}`;
      write(
        region.count.toLocaleString("en-US"),
        y + size * 0.65,
        "var(--muted-foreground)",
      );
    }
  }
}
