import {
  createContext,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
  type Ref,
} from "react";
import {
  Maximize,
  Pause,
  Pin,
  Play,
  RotateCcw,
  Settings2,
  Shuffle,
} from "../../icons/index.js";

import { Button } from "../../cmp/button.js";
import { NativeSelect, NativeSelectOption } from "../../cmp/native-select.js";
import { LabeledSlider } from "../../cmp/slider.js";
import { Switch } from "../../cmp/switch.js";
import { cn } from "../../lib/utils.js";
import { Canvas, type CanvasProps } from "../canvas.js";
import { useCanvasSelector } from "../store.js";
import type { Point } from "../types.js";
import type { MeshOverview } from "./atlas.js";
import { MeshEngine } from "./engine.js";
import {
  defaultMeshLayout,
  validMeshLayout,
  type MeshEdgeData,
  type MeshLayout,
} from "./simulation.js";
import {
  clearSavedMesh,
  MeshView,
  readSavedMesh,
  type MeshEdge,
  type MeshInspection,
  type MeshLine,
  type MeshNode,
  type MeshDecorations,
  type MeshNodeData,
  type MeshSnapshot,
  type MeshStore,
  type MeshViewOptions,
} from "./view.js";

export type { MeshGroupLink, MeshOverview } from "./atlas.js";
export {
  meshCategoryColor,
  type MeshDecorations,
  type MeshDrawFrame,
  type MeshInspection,
  type MeshLine,
  type MeshNode,
  type MeshNodeData,
  type MeshSnapshot,
} from "./view.js";

type MeshController = {
  store: MeshStore;
  layout: MeshLayout;
  setLayout: (layout: MeshLayout) => void;
  frozen: boolean;
  setFrozen: (frozen: boolean) => void;
  communities: boolean;
  setCommunities: (on: boolean) => void;
  resolution: number;
  setResolution: (resolution: number) => void;
  detectCommunities: boolean;
  colorBy: MeshViewOptions["colorBy"];
  setColorBy: (colorBy: MeshViewOptions["colorBy"]) => void;
  rearrange: () => void;
  fit: () => void;
  togglePin: (ids: Iterable<string>) => void;
  resetSavedLayout?: () => void;
};

// Imperative control for code outside <MeshGraph>, e.g. header buttons and persistence.
export type MeshGraphHandle = {
  fit: () => void;
  rearrange: () => void;
  // Writes live positions into the store.
  flush: () => void;
  // Current positions, pins, freeze state and viewport; null until placed.
  snapshot: () => MeshSnapshot | null;
  inspect: () => MeshInspection;
  nodeAt: (clientX: number, clientY: number) => MeshNode | null;
  edgeAt: (clientX: number, clientY: number) => MeshEdge | null;
  // Nodes of the community whose outline is under the point.
  communityAt: (
    clientX: number,
    clientY: number,
    includeMerged?: boolean,
  ) => MeshNode[] | null;
  // The lines on screen and the edges each one stands for.
  lines: () => MeshLine[];
  // Live node centre in world space.
  getNodePosition: (id: string) => Point | null;
  // Redraws, e.g. after data read by `onDraw` changes outside React.
  redraw: () => void;
};

const MeshContext = createContext<MeshController | null>(null);

export function useMesh() {
  const mesh = useContext(MeshContext);
  if (!mesh) throw new Error("useMesh must be used inside <MeshGraph>");
  return mesh;
}

// Uncontrolled unless `value` is given; `onChange` fires either way.
function useControllable<T>(
  value: T | undefined,
  initial: T | (() => T),
  onChange?: (value: T) => void,
) {
  const [state, setState] = useState(initial);
  const current = value === undefined ? state : value;
  const set = (next: T) => {
    if (Object.is(next, current)) return;
    if (value === undefined) setState(next);
    onChange?.(next);
  };
  return [current, set] as const;
}

export type MeshGraphProps = Omit<
  CanvasProps<MeshNodeData, MeshEdgeData>,
  | "renderNode"
  | "edgePath"
  | "edgeClassName"
  | "edgeStyle"
  | "store"
  | "nodeLayers"
