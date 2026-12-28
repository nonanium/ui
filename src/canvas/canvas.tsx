import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { cn } from "../lib/utils.js";
import {
  arrowHead,
  clamp,
  edgeGeometry,
  nodeRect,
  rectAnchor,
  rectCenter,
  rectFromPoints,
  rectsIntersect,
  sideVector,
  type Anchor,
} from "./geometry.js";
import {
  CanvasContext,
  useCanvasSelector,
  useCanvasStore,
  type CanvasStore,
} from "./store.js";
import type {
  CanvasConnection,
  CanvasEdge,
  CanvasEdgeDrop,
  CanvasEdgePath,
  CanvasNode,
  CanvasState,
  MeasuredNode,
  MeasuredPort,
  Point,
  PortSide,
  PortType,
  Viewport,
} from "./types.js";

export type RenderCanvasNode<N> = (
  node: CanvasNode<N>,
  context: { selected: boolean },
) => ReactNode;

export type CanvasEdgeStyle = {
  color?: string;
  width?: number;
  dash?: string;
  hidden?: boolean;
};

export type CanvasProps<N = unknown, E = unknown> = {
  store: CanvasStore<N, E>;
  renderNode?: RenderCanvasNode<N>;
  edgePath?: CanvasEdgePath;
  edgeArrows?: boolean;
  // Extra classes per edge; colour edges with text-* utilities.
  edgeClassName?: (
    edge: CanvasEdge<E>,
    selected: boolean,
  ) => string | undefined;
  // Per-edge colour (any CSS colour), stroke width, dash pattern or hiding.
  edgeStyle?: (
    edge: CanvasEdge<E>,
    selected: boolean,
  ) => CanvasEdgeStyle | undefined;
  // Names what releasing a dragged edge would do, beside the pointer.
  edgeDropLabel?: (edge: CanvasEdge<E>, drop: CanvasEdgeDrop) => ReactNode;
  // Rendered behind the graph, e.g. a grid that follows the viewport.
  background?: ReactNode;
  // False skips the DOM node and edge layers, for graphs that draw themselves.
  nodeLayers?: boolean;
  // Background drag pans (shift-drag selects); false swaps the two.
  panOnDrag?: boolean;
  // False leaves left-button background drags to the app (no pan, marquee or deselect), e.g. for lasso tools.
  backgroundDrag?: boolean;
  wheelMode?: "pan" | "zoom";
  fitViewOnMount?: boolean;
  children?: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "children">;

const INTERACTIVE =
  "input, textarea, select, button, label, a[href], [contenteditable]:not([contenteditable='false']), [data-canvas-nodrag]";
const DRAG_THRESHOLD = 3;
// Screen pixels within which a dragged edge snaps to a port.
const PORT_SNAP = 16;

type Gesture =
  | { kind: "pan"; start: Point; origin: Viewport; moved: boolean }
  | { kind: "drag"; start: Point; origins: Map<string, Point>; moved: boolean }
  | { kind: "marquee"; start: Point; base: ReadonlySet<string> }
  | { kind: "connect" }
  | {
      kind: "edge";
      id: string;
      source: string;
      target: string;
      start: Point;
      moved: boolean;
    }
  | { kind: "pinch"; distance: number; midpoint: Point; zoom: number };

export function Canvas<N, E>({
  store,
  renderNode,
  edgePath = "bezier",
  edgeArrows = false,
  edgeClassName,
  edgeStyle,
  edgeDropLabel,
  background,
  nodeLayers = true,
  panOnDrag = true,
  backgroundDrag = true,
  wheelMode = "pan",
  fitViewOnMount = false,
  className,
  children,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onLostPointerCapture,
  onContextMenu,
  onKeyDown,
  onKeyUp,
  onBlur,
  ...rest
}: CanvasProps<N, E>) {
  const rootRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const pointers = useRef(new Map<number, Point & { type: string }>());
  const spaceHeld = useRef(false);
  const nudges = useRef(new Set<string>());
  const wheelModeRef = useRef(wheelMode);
  const connecting = useCanvasSelector((s) => s.connection !== null, store);
  const draggingEdge = useCanvasSelector((s) => s.edgeDrag !== null, store);

  useLayoutEffect(() => {
    wheelModeRef.current = wheelMode;
  });

  useLayoutEffect(() => {
    const root = rootRef.current!;
    store.container = root;
    const observer = new ResizeObserver(() =>
      store.setSize({ width: root.clientWidth, height: root.clientHeight }),
    );
    observer.observe(root);
    store.setSize({ width: root.clientWidth, height: root.clientHeight });
    const activePointers = pointers.current;
    return () => {
      observer.disconnect();
      store.container = null;
      gesture.current = null;
      activePointers.clear();
      store.setDragging([]);
      if (store.getState().connection) store.setConnection(null);
      store.setEdgeDrag(null);
      if (store.getState().marquee) store.setMarquee(null);
    };
  }, [store]);

  useEffect(() => {
    if (!fitViewOnMount) return;
    // Wait a frame so nodes are measured.
    const frame = requestAnimationFrame(() => store.fitView());
    return () => cancelAnimationFrame(frame);
  }, [store, fitViewOnMount]);

  const local = useCallback(
    (event: { clientX: number; clientY: number }): Point => {
      const root = rootRef.current!;
      const box = root.getBoundingClientRect();
      return {
        x: event.clientX - box.left - root.clientLeft,
        y: event.clientY - box.top - root.clientTop,
      };
    },
    [],
  );

  useEffect(() => {
    const root = rootRef.current!;
    const onWheel = (event: WheelEvent) => {
      const target = event.target as Element;
      if (
        event.defaultPrevented ||
        target.closest('[data-slot="canvas"]') !== root ||
        target.closest(
          `[data-canvas-overlay], [data-canvas-nowheel], ${INTERACTIVE}`,
        )
      )
        return;
      event.preventDefault();
      if (gesture.current) return;
      const unit =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? root.clientHeight
            : 1;
      const dx = event.deltaX * unit;
      const dy = event.deltaY * unit;

      if (
        event.ctrlKey ||
        event.metaKey ||
        (wheelModeRef.current === "zoom" && !event.shiftKey)
      ) {
        // Trackpad pinches arrive as ctrl+wheel with small deltas.
        const speed = event.ctrlKey && Math.abs(dy) < 50 ? 0.01 : 0.002;
        store.zoomBy(Math.exp(-dy * speed), local(event));
        return;
      }
      const horizontal = event.shiftKey && dx === 0;
      store.setViewport((v) => ({
        ...v,
        x: v.x - (horizontal ? dy : dx),
        y: v.y - (horizontal ? 0 : dy),
      }));
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => root.removeEventListener("wheel", onWheel);
  }, [store, local]);

  const edgeDropAt = (
    edge: CanvasEdge<E>,
    event: { clientX: number; clientY: number },
  ): CanvasEdgeDrop | null => {
    const root = rootRef.current!;
    const { nodes, measured, viewport, size } = store.getState();
    const point = local(event);
    const valid = (drop: CanvasEdgeDrop) =>
      store.isValidEdgeDrop(edge, drop) ? drop : null;
    if (
      point.x < 0 ||
      point.y < 0 ||
      point.x >= size.width ||
      point.y >= size.height
    )
      return valid({ type: "remove" });

    const hit = root.ownerDocument.elementFromPoint(
      event.clientX,
      event.clientY,
    );
    if (
      !hit ||
      hit.closest('[data-slot="canvas"]') !== root ||
      hit.closest("[data-canvas-overlay]")
    )
      return null;

    const world = store.screenToWorld(point);
    let nearest: CanvasEdgeDrop | null = null;
    let reach = PORT_SNAP / viewport.zoom;
    for (const { id, position } of nodes)
      for (const [port, { x, y, type }] of Object.entries(
        measured[id]?.ports ?? {},
      )) {
        const distance = Math.hypot(
          position.x + x - world.x,
          position.y + y - world.y,
        );
        if (distance >= reach) continue;
        reach = distance;
        nearest = { type: "reconnect", end: type, node: id, port };
      }
    if (nearest) return valid(nearest);

    const node = hit.closest<HTMLElement>("[data-canvas-node]");
    if (
      node &&
      !node.dataset.canvasRail &&
      node.closest('[data-slot="canvas"]') === root
    )
      return valid({ type: "insert", node: node.dataset.canvasNode! });
    return null;
  };

  const startPinch = () => {
    const [a, b] = [...pointers.current.values()];
    if (store.getState().connection) store.setConnection(null);
    store.setEdgeDrag(null);
    store.setMarquee(null);
    store.setDragging([]);
    const midpoint = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    gesture.current = {
      kind: "pinch",
      distance: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      midpoint: store.screenToWorld(midpoint),
      zoom: store.getState().viewport.zoom,
    };
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    onPointerDown?.(event);
    const target = event.target as Element;
    const root = event.currentTarget;
    // Edge lines, and content placed on them that carries data-canvas-edge.
    const edgeElement = target.closest<Element>("[data-canvas-edge]");
    if (
      event.defaultPrevented ||
      target.closest('[data-slot="canvas"]') !== root ||
      target.closest("[data-canvas-overlay]") ||
      (!(edgeElement && store.options.onEdgeDrop) &&
        target.closest(INTERACTIVE)) ||
      (event.button !== 0 && event.button !== 1)
    )
      return;

    const point = local(event);
    const capture = (element: Element = root) => {
      pointers.current.set(event.pointerId, {
        ...point,
        type: event.pointerType,
      });
      element.setPointerCapture(event.pointerId);
    };

    const active = pointers.current.values().next().value;
    if (active) {
      if (
        active.type === "touch" &&
        event.pointerType === "touch" &&
        pointers.current.size === 1
      ) {
        capture();
        startPinch();
      }
      return;
    }

    root.focus({ preventScroll: true });

    const state = store.getState();
    const additive = event.shiftKey || event.metaKey || event.ctrlKey;

    if (event.button === 1 || (event.button === 0 && spaceHeld.current)) {
      event.preventDefault();
      gesture.current = {
        kind: "pan",
        start: point,
        origin: state.viewport,
        moved: true,
      };
      capture();
      return;
    }
    if (edgeElement) {
      const id = edgeElement.getAttribute("data-canvas-edge")!;
      store.select({ edges: new Set([id]) }, additive ? "toggle" : "replace");
      const edge = state.edges.find((e) => e.id === id);
      if (
        edge &&
        !additive &&
        store.options.onEdgeDrop &&
        store.options.isEdgeDraggable?.(edge) !== false
      ) {
        gesture.current = {
          kind: "edge",
          id,
          source: edge.source,
          target: edge.target,
          start: point,
          moved: false,
        };
        // Preserve clicks on edge controls; SVG paths can disappear during a refresh.
        capture(edgeElement instanceof SVGElement ? root : edgeElement);
      } else if (event.pointerType === "touch") capture();
      return;
    }

    const nodeElement = target.closest<HTMLElement>("[data-canvas-node]");
    const portElement = target.closest<HTMLElement>("[data-canvas-port]");

    const rail = nodeElement?.dataset.canvasRail as
      "left" | "right" | undefined;
    if (nodeElement && rail) {
      const world = store.screenToWorld(point);
      store.setConnection({
        node: nodeElement.dataset.canvasNode!,
        port: "rail",
        type: rail === "left" ? "source" : "target",
        side: rail === "left" ? "right" : "left",
        point: railPoint(store.getState(), rail, world.y),
        pointer: world,
      });
      gesture.current = { kind: "connect" };
      capture();
      return;
    }

    if (nodeElement && portElement) {
      const nodeId = nodeElement.dataset.canvasNode!;
      const portId = portElement.dataset.canvasPort!;
      const node = state.nodes.find((n) => n.id === nodeId);
      const port = state.measured[nodeId]?.ports[portId];
      if (!node || !port) return;
      const world = store.screenToWorld(point);
      store.setConnection({
        node: nodeId,
        port: portId,
        type: port.type,
        side: port.side,
        point: { x: node.position.x + port.x, y: node.position.y + port.y },
        pointer: world,
      });
      gesture.current = { kind: "connect" };
      capture();
      return;
    }

    if (nodeElement) {
      const id = nodeElement.dataset.canvasNode!;
      if (additive) {
        store.select({ nodes: new Set([id]) }, "toggle");
        if (state.selection.nodes.has(id)) return;
      } else if (!state.selection.nodes.has(id))
        store.select({ nodes: new Set([id]) });

      const selected = store.getState().selection.nodes;
      const origins = new Map(
        store
          .getState()
          .nodes.filter((n) => selected.has(n.id))
          .map((n) => [n.id, n.position]),
      );
      gesture.current = { kind: "drag", start: point, origins, moved: false };
      store.setDragging(origins.keys());
      capture(target);
      return;
    }

    if (!backgroundDrag) return;
    if (event.shiftKey === panOnDrag) {
      const base = additive ? state.selection.nodes : new Set<string>();
      if (!additive) store.clearSelection();
      gesture.current = {
        kind: "marquee",
        start: store.screenToWorld(point),
        base,
      };
    } else {
      gesture.current = {
        kind: "pan",
        start: point,
        origin: state.viewport,
        moved: false,
      };
    }
    capture();
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    onPointerMove?.(event);
    if (event.defaultPrevented || !pointers.current.has(event.pointerId))
      return;
    const point = local(event);
    pointers.current.set(event.pointerId, {
      ...point,
      type: event.pointerType,
    });
    const current = gesture.current;
    if (!current) return;

    if (current.kind === "pinch") {
      const [a, b] = [...pointers.current.values()];
      if (!b) return;
      const zoom = store.clampZoom(
        current.zoom * (Math.hypot(a.x - b.x, a.y - b.y) / current.distance),
      );
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      store.setViewport({
        zoom,
        x: mid.x - current.midpoint.x * zoom,
        y: mid.y - current.midpoint.y * zoom,
      });
      return;
    }

    if (current.kind === "connect") {
      const connection = store.getState().connection;
      if (connection)
        store.setConnection({
          ...connection,
          pointer: store.screenToWorld(point),
        });
      return;
    }

    if (current.kind === "marquee") {
      const rect = rectFromPoints(current.start, store.screenToWorld(point));
      store.setMarquee(rect);
      const hits = new Set(current.base);
      for (const [id, nodeBox] of store.nodeRects())
        if (rectsIntersect(rect, nodeBox)) hits.add(id);
      store.select({ nodes: hits, edges: new Set() });
      return;
    }

    const dx = point.x - current.start.x;
    const dy = point.y - current.start.y;
    if (!current.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;

    if (current.kind === "edge") {
      if (!current.moved)
        event.currentTarget.setPointerCapture(event.pointerId);
      current.moved = true;
      const edge = store.getState().edges.find((e) => e.id === current.id);
      store.setEdgeDrag(
        edge && edge.source === current.source && edge.target === current.target
          ? {
              id: edge.id,
              pointer: store.screenToWorld(point),
              drop: edgeDropAt(edge, event),
            }
          : null,
      );
      return;
    }

    if (current.kind === "pan") {
      current.moved = true;
      store.setViewport({
        ...current.origin,
        x: current.origin.x + dx,
        y: current.origin.y + dy,
      });
      return;
    }

    const { zoom } = store.getState().viewport;
    if (
      store.moveNodes(
        current.origins,
        { x: dx / zoom, y: dy / zoom },
        { history: !current.moved },
      )
    )
      current.moved = true;
  };

  const finish = (
    event: ReactPointerEvent<HTMLDivElement>,
    cancelled: boolean,
  ) => {
    if (!pointers.current.delete(event.pointerId)) return;
    const current = gesture.current;
    gesture.current = null;

    if (current?.kind === "pan" && !current.moved && !cancelled)
      store.clearSelection();
    if (current?.kind === "marquee") store.setMarquee(null);
    if (current?.kind === "drag") store.setDragging([]);
    if (current?.kind === "edge") {
      store.setEdgeDrag(null);
      const edge = store.getState().edges.find((e) => e.id === current.id);
      if (
        cancelled ||
        !current.moved ||
        !edge ||
        edge.source !== current.source ||
        edge.target !== current.target
      )
        return;
      const drop = edgeDropAt(edge, event);
      if (drop) store.options.onEdgeDrop?.(edge, drop);
    }
    if (current?.kind === "connect") {
      const pending = store.getState().connection;
      store.setConnection(null);
      const hit = cancelled
        ? null
        : event.currentTarget.ownerDocument.elementFromPoint(
            event.clientX,
            event.clientY,
          );
      // Dropping on a node body uses its only port of the matching type.
      const portElement =
        hit?.closest<HTMLElement>("[data-canvas-port]") ??
        soleOppositePort(hit, pending?.type);
      if (portElement?.closest('[data-slot="canvas"]') !== event.currentTarget)
        return;
      const nodeId =
        portElement?.closest<HTMLElement>("[data-canvas-node]")?.dataset
          .canvasNode;
      const type = portElement?.dataset.portType as PortType | undefined;
      if (
        !pending ||
        !portElement ||
        nodeId === undefined ||
        !type ||
        type === pending.type
      )
        return;

      const here = { node: pending.node, port: pending.port };
      const there = { node: nodeId, port: portElement.dataset.canvasPort! };
      const [source, target] =
        pending.type === "source" ? [here, there] : [there, here];
      const connection: CanvasConnection = {
        source: source.node,
        sourcePort: source.port,
        target: target.node,
        targetPort: target.port,
      };
      store.connect(connection);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    const target = event.target as Element;
    if (
      event.defaultPrevented ||
      (gesture.current && event.key !== "Escape") ||
      target.closest('[data-slot="canvas"]') !== event.currentTarget ||
      target.closest(`[data-canvas-overlay], ${INTERACTIVE}`)
    )
      return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    const state = store.getState();
    const nudge = event.shiftKey ? 10 : 1;
    const arrows: Record<string, Point> = {
      arrowleft: { x: -nudge, y: 0 },
      arrowright: { x: nudge, y: 0 },
      arrowup: { x: 0, y: -nudge },
      arrowdown: { x: 0, y: nudge },
    };

    if (key === " ") spaceHeld.current = true;
    else if (mod && key === "z") event.shiftKey ? store.redo() : store.undo();
    else if (mod && key === "y") store.redo();
    else if (mod && key === "a") store.selectAll();
    else if (mod && key === "0") store.zoomTo(1, undefined, { animate: true });
    else if (key === "delete" || key === "backspace") store.deleteSelection();
    else if (key === "escape") {
      gesture.current = null;
      store.setConnection(null);
      store.setEdgeDrag(null);
      store.setMarquee(null);
      store.setDragging([]);
      store.clearSelection();
    } else if (!mod && (key === "+" || key === "="))
      store.zoomBy(1.25, undefined, { animate: true });
    else if (!mod && (key === "-" || key === "_"))
      store.zoomBy(0.8, undefined, { animate: true });
    else if (event.shiftKey && (key === "!" || event.code === "Digit1"))
      store.fitView({ animate: true });
    else if (arrows[key] && state.selection.nodes.size) {
      const origins = new Map(
        state.nodes
          .filter((n) => state.selection.nodes.has(n.id))
          .map((n) => [n.id, n.position]),
      );
      if (!event.repeat) nudges.current.delete(key);
      if (
        store.moveNodes(origins, arrows[key], {
          history: !nudges.current.has(key),
        })
      )
        nudges.current.add(key);
    } else return;
    event.preventDefault();
  };

  return (
    <CanvasContext.Provider value={store}>
      <div
        ref={rootRef}
        tabIndex={0}
        data-slot="canvas"
        data-connecting={connecting || undefined}
        data-dragging-edge={draggingEdge || undefined}
        className={cn(
          "data-[dragging-edge]:cursor-grabbing relative touch-none overflow-hidden bg-background outline-none select-none [&_:is(input,textarea,[contenteditable])]:select-text",
          className,
        )}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(event) => {
          onPointerUp?.(event);
          finish(event, event.defaultPrevented);
        }}
        onPointerCancel={(event) => {
          onPointerCancel?.(event);
          finish(event, true);
        }}
        onLostPointerCapture={(event) => {
          onLostPointerCapture?.(event);
          if (
            (event.target as Element).closest('[data-slot="canvas"]') ===
              event.currentTarget &&
            !event.currentTarget.hasPointerCapture(event.pointerId)
          )
            finish(event, true);
        }}
        onContextMenu={(event) => {
          onContextMenu?.(event);
          if (
            (event.target as Element).closest('[data-slot="canvas"]') !==
            event.currentTarget
          )
            return;
          // Opening a menu ends the press that opened it.
          const captured = event.target as Element;
          for (const id of pointers.current.keys()) {
            if (event.currentTarget.hasPointerCapture(id))
              event.currentTarget.releasePointerCapture(id);
            else if (captured.hasPointerCapture(id))
              captured.releasePointerCapture(id);
          }
          pointers.current.clear();
          gesture.current = null;
          store.setConnection(null);
          store.setEdgeDrag(null);
          store.setMarquee(null);
          store.setDragging([]);
        }}
        onKeyDown={handleKeyDown}
        onKeyUp={(event) => {
          if (event.key === " ") spaceHeld.current = false;
          nudges.current.delete(event.key.toLowerCase());
          onKeyUp?.(event);
        }}
        onBlur={(event) => {
          spaceHeld.current = false;
          nudges.current.clear();
          onBlur?.(event);
        }}
        {...rest}
      >
        {background}
        {nodeLayers && (
          <ViewportLayer store={store}>
            <EdgesLayer
              edgePath={edgePath}
              edgeArrows={edgeArrows}
              edgeClassName={
                edgeClassName as EdgesLayerProps["edgeClassName"] | undefined
              }
              edgeStyle={edgeStyle as EdgesLayerProps["edgeStyle"] | undefined}
            />
            <NodesLayer
              renderNode={renderNode as RenderCanvasNode<unknown> | undefined}
            />
          </ViewportLayer>
        )}
        <MarqueeLayer />
        {edgeDropLabel && (
          <EdgeDropLabel
            label={edgeDropLabel as NonNullable<EdgeDropLabelProps["label"]>}
          />
        )}
        <RailsLayer store={store} />
        {children}
      </div>
    </CanvasContext.Provider>
  );
}

function ViewportLayer({
  store,
  children,
}: {
  store: CanvasStore<any, any>;
  children: ReactNode;
}) {
  const viewport = useCanvasSelector((s) => s.viewport, store);
  return (
    <div
      className="absolute top-0 left-0 origin-top-left"
      style={{
        transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
      }}
    >
      {children}
    </div>
  );
}

const MarqueeLayer = () => {
  const marquee = useCanvasSelector((s) => s.marquee);
  const viewport = useCanvasSelector((s) => s.viewport);
  if (!marquee) return null;
  return (
    <div
      className="pointer-events-none absolute rounded-sm border border-primary bg-primary/10"
      style={{
        left: marquee.x * viewport.zoom + viewport.x,
        top: marquee.y * viewport.zoom + viewport.y,
        width: marquee.width * viewport.zoom,
        height: marquee.height * viewport.zoom,
      }}
    />
  );
};

type EdgeDropLabelProps = {
  label: (edge: CanvasEdge<unknown>, drop: CanvasEdgeDrop) => ReactNode;
};

function EdgeDropLabel({ label }: EdgeDropLabelProps) {
  const drag = useCanvasSelector((s) => s.edgeDrag);
  const edges = useCanvasSelector((s) => s.edges);
  const viewport = useCanvasSelector((s) => s.viewport);
  const size = useCanvasSelector((s) => s.size);
  const edge = drag && edges.find((e) => e.id === drag.id);
  const text = edge && drag.drop && label(edge, drag.drop);
  if (!text) return null;
  const x = drag.pointer.x * viewport.zoom + viewport.x;
  const y = drag.pointer.y * viewport.zoom + viewport.y;
  const before = x > size.width / 2;
  return (
    <div
      className={cn(
        "pointer-events-none absolute z-20 w-max max-w-64 rounded-md bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md",
        drag.drop?.type === "remove" && "text-destructive",
      )}
      style={{
        left: clamp(x, 8, size.width - 8) + (before ? -12 : 12),
        top: clamp(y + 16, 8, size.height - 36),
        transform: before ? "translateX(-100%)" : undefined,
      }}
    >
      {text}
    </div>
  );
}

const RAIL_INSET = 10;

// World point on a rail at height `y`, kept inside the visible area.
function railPoint(
  state: CanvasState<unknown, unknown>,
  rail: "left" | "right",
  y: number,
): Point {
  const { viewport: v, size } = state;
  const top = -v.y / v.zoom;
  const bottom = (size.height - v.y) / v.zoom;
  const inset = RAIL_INSET / v.zoom;
  return {
    x:
      rail === "left"
        ? -v.x / v.zoom + inset
        : (size.width - v.x) / v.zoom - inset,
    y: clamp(y, top + inset, bottom - inset),
  };
}

function RailsLayer({ store }: { store: CanvasStore<any, any> }) {
  const rails = store.options.rails;
  if (!rails) return null;
  return (["left", "right"] as const).map((side) => {
    const rail = rails[side];
    if (!rail) return null;
    return (
      <div
        key={side}
        data-canvas-node={rail.id}
        data-canvas-rail={side}
        data-canvas-port="rail"
        data-port-type={side === "left" ? "source" : "target"}
        data-port-side={side === "left" ? "right" : "left"}
        title={rail.label}
        className={cn(
          "group/rail absolute inset-y-0 z-10 flex cursor-crosshair justify-center",
          side === "left" ? "left-0" : "right-0",
        )}
        style={{ width: RAIL_INSET * 2 }}
      >
        <div className="pointer-events-none my-2 w-1 rounded-full bg-muted-foreground/40 transition-colors group-hover/rail:bg-primary in-data-[connecting]:bg-primary/60" />
        {rail.label && (
          <span
            className={cn(
              "pointer-events-none absolute text-[10px] tracking-wide whitespace-nowrap text-muted-foreground uppercase",
              side === "left" ? "top-2 left-full" : "top-2 right-full",
            )}
          >
            {rail.label}
          </span>
        )}
      </div>
    );
  });
}

type NodeContextValue = {
  id: string;
  selected: boolean;
};
const NodeContext = createContext<NodeContextValue | null>(null);

export function useCanvasNode() {
  const node = useContext(NodeContext);
  if (!node) throw new Error("useCanvasNode must be used inside a canvas node");
  return { id: node.id, selected: node.selected };
}

const NodesLayer = memo(function NodesLayer({
  renderNode,
}: {
  renderNode?: RenderCanvasNode<unknown>;
}) {
  const nodes = useCanvasSelector((s) => s.nodes);
  const selected = useCanvasSelector((s) => s.selection.nodes);
  return nodes.map((node) => (
    <NodeView
      key={node.id}
      node={node}
      selected={selected.has(node.id)}
      renderNode={renderNode}
    />
  ));
});

const NodeView = memo(function NodeView({
  node,
  selected,
  renderNode,
}: {
  node: CanvasNode<unknown>;
  selected: boolean;
  renderNode?: RenderCanvasNode<unknown>;
}) {
  const store = useCanvasStore();
  const ref = useRef<HTMLDivElement>(null);
  const { id } = node;
  const receivesEdge = useCanvasSelector(
    ({ edgeDrag }) =>
      edgeDrag?.drop?.type === "insert" && edgeDrag.drop.node === id,
  );

  const remeasure = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    const { zoom } = store.getState().viewport;
    const box = element.getBoundingClientRect();
    const ports: Record<string, MeasuredPort> = Object.create(null);
    for (const port of element.querySelectorAll<HTMLElement>(
      "[data-canvas-port]",
    )) {
      if (port.closest("[data-canvas-node]") !== element) continue;
      const r = port.getBoundingClientRect();
      const side = port.dataset.portSide as PortSide;
      ports[port.dataset.canvasPort!] = {
        x: (r.left + r.width / 2 - box.left) / zoom,
        y: (r.top + r.height / 2 - box.top) / zoom,
        type: port.dataset.portType as PortType,
        side,
        length:
          (side === "left" || side === "right" ? r.height : r.width) / zoom,
      };
    }
    store.setMeasured(id, {
      width: element.offsetWidth,
      height: element.offsetHeight,
      ports,
    });
  }, [store, id]);

  useLayoutEffect(() => {
    remeasure();
    const element = ref.current!;
    const resize = new ResizeObserver(remeasure);
    resize.observe(element);
    const mutations = new MutationObserver((records) => {
      if (
        records.some(
          ({ target, type }) => target !== element || type === "childList",
        )
      )
        remeasure();
    });
    mutations.observe(element, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        "class",
        "style",
        "data-canvas-port",
        "data-port-type",
        "data-port-side",
      ],
    });
    return () => {
      resize.disconnect();
      mutations.disconnect();
      store.setMeasured(id, null);
    };
  }, [store, id, remeasure]);

  const label = (node.data as { label?: unknown } | null)?.label;

  return (
    <NodeContext.Provider value={{ id, selected }}>
      <div
        ref={ref}
        data-canvas-node={id}
        data-selected={selected || undefined}
        data-receives-edge={receivesEdge || undefined}
        className="absolute top-0 left-0"
        style={{
          transform: `translate(${node.position.x}px, ${node.position.y}px)`,
          width: node.width,
          height: node.height,
        }}
      >
        {renderNode ? (
          renderNode(node, { selected })
        ) : (
          <CanvasNodeCard>{String(label ?? id)}</CanvasNodeCard>
        )}
      </div>
    </NodeContext.Provider>
  );
});

