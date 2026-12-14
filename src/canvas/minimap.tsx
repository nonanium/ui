import {
  useLayoutEffect,
  useRef,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { cn } from "../lib/utils.js";
import { nodeRect, unionRects } from "./geometry.js";
import { useCanvasStore } from "./store.js";
import type { Rect } from "./types.js";

export type CanvasMinimapProps = {
  width?: number;
  height?: number;
} & HTMLAttributes<HTMLDivElement>;

// Node changes redraw at most this often; viewport changes redraw on the next frame.
const NODE_REDRAW_MS = 200;

// Overview of the whole graph, drawn on a canvas so thousands of nodes stay cheap.
export function CanvasMinimap({
  width = 200,
  height = 140,
  className,
  ...props
}: CanvasMinimapProps) {
  const store = useCanvasStore();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const nodeRef = useRef<HTMLSpanElement>(null);
  const selectedRef = useRef<HTMLSpanElement>(null);
  const map = useRef({
    bounds: { x: 0, y: 0, width: 1, height: 1 } as Rect,
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    // Bounds stay frozen while dragging so the map doesn't shift under the pointer.
    frozen: false,
  });

  useLayoutEffect(() => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;
    let frame = 0;
    let timer = 0;
    let lastNodes = 0;
    let previous = store.getState();
    const layer = document.createElement("canvas");
    const cache = {
      nodes: null as unknown,
      measured: null as unknown,
      selection: null as unknown,
      rects: [] as Rect[],
      content: null as Rect | null,
      key: "",
    };

    const draw = () => {
      frame = 0;
      const { nodes, measured, selection, viewport, size } = store.getState();
      const dpr = window.devicePixelRatio || 1;
      const pixelWidth = Math.round(width * dpr);
      const pixelHeight = Math.round(height * dpr);
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      const view = {
        x: -viewport.x / viewport.zoom,
        y: -viewport.y / viewport.zoom,
        width: size.width / viewport.zoom,
        height: size.height / viewport.zoom,
      };
      const m = map.current;
      // Node rects and their bounds are cached per document.
      if (cache.nodes !== nodes || cache.measured !== measured) {
        cache.nodes = nodes;
        cache.measured = measured;
        cache.rects = nodes.map((node) => nodeRect(node, measured[node.id]));
        cache.content = unionRects(cache.rects);
        cache.key = "";
      }
      if (!m.frozen) {
        const content = unionRects(
          cache.content ? [view, cache.content] : [view],
        )!;
        const pad = Math.max(content.width, content.height) * 0.05;
        m.bounds = {
          x: content.x - pad,
          y: content.y - pad,
          width: content.width + pad * 2,
          height: content.height + pad * 2,
        };
      }
      const { bounds } = m;
      m.scale = Math.min(
        width / (bounds.width || 1),
        height / (bounds.height || 1),
      );
      m.offsetX = (width - bounds.width * m.scale) / 2;
      m.offsetY = (height - bounds.height * m.scale) / 2;
      const box = (r: Rect, min: number): Rect => ({
        x: (r.x - bounds.x) * m.scale + m.offsetX,
        y: (r.y - bounds.y) * m.scale + m.offsetY,
        width: Math.max(r.width * m.scale, min),
        height: Math.max(r.height * m.scale, min),
      });

      // Nodes are painted into a layer that is reused while the map bounds stay put.
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height},${dpr}`;
      if (cache.key !== key || cache.selection !== selection) {
        cache.key = key;
        cache.selection = selection;
        layer.width = canvas.width;
        layer.height = canvas.height;
        const lctx = layer.getContext("2d")!;
        lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const paint = (selected: boolean) => {
          lctx.beginPath();
          nodes.forEach((node, i) => {
            if (selection.nodes.has(node.id) !== selected) return;
            const r = box(cache.rects[i], 2);
            lctx.rect(r.x, r.y, r.width, r.height);
          });
          lctx.fill();
        };
        lctx.fillStyle = getComputedStyle(nodeRef.current!).color;
        paint(false);
        lctx.fillStyle = getComputedStyle(selectedRef.current!).color;
        paint(true);
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(layer, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = getComputedStyle(selectedRef.current!).color;

      const v = box(view, 0);
      ctx.globalAlpha = 0.1;
      ctx.beginPath();
      ctx.roundRect(v.x, v.y, v.width, v.height, 3);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(draw);
    };

    draw();
    const unsubscribe = store.subscribe(() => {
      const state = store.getState();
      const moved =
        state.nodes !== previous.nodes || state.measured !== previous.measured;
      const looked =
        state.viewport !== previous.viewport ||
        state.size !== previous.size ||
        state.selection !== previous.selection;
      previous = state;
      if (looked) return schedule();
      if (!moved || timer) return;
      const wait = NODE_REDRAW_MS - (performance.now() - lastNodes);
      timer = window.setTimeout(
        () => {
          timer = 0;
          lastNodes = performance.now();
          schedule();
        },
        Math.max(0, wait),
      );
    });
    // Theme switches change the resolved colours.
    const theme = new MutationObserver(() => {
      cache.key = "";
      schedule();
    });
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    return () => {
      unsubscribe();
      theme.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [store, width, height]);

  const moveTo = (event: ReactPointerEvent<HTMLDivElement>) => {
    const { bounds, scale, offsetX, offsetY } = map.current;
    const box = event.currentTarget.getBoundingClientRect();
    store.centerOn({
      x:
        (event.clientX - box.left - event.currentTarget.clientLeft - offsetX) /
          scale +
        bounds.x,
      y:
        (event.clientY - box.top - event.currentTarget.clientTop - offsetY) /
          scale +
        bounds.y,
    });
  };

  return (
    <div
      data-canvas-overlay=""
      data-slot="canvas-minimap"
      className={cn(
        "absolute right-3 bottom-3 cursor-pointer overflow-hidden rounded-lg border bg-card/90 shadow-sm backdrop-blur-sm",
        className,
      )}
      style={{ width, height }}
      onPointerDown={(event) => {
        if (event.button !== 0 || map.current.frozen) return;
        map.current.frozen = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        moveTo(event);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          moveTo(event);
      }}
      onLostPointerCapture={() => {
        map.current.frozen = false;
      }}
      {...props}
    >
      <canvas ref={canvasRef} className="block" style={{ width, height }} />
      <span ref={nodeRef} hidden className="text-muted-foreground/40" />
      <span ref={selectedRef} hidden className="text-primary" />
    </div>
  );
}