> & {
  ref?: Ref<MeshGraphHandle>;
  store: MeshStore;
  layout?: MeshLayout;
  defaultLayout?: Partial<MeshLayout>;
  onLayoutChange?: (layout: MeshLayout) => void;
  // Groups similar nodes into detected communities (Louvain over the links) and lays them out apart.
  communities?: boolean;
  defaultCommunities?: boolean;
  onCommunitiesChange?: (communities: boolean) => void;
  // Community resolution; higher values split into more, smaller groups.
  defaultResolution?: number;
  // Off to use each node's `community` instead of detecting communities from the links.
  detectCommunities?: boolean;
  // Links between each node's `community`, and the regions they form: similar ones are placed side by side,
  // one line stands for all edges between two communities, and zooming out shows regions. Memoise it.
  overview?: MeshOverview;
  // Off to hide the links between communities and regions.
  overviewLinks?: boolean;
  // Dot colour: by category (falling back to group), detected community, or uniform.
  defaultColorBy?: MeshViewOptions["colorBy"];
  // Colour glows, radar charts (from `scores`) and artwork (from `image`) on the most prominent nodes.
  decorations?: Partial<MeshDecorations>;
  frozen?: boolean;
  defaultFrozen?: boolean;
  onFrozenChange?: (frozen: boolean) => void;
  // Matches labels; `matches` (node IDs) or `match` take precedence. Memoise `match`.
  search?: string;
  matches?: ReadonlySet<string>;
  match?: (node: MeshNode) => boolean;
  // "hide" removes non-matching nodes and their edges.
  searchMode?: "highlight" | "hide";
  // Extra nodes drawn as highlighted, with their labels shown.
  highlight?: ReadonlySet<string>;
  // Keeps the camera centred on this node while it moves.
  follow?: string | null;
  sizeBy?: "degree" | "uniform" | "weight";
  labels?: "auto" | "always" | "never";
  // 0..2; scales how many labels show at once.
  labelDensity?: number;
  // Hover keeps direct neighbours bright and fades connecting edges over three hops.
  hoverHighlight?: boolean;
  // Local graph: only nodes within `depth` links of `focus` stay visible.
  focus?: string | null;
  depth?: number;
  // Saves positions, pins, freeze state and viewport in localStorage under this key.
  persistKey?: string;
  // A saved layout, applied without rearranging whenever it changes; controlled `frozen` takes precedence.
  // "loading" holds new topology unplaced until the snapshot or null arrives.
  snapshot?: MeshSnapshot | null | "loading";
  // Fires when the layout settles or a drag ends, with unchanged snapshots skipped.
  onLayoutStable?: (snapshot: MeshSnapshot) => void;
  // `recovered` is true when the layout fell back to the main thread and keeps running.
  onLayoutError?: (error: Error, recovered: boolean) => void;
  nodeColor?: (node: MeshNode) => string | undefined;
  // Draws in world space, under the dots and again over them.
  onDraw?: MeshViewOptions["onDraw"];
  // Double click or tap; the event carries the modifier keys.
  onNodeActivate?: (node: MeshNode, event: PointerEvent) => void;
  // Return true to take over a press on a node: no selection, drag, pan or marquee follows.
  onNodePointerDown?: (node: MeshNode, event: PointerEvent) => boolean | void;
  onNodeContextMenu?: (node: MeshNode, event: MouseEvent) => void;
};