export function CanvasNodeCard({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  const node = useContext(NodeContext);
  return (
    <div
      data-slot="canvas-node-card"
      className={cn(
        "relative min-w-32 cursor-grab rounded-lg border bg-card px-3 py-2 text-sm text-card-foreground shadow-sm transition-shadow active:cursor-grabbing in-data-[receives-edge]:ring-2 in-data-[receives-edge]:ring-primary",
        node?.selected && "ring-2 ring-primary",
        className,
      )}
      {...props}
    />
  );
}

const portPlacement: Record<PortSide, string> = {
  left: "top-1/2 left-0 -translate-x-1/2 -translate-y-1/2",
  right: "top-1/2 right-0 translate-x-1/2 -translate-y-1/2",
  top: "top-0 left-1/2 -translate-x-1/2 -translate-y-1/2",
  bottom: "bottom-0 left-1/2 -translate-x-1/2 translate-y-1/2",
};

export type CanvasPortProps = {
  id: string;
  type: PortType;
  // Defaults to right for sources and left for targets.
  side?: PortSide;
  // Fraction [start, end] of the side covered; renders the port as a bar.
  span?: [number, number];
} & HTMLAttributes<HTMLDivElement>;

export function CanvasPort({
  id,
  type,
  side,
  span,
  className,
  style,
  ...props
}: CanvasPortProps) {
  const placement = side ?? (type === "source" ? "right" : "left");
  const vertical = placement === "left" || placement === "right";
  const bar = span && {
    [vertical ? "top" : "left"]: `calc(${span[0] * 100}% + 4px)`,
    [vertical ? "height" : "width"]:
      `calc(${(span[1] - span[0]) * 100}% - 8px)`,
  };

  return (
    <div
      data-canvas-port={id}
      data-port-type={type}
      data-port-side={placement}
      className={cn(
        "absolute z-10 cursor-crosshair rounded-full border-2 border-background bg-muted-foreground transition-[scale,background-color] hover:bg-primary",
        type === "target" && "in-data-[connecting]:bg-primary/70",
        "in-data-[dragging-edge]:bg-primary/70",
        span
          ? cn(sideBarPlacement[placement], vertical ? "w-2" : "h-2")
          : cn("size-3 hover:scale-125", portPlacement[placement]),
        className,
      )}
      style={{ ...bar, ...style }}
      {...props}
    />
  );
}

const sideBarPlacement: Record<PortSide, string> = {
  left: "left-0 -translate-x-1/2",
  right: "right-0 translate-x-1/2",
  top: "top-0 -translate-y-1/2",
  bottom: "bottom-0 translate-y-1/2",
};

function soleOppositePort(hit: Element | null | undefined, type?: PortType) {
  const node = hit?.closest<HTMLElement>("[data-canvas-node]");
  if (!node || !type) return null;
  const wanted = type === "source" ? "target" : "source";
  const ports = [
    ...node.querySelectorAll<HTMLElement>(`[data-port-type="${wanted}"]`),
  ].filter((port) => port.closest("[data-canvas-node]") === node);
  return ports.length === 1 ? ports[0] : null;
}

function endpoint(
  measured: Readonly<Record<string, MeasuredNode>>,
  nodes: Map<string, CanvasNode<unknown>>,
  nodeId: string,
  portId: string | undefined,
  toward: Point,
  kind: CanvasEdgePath,
): Anchor | null {
  const node = nodes.get(nodeId);
  if (!node) return null;
  const dimensions = measured[nodeId];
  const port = portId !== undefined ? dimensions?.ports[portId] : undefined;
  if (port) {
    const point = { x: node.position.x + port.x, y: node.position.y + port.y };
    // Long ports (a whole node side) slide the anchor towards the other end.
    const slack = Math.max(0, port.length / 2 - 12);
    if (port.side === "left" || port.side === "right")
      point.y = clamp(toward.y, point.y - slack, point.y + slack);
    else point.x = clamp(toward.x, point.x - slack, point.x + slack);
    return { point, side: port.side };
  }
  return rectAnchor(nodeRect(node, dimensions), toward, kind);
}

const oppositeSide: Record<PortSide, PortSide> = {
  left: "right",
  right: "left",
  top: "bottom",
  bottom: "top",
};

type EdgesLayerProps = {
  edgeStyle?: (
    edge: CanvasEdge<unknown>,
    selected: boolean,
  ) => CanvasEdgeStyle | undefined;
  edgePath: CanvasEdgePath;
  edgeArrows: boolean;
  edgeClassName?: (
    edge: CanvasEdge<unknown>,
    selected: boolean,
  ) => string | undefined;
};

const EdgesLayer = memo(function EdgesLayer({
  edgePath,
  edgeArrows,
  edgeClassName,
  edgeStyle,
}: EdgesLayerProps) {
  const nodes = useCanvasSelector((s) => s.nodes);
  const edges = useCanvasSelector((s) => s.edges);
  const measured = useCanvasSelector((s) => s.measured);
  const selected = useCanvasSelector((s) => s.selection.edges);
  const connection = useCanvasSelector((s) => s.connection);
  const edgeDrag = useCanvasSelector((s) => s.edgeDrag);
  const store = useCanvasStore();
  const rails = store.options.rails;
  // Rail endpoints sit on the visible canvas edge, so they follow the viewport.
  useCanvasSelector((s) => (rails ? s.viewport : null));
  useCanvasSelector((s) => (rails ? s.size : null));
  const railSide = (id: string) =>
    id === rails?.left?.id ? "left" : id === rails?.right?.id ? "right" : null;
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const centerOf = (id: string): Point | null => {
    const node = byId.get(id);
    return node ? rectCenter(nodeRect(node, measured[id])) : null;
  };

  const renderEdge = (edge: CanvasEdge<unknown>) => {
    const kind = edge.path ?? edgePath;
    const sourceRail = railSide(edge.source);
    const targetRail = railSide(edge.target);
    const rail = sourceRail ?? targetRail;
    if (rail) {
      const id = sourceRail ? edge.target : edge.source;
      const port = sourceRail ? edge.targetPort : edge.sourcePort;
      const center = centerOf(id);
      if (!center) return null;
      const state = store.getState();
      const nodeAnchor = endpoint(
        measured,
        byId,
        id,
        port,
        railPoint(state, rail, center.y),
        kind,
      );
      if (!nodeAnchor) return null;
      const railAnchor: Anchor = {
        point: railPoint(state, rail, nodeAnchor.point.y),
        side: rail === "left" ? "right" : "left",
      };
      return sourceRail
        ? drawEdge(edge, kind, railAnchor, nodeAnchor)
        : drawEdge(edge, kind, nodeAnchor, railAnchor);
    }
    const sourceCenter = centerOf(edge.source);
    const targetCenter = centerOf(edge.target);
    if (!sourceCenter || !targetCenter) return null;
    const from = endpoint(
      measured,
      byId,
      edge.source,
      edge.sourcePort,
      targetCenter,
      kind,
    );
    const to = endpoint(
      measured,
      byId,
      edge.target,
      edge.targetPort,
      sourceCenter,
      kind,
    );
    if (!from || !to) return null;
    if (edgeDrag?.id === edge.id)
      return <g key={edge.id}>{drawDragged(kind, from, to)}</g>;
    return drawEdge(edge, kind, from, to);
  };

  // The dragged edge as it would end up, or bent to the pointer while nothing takes it.
  const drawDragged = (kind: CanvasEdgePath, from: Anchor, to: Anchor) => {
    const { pointer, drop } = edgeDrag!;
    const forward = from.point.x <= to.point.x;
    let entry: Anchor = { point: pointer, side: forward ? "left" : "right" };
    let exit: Anchor = { point: pointer, side: forward ? "right" : "left" };
    let segments: [Anchor, Anchor][] = [];

    if (drop?.type === "reconnect") {
      const port = endpoint(
        measured,
        byId,
        drop.node,
        drop.port,
        drop.end === "source" ? to.point : from.point,
        kind,
      );
      if (port) segments = [drop.end === "source" ? [port, to] : [from, port]];
    } else {
      const node = drop?.type === "insert" && byId.get(drop.node);
      if (node) {
        const rect = nodeRect(node, measured[node.id]);
        // Goes through the node's first input and output when it has them.
        const first = (type: PortType, fallback: Anchor): Anchor => {
          const [port] = Object.values(measured[node.id]?.ports ?? {})
            .filter((p) => p.type === type)
            .sort((a, b) => a.y - b.y);
          return port
            ? {
                point: {
                  x: node.position.x + port.x,
                  y: node.position.y + port.y,
                },
                side: port.side,
              }
            : fallback;
        };
        entry = first("target", rectAnchor(rect, from.point, kind));
        exit = first("source", rectAnchor(rect, to.point, kind));
      }
      segments = [
        [from, entry],
        [exit, to],
      ];
    }

    return segments.map(([start, end], i) => {
      const arrow = edgeArrows && (drop?.type === "insert" || end === to);
      const { d, end: tip, direction } = edgeGeometry(kind, start, end, arrow);
      return (
        <g
          key={i}
          className={
            drop?.type === "remove"
              ? "text-[color-mix(in_oklab,var(--destructive)_60%,var(--background))]"
              : "text-primary"
          }
        >
          <path
            d={d}
            fill="none"
            stroke="currentColor"
            strokeWidth={2.5}
            strokeDasharray={drop?.type === "remove" ? "3 6" : "6 4"}
            strokeLinecap="round"
          />
          {arrow && <path d={arrowHead(tip, direction)} fill="currentColor" />}
        </g>
      );
    });
  };

  const drawEdge = (
    edge: CanvasEdge<unknown>,
    kind: CanvasEdgePath,
    from: Anchor,
    to: Anchor,
  ) => {
    // Keep the arrow tip clear of the target port dot.
    if (
      edgeArrows &&
      edge.targetPort !== undefined &&
      measured[edge.target]?.ports[edge.targetPort]
    ) {
      const v = sideVector[to.side];
      to = {
        ...to,
        point: { x: to.point.x + v.x * 7, y: to.point.y + v.y * 7 },
      };
    }
    const geometry = edgeGeometry(kind, from, to, edgeArrows);
    const isSelected = selected.has(edge.id);
    const look = edgeStyle?.(edge, isSelected);
    if (look?.hidden) return null;

    return (
      <g
        key={edge.id}
        data-canvas-edge={edge.id}
        data-selected={isSelected || undefined}
        className={cn(
          "cursor-pointer text-[color-mix(in_oklab,var(--muted-foreground)_70%,var(--background))] hover:text-muted-foreground",
          store.options.onEdgeDrop &&
            store.options.isEdgeDraggable?.(edge) !== false &&
            "cursor-grab hover:text-primary",
          isSelected && "text-primary hover:text-primary",
          edgeClassName?.(edge, isSelected),
        )}
        style={look?.color && !isSelected ? { color: look.color } : undefined}
      >
        <path
          d={`${geometry.d} L${geometry.end.x},${geometry.end.y}`}
          fill="none"
          stroke="transparent"
          strokeWidth={14}
          style={{ pointerEvents: "stroke" }}
        />
        <path
          d={geometry.d}
          fill="none"
          stroke="currentColor"
          strokeWidth={(look?.width ?? 2) + (isSelected ? 0.5 : 0)}
          strokeDasharray={look?.dash}
          strokeLinecap="round"
        />
        {edgeArrows && (
          <path
            d={arrowHead(geometry.end, geometry.direction)}
            fill="currentColor"
          />
        )}
      </g>
    );
  };

  let preview: ReactNode = null;
  if (connection) {
    const geometry = edgeGeometry(
      edgePath,
      { point: connection.point, side: connection.side },
      { point: connection.pointer, side: oppositeSide[connection.side] },
    );
    preview = (
      <path
        d={geometry.d}
        fill="none"
        className="stroke-primary"
        strokeWidth={2}
        strokeDasharray="6 4"
      />
    );
  }

  return (
    <svg
      className="pointer-events-none absolute top-0 left-0 overflow-visible"
      width={1}
      height={1}
    >
      {edges.map(renderEdge)}
      {preview}
    </svg>
  );
});
