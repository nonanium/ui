import {
  useRef,
  useState,
  type DragEvent,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { FolderOpen, Plus, Trash2 } from "../../icons/index.js";

import { Button } from "../../cmp/button.js";
import { Input } from "../../cmp/input.js";
import { NativeSelect, NativeSelectOption } from "../../cmp/native-select.js";
import { Switch } from "../../cmp/switch.js";
import { Textarea } from "../../cmp/textarea.js";
import { cn } from "../../lib/utils.js";
import {
  Canvas,
  CanvasNodeCard,
  CanvasPort,
  type CanvasProps,
} from "../canvas.js";
import { useCanvas, type CanvasOptions, type CanvasStore } from "../store.js";
import type {
  CanvasDocument,
  CanvasEdge,
  CanvasNode,
  CanvasState,
  Point,
} from "../types.js";
import { ROUTE_INPUT, ROUTE_OUTPUT } from "./compile.js";
import {
  createRoutePreset,
  insertRoutePreset,
  loadRoutePreset,
  type RoutePresets,
} from "./presets.js";
import type {
  RouteNodeData,
  RouteParamDef,
  RoutePart,
  RoutePortDef,
} from "./types.js";

type RouteStore = CanvasStore<RouteNodeData, unknown>;

const DRAG_TYPE = "application/x-nonanium-route";
const typeTones = [
  { text: "text-sky-400", bg: "bg-sky-400" },
  { text: "text-emerald-400", bg: "bg-emerald-400" },
  { text: "text-amber-400", bg: "bg-amber-400" },
  { text: "text-rose-400", bg: "bg-rose-400" },
  { text: "text-violet-400", bg: "bg-violet-400" },
  { text: "text-teal-400", bg: "bg-teal-400" },
];

function typeTone(type: string) {
  if (type === "any") return null;
  let hash = 0;
  for (const char of type) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return typeTones[Math.abs(hash) % typeTones.length];
}

export const routeTypesCompatible = (a: string, b: string) =>
  a === "any" || b === "any" || a === b;

function reaches(
  state: CanvasState<RouteNodeData, unknown>,
  from: string,
  to: string,
) {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === to) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of state.edges) if (e.source === id) stack.push(e.target);
  }
  return false;
}

// Canvas store for Route graphs: typed connections, no cycles, no duplicates.
export type RouteBoundary = {
  // When set, the canvas's whole left edge feeds this input into the graph.
  input?: RoutePortDef;
  // When set, whatever is connected to the canvas's right edge is the graph's output.
  output?: RoutePortDef;
};

const boundaries = new WeakMap<object, RouteBoundary>();

// Port definitions on a node's output (or input) side, including the canvas rails.
function sidePorts(
  parts: RoutePart[],
  state: CanvasState<RouteNodeData, unknown>,
  boundary: RouteBoundary | undefined,
  id: string,
  side: "inputs" | "outputs",
) {
  if (id === ROUTE_INPUT)
    return side === "outputs" && boundary?.input
      ? [{ ...boundary.input, id: "rail" }]
      : undefined;
  if (id === ROUTE_OUTPUT)
    return side === "inputs" && boundary?.output
      ? [{ ...boundary.output, id: "rail" }]
      : undefined;
  return parts.find(
    (p) => p.type === state.nodes.find((n) => n.id === id)?.data.part,
  )?.[side];
}

export function useRouteCanvas(
  parts: RoutePart[],
  {
    boundary,
    ...options
  }: CanvasOptions<RouteNodeData, unknown> & { boundary?: RouteBoundary } = {},
) {
  const store = useCanvas<RouteNodeData, unknown>({
    ...options,
    rails: boundary && {
      left: boundary.input && {
        id: ROUTE_INPUT,
        label: boundary.input.label ?? "Input",
      },
      right: boundary.output && {
        id: ROUTE_OUTPUT,
        label: boundary.output.label ?? "Output",
      },
    },
    isValidConnection: (connection, state) => {
      const output = sidePorts(
        parts,
        state,
        boundary,
        connection.source,
        "outputs",
      );
      const input = sidePorts(
        parts,
        state,
        boundary,
        connection.target,
        "inputs",
      );
      const from =
        connection.sourcePort === undefined
          ? output?.[0]
          : output?.find((p) => p.id === connection.sourcePort);
      const to =
        connection.targetPort === undefined
          ? input?.[0]
          : input?.find((p) => p.id === connection.targetPort);
      if (
        !from ||
        !to ||
        !routeTypesCompatible(from.type ?? "any", to.type ?? "any")
      )
        return false;
      if (reaches(state, connection.target, connection.source)) return false;
      const duplicate = state.edges.some(
        (e) =>
          e.source === connection.source &&
          e.target === connection.target &&
          (e.sourcePort ?? output?.[0]?.id) === from.id &&
          (e.targetPort ?? input?.[0]?.id) === to.id,
      );
      return (
        !duplicate && (options.isValidConnection?.(connection, state) ?? true)
      );
    },
    createEdge:
      options.createEdge ??
      ((c) => ({ ...c, id: `edge-${Math.random().toString(36).slice(2, 9)}` })),
  });
  if (boundary) boundaries.set(store, boundary);
  else boundaries.delete(store);
  return store;
}