// Force-directed map drawn on a 2D canvas, with the layout solved in a Web Worker.
export function MeshGraph({
  ref,
  store,
  layout: layoutProp,
  defaultLayout,
  onLayoutChange,
  communities: communitiesProp,
  defaultCommunities = false,
  onCommunitiesChange,
  defaultResolution = 1,
  detectCommunities = true,
  overview,
  overviewLinks = true,
  defaultColorBy = "category",
  decorations,
  frozen: frozenProp,
  defaultFrozen,
  onFrozenChange,
  search = "",
  matches,
  match,
  searchMode = "highlight",
  highlight,
  follow = null,
  sizeBy = "degree",
  labels = "auto",
  labelDensity = 1,
  hoverHighlight = true,
  focus = null,
  depth = 1,
  persistKey,
  snapshot,
  onLayoutStable,
  onLayoutError,
  nodeColor,
  onDraw,
  onNodeActivate,
  onNodePointerDown,
  onNodeContextMenu,
  className,
  style,
  background,
  children,
  ...props
}: MeshGraphProps) {
  const [layout, setLayout] = useControllable(
    layoutProp,
    { ...defaultMeshLayout, ...defaultLayout },
    onLayoutChange,
  );
  const [communities, setCommunities] = useControllable(
    communitiesProp,
    defaultCommunities,
    onCommunitiesChange,
  );
  const [resolution, setResolution] = useState(defaultResolution);
  const [colorBy, setColorBy] = useState(defaultColorBy);
  const { glow = true, radar = true, images = true } = decorations ?? {};
  const [frozen, setFrozen] = useControllable(
    frozenProp,
    () =>
      (typeof snapshot === "object" ? snapshot?.frozen : undefined) ??
      (snapshot === undefined && persistKey
        ? readSavedMesh(persistKey)?.frozen
        : undefined) ??
      defaultFrozen ??
      false,
    onFrozenChange,
  );
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const probeRef = useRef<HTMLSpanElement>(null);
  const viewRef = useRef<MeshView | null>(null);
  const restored = useRef(snapshot);
  const options: MeshViewOptions = {
    layout,
    communities,
    resolution,
    detectCommunities,
    overview,
    overviewLinks,
    colorBy,
    decorations: { glow, radar, images },
    frozen:
      frozenProp === undefined &&
      restored.current !== snapshot &&
      snapshot &&
      snapshot !== "loading"
        ? snapshot.frozen
        : frozen,
    search,
    matches,
    match,
    searchMode,
    highlight,
    follow,
    sizeBy,
    labels,
    labelDensity,
    hoverHighlight,
    backgroundDrag: props.backgroundDrag ?? true,
    focus,
    depth,
    persistKey,
    snapshot,
    nodeColor,
    onDraw,
    onNodeActivate,
    onNodePointerDown,
    onNodeContextMenu,
    onLayoutStable,
    onLayoutError,
  };
  const optionsRef = useRef(options);

  useLayoutEffect(() => {
    optionsRef.current = options;
    viewRef.current?.setOptions(options);
  });

  // A restored snapshot brings its freeze state.
  useLayoutEffect(() => {
    if (restored.current === snapshot) return;
    restored.current = snapshot;
    if (snapshot && snapshot !== "loading") setFrozen(snapshot.frozen);
  });

  useLayoutEffect(() => {
    const engine = new MeshEngine();
    const view = new MeshView(
      store,
      engine,
      store.container!,
      canvasRef.current!,
      probeRef.current!,
      optionsRef.current,
    );
    viewRef.current = view;
    return () => {
      viewRef.current = null;
      try {
        view.dispose();
      } finally {
        engine.dispose();
      }
    };
  }, [store, persistKey]);

  const fit = () => {
    viewRef.current?.flush();
    store.fitView({ animate: true });
  };
  const rearrange = () => viewRef.current?.rearrange();

  useImperativeHandle(
    ref,
    () => ({
      fit,
      rearrange,
      flush: () => viewRef.current?.flush(),
      snapshot: () => viewRef.current?.snapshot() ?? null,
      inspect: () =>
        viewRef.current?.inspect() ?? {
          state: "loading",
          positions: {},
          viewport: store.getState().viewport,
        },
      nodeAt: (x, y) => viewRef.current?.nodeAt(x, y) ?? null,
      edgeAt: (x, y) => viewRef.current?.edgeAt(x, y) ?? null,
      communityAt: (x, y, includeMerged) =>
        viewRef.current?.communityAt(x, y, includeMerged) ?? null,
      lines: () => viewRef.current?.lines() ?? [],
      getNodePosition: (id) => viewRef.current?.position(id) ?? null,
      redraw: () => viewRef.current?.invalidate(),
    }),
    [store],
  );

  const controller: MeshController = {
    store,
    layout,
    setLayout: (next) => validMeshLayout(next) && setLayout(next),
    frozen,
    setFrozen,
    communities,
    setCommunities,
    resolution,
    setResolution,
    detectCommunities,
    colorBy,
    setColorBy,
    rearrange,
    fit,
    togglePin: (ids) => {
      const set = new Set(ids);
      store.setNodes((all) =>
        all.map((n) =>
          set.has(n.id)
            ? { ...n, data: { ...n.data, pinned: !n.data.pinned } }
            : n,
        ),
      );
    },
    resetSavedLayout: persistKey
      ? () => {
          clearSavedMesh(persistKey);
          viewRef.current?.rearrange();
        }
      : undefined,
  };

  return (
    <MeshContext.Provider value={controller}>
      <Canvas
        {...props}
        store={store}
        nodeLayers={false}
        className={cn("bg-background", className)}
        style={{
          backgroundImage:
            "radial-gradient(var(--border) 0.8px, transparent 0.8px)",
          backgroundSize: "1rem 1rem",
          ...style,
        }}
        background={
          <>
            {background}
            <canvas
              ref={canvasRef}
              className="pointer-events-none absolute inset-0 size-full"
            />
            <span ref={probeRef} hidden />
          </>
        }
      >
        {children}
      </Canvas>
    </MeshContext.Provider>
  );
}

const bar =
  "absolute flex items-center gap-0.5 rounded-lg border bg-card/90 p-1 shadow-sm backdrop-blur-sm";

