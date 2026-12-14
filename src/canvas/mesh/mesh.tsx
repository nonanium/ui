import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import {
  Maximize,
  Pause,
  Pin,
  Play,
  RotateCcw,
  Settings2,
  Shuffle,
} from "lucide-react";

import { Button } from "../../cmp/button.js";
import { NativeSelect, NativeSelectOption } from "../../cmp/native-select.js";
import { LabeledSlider } from "../../cmp/slider.js";
import { Switch } from "../../cmp/switch.js";
import { cn } from "../../lib/utils.js";
import { Canvas, type CanvasProps } from "../canvas.js";
import { useCanvasSelector } from "../store.js";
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
  type MeshNode,
  type MeshDecorations,
  type MeshNodeData,
  type MeshStore,
  type MeshViewOptions,
} from "./view.js";

export {
  meshCategoryColor,
  type MeshDecorations,
  type MeshNodeData,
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
  colorBy: MeshViewOptions["colorBy"];
  setColorBy: (colorBy: MeshViewOptions["colorBy"]) => void;
  rearrange: () => void;
  fit: () => void;
  togglePin: (ids: Iterable<string>) => void;
  resetSavedLayout?: () => void;
};

const MeshContext = createContext<MeshController | null>(null);

export function useMesh() {
  const mesh = useContext(MeshContext);
  if (!mesh) throw new Error("useMesh must be used inside <MeshGraph>");
  return mesh;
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
  store: MeshStore;
  defaultLayout?: Partial<MeshLayout>;
  // Groups similar nodes into detected communities (Louvain over the links) and lays them out apart.
  defaultCommunities?: boolean;
  // Community resolution; higher values split into more, smaller groups.
  defaultResolution?: number;
  // Dot colour: by category (falling back to group), detected community, or uniform.
  defaultColorBy?: MeshViewOptions["colorBy"];
  // Colour glows, radar charts (from `scores`) and artwork (from `image`) on the most prominent nodes.
  decorations?: Partial<MeshDecorations>;
  defaultFrozen?: boolean;
  search?: string;
  // "hide" removes non-matching nodes and their edges.
  searchMode?: "highlight" | "hide";
  sizeBy?: "degree" | "uniform";
  labels?: "auto" | "always" | "never";
  // Obsidian-style: hovering dims everything but the node and its neighbours.
  hoverHighlight?: boolean;
  // Local graph: only nodes within `depth` links of `focus` stay visible.
  focus?: string | null;
  depth?: number;
  // Saves positions, pins and freeze state in localStorage under this key.
  persistKey?: string;
  nodeColor?: (node: MeshNode) => string | undefined;
  onNodeActivate?: (node: MeshNode) => void;
};

// Force-directed map drawn on a 2D canvas, with the layout solved in a Web Worker.
export function MeshGraph({
  store,
  defaultLayout,
  defaultCommunities = false,
  defaultResolution = 1,
  defaultColorBy = "category",
  decorations,
  defaultFrozen,
  search = "",
  searchMode = "highlight",
  sizeBy = "degree",
  labels = "auto",
  hoverHighlight = true,
  focus = null,
  depth = 1,
  persistKey,
  nodeColor,
  onNodeActivate,
  className,
  style,
  background,
  children,
  ...props
}: MeshGraphProps) {
  const [layout, setLayoutState] = useState<MeshLayout>({
    ...defaultMeshLayout,
    ...defaultLayout,
  });
  const [communities, setCommunities] = useState(defaultCommunities);
  const [resolution, setResolution] = useState(defaultResolution);
  const [colorBy, setColorBy] = useState(defaultColorBy);
  const { glow = true, radar = true, images = true } = decorations ?? {};
  const [frozen, setFrozen] = useState(
    () =>
      (persistKey ? readSavedMesh(persistKey)?.frozen : undefined) ??
      defaultFrozen ??
      false,
  );
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const probeRef = useRef<HTMLSpanElement>(null);
  const viewRef = useRef<MeshView | null>(null);
  const options: MeshViewOptions = {
    layout,
    communities,
    resolution,
    colorBy,
    decorations: { glow, radar, images },
    frozen,
    search,
    searchMode,
    sizeBy,
    labels,
    hoverHighlight,
    focus,
    depth,
    persistKey,
    nodeColor,
    onNodeActivate,
  };
  const optionsRef = useRef(options);

  useLayoutEffect(() => {
    optionsRef.current = options;
    viewRef.current?.setOptions(options);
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
      view.dispose();
      engine.dispose();
    };
  }, [store, persistKey]);

  const controller: MeshController = {
    store,
    layout,
    setLayout: (next) => validMeshLayout(next) && setLayoutState(next),
    frozen,
    setFrozen,
    communities,
    setCommunities,
    resolution,
    setResolution,
    colorBy,
    setColorBy,
    rearrange: () => viewRef.current?.rearrange(),
    fit: () => {
      viewRef.current?.flush();
      store.fitView({ animate: true });
    },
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
          {mesh.communities && (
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