export function addRoutePart(store: RouteStore, part: RoutePart, at: Point) {
  const id = `${part.type}-${Math.random().toString(36).slice(2, 9)}`;
  const params = Object.fromEntries(
    (part.params ?? []).map((p) => [p.key, p.default]),
  );
  store.addNodes([{ id, position: at, data: { part: part.type, params } }]);
  store.select({ nodes: new Set([id]) });
  return id;
}

export type RouteGraphProps = Omit<
  CanvasProps<RouteNodeData, unknown>,
  "renderNode" | "store"
> & {
  store: RouteStore;
  parts: RoutePart[];
  presets?: RoutePresets;
  picker?: boolean;
  // Rendered in the node header, e.g. run state or diagnostics.
  renderNodeStatus?: (node: CanvasNode<RouteNodeData>) => ReactNode;
};

export function RouteGraph({
  store,
  parts,
  presets,
  picker = true,
  renderNodeStatus,
  className,
  children,
  ...props
}: RouteGraphProps) {
  const catalogue = new Map(parts.map((p) => [p.type, p]));
  const edgeTone = (edge: CanvasEdge<unknown>, selected: boolean) =>
    selected
      ? undefined
      : typeTone(
          sidePorts(
            parts,
            store.getState(),
            boundaries.get(store),
            edge.source,
            "outputs",
          )?.find((p) => p.id === (edge.sourcePort ?? p.id))?.type ?? "any",
        )?.text;

  const drop = (event: DragEvent<HTMLDivElement>) => {
    const raw = event.dataTransfer.getData(DRAG_TYPE);
    if (!raw) return;
    event.preventDefault();
    const box = event.currentTarget.getBoundingClientRect();
    const world = store.screenToWorld({
      x: event.clientX - box.left,
      y: event.clientY - box.top,
    });
    let item: { kind: string; id: string } | null;
    try {
      item = JSON.parse(raw);
    } catch {
      return;
    }
    if (!item || typeof item.id !== "string") return;
    const at = { x: world.x - 100, y: world.y - 20 };
    if (item.kind === "part") {
      const part = catalogue.get(item.id);
      if (part) addRoutePart(store, part, at);
    } else if (item.kind === "preset") {
      const preset = presets?.presets.find((p) => p.id === item.id);
      if (preset) insertRoutePreset(store, preset, at);
    }
    event.currentTarget.focus({ preventScroll: true });
  };

  return (
    <div
      data-slot="route-graph"
      className={cn("flex overflow-hidden", className)}
    >
      {picker && (
        <RoutePartPicker store={store} parts={parts} presets={presets} />
      )}
      <Canvas
        {...props}
        store={store}
        className="min-w-0 flex-1"
        edgeArrows
        edgeClassName={edgeTone}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes(DRAG_TYPE)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
          }
        }}
        onDrop={drop}
        renderNode={(node) => (
          <RouteNodeView
            store={store}
            node={node}
            part={catalogue.get(node.data.part)}
            status={renderNodeStatus?.(node)}
          />
        )}
      >
        {children}
      </Canvas>
    </div>
  );
}