// Freeze/resume, fit, rearrange and pin; place it inside <MeshGraph>.
export function MeshToolbar({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  const mesh = useMesh();
  const selected = useCanvasSelector((s) => s.selection.nodes, mesh.store);
  const tool = (
    label: string,
    icon: ReactNode,
    onClick: () => void,
    disabled = false,
  ) => (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
    </Button>
  );
  return (
    <div
      data-canvas-overlay=""
      data-slot="mesh-toolbar"
      className={cn(bar, "top-3 left-3", className)}
      {...props}
    >
      {mesh.frozen
        ? tool("Resume layout", <Play />, () => mesh.setFrozen(false))
        : tool("Freeze layout", <Pause />, () => mesh.setFrozen(true))}
      {tool("Fit graph", <Maximize />, mesh.fit)}
      {tool("Rearrange", <Shuffle />, mesh.rearrange, mesh.frozen)}
      {tool(
        "Pin or unpin selected",
        <Pin />,
        () => mesh.togglePin(selected),
        selected.size === 0,
      )}
    </div>
  );
}

const sliders: {
  key: keyof MeshLayout;
  label: string;
  min: number;
  max: number;
  step: number;
}[] = [
  { key: "gravity", label: "Gravity", min: 0, max: 3, step: 0.1 },
  {
    key: "springStrength",
    label: "Spring strength",
    min: 0,
    max: 3,
    step: 0.1,
  },
  {
    key: "springExponent",
    label: "Similarity force exponent",
    min: 0,
    max: 5,
    step: 0.25,
  },
  { key: "repulsion", label: "Repulsion", min: 0, max: 300, step: 1 },
  { key: "localLength", label: "Local spacing", min: 1, max: 200, step: 1 },
  { key: "bridgeLength", label: "Connector length", min: 2, max: 600, step: 1 },
  {
    key: "bridgeStrength",
    label: "Connector strength",
    min: 0,
    max: 1,
    step: 0.01,
  },
  {
    key: "communityStrength",
    label: "Community attraction",
    min: 0,
    max: 1,
    step: 0.01,
  },
  { key: "communityGap", label: "Group spacing", min: 0, max: 500, step: 1 },
];

// Layout settings panel; place it inside <MeshGraph>.
export function MeshSettings({
  defaultOpen = false,
  className,
  ...props
}: { defaultOpen?: boolean } & HTMLAttributes<HTMLDivElement>) {
  const mesh = useMesh();
  const [open, setOpen] = useState(defaultOpen);
  const [rejected, setRejected] = useState(false);

  return (
    <div
      data-canvas-overlay=""
      data-slot="mesh-settings"
      data-canvas-nowheel=""
      className={cn(
        bar,
        "top-3 right-3 max-h-[calc(100%-1.5rem)] flex-col items-stretch gap-3 overflow-y-auto",
        open && "w-64 p-2",
        className,
      )}
      {...props}
    >
      <div className="flex items-center justify-between gap-2">
        {open && <span className="pl-1 text-sm font-medium">Layout</span>}
        <div className="ml-auto flex gap-0.5">
          {open && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Reset settings"
              title="Reset settings"
              onClick={() => mesh.setLayout(defaultMeshLayout)}
            >
              <RotateCcw />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Layout settings"
            title="Layout settings"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <Settings2 />
          </Button>
        </div>
      </div>
      {open && (
        <div className="flex flex-col gap-3 px-1 pb-1">
          <label className="flex items-center justify-between gap-2 text-sm">
            Detect communities
            <Switch
              checked={mesh.communities}
              onCheckedChange={mesh.setCommunities}
            />
          </label>
          {mesh.communities && mesh.detectCommunities && (
            <LabeledSlider
              label="Community resolution"
              min={0.2}
              max={3}
              step={0.1}
              value={mesh.resolution}
              formatValue={(v) => v.toFixed(1)}
              onValueChange={mesh.setResolution}
            />
          )}
          <label className="flex items-center justify-between gap-2 text-sm">
            Colour
            <NativeSelect
              size="sm"
              value={mesh.colorBy}
              onChange={(e) =>
                mesh.setColorBy(e.target.value as MeshViewOptions["colorBy"])
              }
            >
              <NativeSelectOption value="category">
                By category
              </NativeSelectOption>
              <NativeSelectOption value="community">
                By community
              </NativeSelectOption>
              <NativeSelectOption value="uniform">Uniform</NativeSelectOption>
            </NativeSelect>
          </label>
          {sliders.map(({ key, label, min, max, step }) => (
            <LabeledSlider
              key={key}
              label={label}
              min={min}
              max={max}
              step={step}
              value={mesh.layout[key]}
              formatValue={(v) => (step < 1 ? v.toFixed(2) : String(v))}
              onValueChange={(value) => {
                const next = { ...mesh.layout, [key]: value };
                setRejected(!validMeshLayout(next));
                mesh.setLayout(next);
              }}
            />
          ))}
          {rejected && (
            <p className="text-xs text-destructive">
              Connectors must stay longer than local links.
            </p>
          )}
          {mesh.resetSavedLayout && (
            <Button variant="outline" size="sm" onClick={mesh.resetSavedLayout}>
              Reset saved layout
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