function SidePorts({
  side,
  ports,
}: {
  side: "left" | "right";
  ports: NonNullable<RoutePart["inputs"]>;
}) {
  const type = side === "left" ? "target" : "source";
  return ports.map((port, i) => {
    const tone = typeTone(port.type ?? "any");
    const label = `${port.label ?? port.id}: ${port.type ?? "any"}`;
    return (
      <div key={port.id}>
        <CanvasPort
          id={port.id}
          type={type}
          side={side}
          className={tone?.bg}
          style={{ top: `${((i + 0.5) / ports.length) * 100}%` }}
          title={label}
        />
        {ports.length > 1 && (
          <span
            className={cn(
              "pointer-events-none absolute -translate-y-1/2 text-[10px] text-muted-foreground",
              side === "left" ? "left-2.5" : "right-2.5",
            )}
            style={{ top: `${((i + 0.5) / ports.length) * 100}%` }}
          >
            {port.label ?? port.id}
          </span>
        )}
      </div>
    );
  });
}

function RouteNodeView({
  store,
  node,
  part,
  status,
}: {
  store: RouteStore;
  node: CanvasNode<RouteNodeData>;
  part?: RoutePart;
  status?: ReactNode;
}) {
  const setParam = (key: string, value: unknown) =>
    store.updateNode(
      node.id,
      (n) => ({
        ...n,
        data: { ...n.data, params: { ...n.data.params, [key]: value } },
      }),
      { history: false },
    );
  const many =
    (part?.outputs?.length ?? 0) > 1 || (part?.inputs?.length ?? 0) > 1;

  return (
    <CanvasNodeCard
      className={cn(
        "flex w-60 flex-col gap-2 p-0 pb-2",
        !part && "border-destructive",
      )}
    >
      <div className="flex items-center gap-2 border-b px-3 py-2 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground">
        {part?.icon}
        <span className="min-w-0 flex-1 truncate font-medium">
          {node.data.label ?? part?.label ?? node.data.part}
        </span>
        {status}
      </div>
      <div className={cn("flex flex-col gap-2 px-3", many && "px-10")}>
        {part?.params?.map((param) => (
          <RouteParamField
            key={param.key}
            param={param}
            value={node.data.params[param.key] ?? param.default}
            store={store}
            onChange={(value) => setParam(param.key, value)}
          />
        ))}
        {!part?.params?.length && (
          <span className="text-xs text-muted-foreground">
            {part?.description ?? "Unknown part"}
          </span>
        )}
      </div>
      {part?.inputs && <SidePorts side="left" ports={part.inputs} />}
      {part?.outputs && <SidePorts side="right" ports={part.outputs} />}
    </CanvasNodeCard>
  );
}

function RouteParamField({
  param,
  value,
  store,
  onChange,
}: {
  param: RouteParamDef;
  value: unknown;
  store: RouteStore;
  onChange: (value: unknown) => void;
}) {
  const edited = useRef<CanvasDocument<RouteNodeData> | null>(null);
  const change = (next: unknown) => {
    if (Object.is(value, next)) return;
    const { nodes, edges } = store.getState();
    const grouped = param.kind !== "boolean" && param.kind !== "select";
    if (
      !grouped ||
      edited.current?.nodes !== nodes ||
      edited.current.edges !== edges
    )
      store.commit();
    onChange(next);
    const updated = store.getState();
    edited.current = grouped
      ? { nodes: updated.nodes, edges: updated.edges }
      : null;
  };
  const field = (() => {
    switch (param.kind) {
      case "boolean":
        return <Switch checked={Boolean(value)} onCheckedChange={change} />;
      case "select":
        return (
          <NativeSelect
            size="sm"
            className="w-full"
            value={String(value ?? "")}
            onChange={(e) => change(e.target.value)}
          >
            {param.options?.map((o) => (
              <NativeSelectOption key={o.value} value={o.value}>
                {o.label ?? o.value}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        );
      case "code":
        return (
          <Textarea
            className="min-h-16 font-mono text-xs"
            data-canvas-nowheel=""
            value={String(value ?? "")}
            placeholder={param.placeholder}
            onChange={(e) => change(e.target.value)}
          />
        );
      default:
        return (
          <Input
            className="h-7 text-xs"
            type={param.kind === "number" ? "number" : "text"}
            value={String(value ?? "")}
            placeholder={param.placeholder}
            onChange={(e) =>
              change(
                param.kind === "number"
                  ? Number(e.target.value)
                  : e.target.value,
              )
            }
          />
        );
    }
  })();

  return (
    <label
      onBlur={() => {
        edited.current = null;
      }}
      className={cn(
        "flex gap-1 text-xs text-muted-foreground",
        param.kind === "boolean" ? "items-center justify-between" : "flex-col",
      )}
    >
      {param.label}
      {field}
    </label>
  );
}

export type RoutePartPickerProps = {
  store: RouteStore;
  parts: RoutePart[];
  presets?: RoutePresets;
} & HTMLAttributes<HTMLElement>;

// Side panel listing parts and presets; drag items onto the graph or click to add them.
export function RoutePartPicker({
  store,
  parts,
  presets,
  className,
  ...props
}: RoutePartPickerProps) {
  const [query, setQuery] = useState("");
  const [name, setName] = useState("");
  const q = query.trim().toLowerCase();
  const visible = parts.filter(
    (p) =>
      !q ||
      `${p.label} ${p.category ?? ""} ${p.description ?? ""}`
        .toLowerCase()
        .includes(q),
  );
  const categories = [...new Set(visible.map((p) => p.category ?? "Parts"))];
  const matchingPresets =
    presets?.presets.filter((p) => !q || p.name.toLowerCase().includes(q)) ??
    [];

  const center = () => {
    const { viewport, size } = store.getState();
    return store.screenToWorld({
      x: size.width / 2 - 100 * viewport.zoom,
      y: size.height / 2 - 40 * viewport.zoom,
    });
  };
  const dragStart =
    (kind: "part" | "preset", id: string) =>
    (event: DragEvent<HTMLElement>) => {
      event.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind, id }));
      event.dataTransfer.effectAllowed = "copy";
    };
  const savePreset = () => {
    if (!presets) return;
    const state = store.getState();
    const selected = state.selection.nodes;
    presets.save(
      createRoutePreset(
        state,
        name.trim() || `Preset ${presets.presets.length + 1}`,
        selected.size ? selected : undefined,
      ),
    );
    setName("");
  };

  const item =
    "flex w-full cursor-grab items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted active:cursor-grabbing [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground";

  return (
    <aside
      data-slot="route-part-picker"
      className={cn(
        "flex w-56 shrink-0 flex-col gap-3 overflow-y-auto border-r bg-card/50 p-2",
        className,
      )}
      {...props}
    >
      <Input
        className="h-8"
        placeholder="Search parts"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {categories.map((category) => (
        <div key={category} className="flex flex-col gap-0.5">
          <span className="px-2 text-xs font-medium text-muted-foreground">
            {category}
          </span>
          {visible
            .filter((p) => (p.category ?? "Parts") === category)
            .map((part) => (
              <button
                key={part.type}
                type="button"
                draggable
                title={part.description}
                className={item}
                onDragStart={dragStart("part", part.type)}
                onClick={() => {
                  addRoutePart(store, part, center());
                  store.container?.focus({ preventScroll: true });
                }}
              >
                {part.icon}
                <span className="truncate">{part.label}</span>
              </button>
            ))}
        </div>
      ))}
      {presets && (
        <div className="flex flex-col gap-1 border-t pt-3">
          <span className="px-2 text-xs font-medium text-muted-foreground">
            Presets
          </span>
          <div className="flex gap-1">
            <Input
              className="h-7 text-xs"
              placeholder="Name (saves selection or all)"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && savePreset()}
            />
            <Button
              size="icon-sm"
              variant="outline"
              aria-label="Save preset"
              onClick={savePreset}
            >
              <Plus />
            </Button>
          </div>
          {matchingPresets.map((preset) => (
            <div key={preset.id} className="group flex items-center">
              <button
                type="button"
                draggable
                className={cn(item, "min-w-0 flex-1")}
                title={`${preset.nodes.length} parts. Drag in or click to insert`}
                onDragStart={dragStart("preset", preset.id)}
                onClick={() => {
                  insertRoutePreset(store, preset, center());
                  store.container?.focus({ preventScroll: true });
                }}
              >
                <span className="truncate">{preset.name}</span>
                <span className="ml-auto text-xs text-muted-foreground">
                  {preset.nodes.length}
                </span>
              </button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`Open ${preset.name}`}
                title="Replace graph"
                onClick={() => loadRoutePreset(store, preset)}
              >
                <FolderOpen />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`Delete ${preset.name}`}
                onClick={() => presets.remove(preset.id)}
              >
                <Trash2 />
              </Button>
            </div>
          ))}
          {matchingPresets.length === 0 && (
            <span className="px-2 text-xs text-muted-foreground">
              No presets yet
            </span>
          )}
        </div>
      )}
    </aside>
  );
}
