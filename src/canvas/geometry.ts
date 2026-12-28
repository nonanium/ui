import type {
  CanvasEdgePath,
  CanvasNode,
  MeasuredNode,
  Point,
  PortSide,
  Rect,
  Viewport,
} from "./types.js";

export const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

export function screenToWorld(point: Point, viewport: Viewport): Point {
  return {
    x: (point.x - viewport.x) / viewport.zoom,
    y: (point.y - viewport.y) / viewport.zoom,
  };
}

export function worldToScreen(point: Point, viewport: Viewport): Point {
  return {
    x: point.x * viewport.zoom + viewport.x,
    y: point.y * viewport.zoom + viewport.y,
  };
}

// Zoom so the world point under `around` (screen space) stays put.
export function zoomAround(
  viewport: Viewport,
  zoom: number,
  around: Point,
): Viewport {
  const ratio = zoom / viewport.zoom;
  return {
    zoom,
    x: around.x - (around.x - viewport.x) * ratio,
    y: around.y - (around.y - viewport.y) * ratio,
  };
}

export function rectFromPoints(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

export function rectsIntersect(a: Rect, b: Rect) {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

export function unionRects(rects: Rect[]): Rect | null {
  if (rects.length === 0) return null;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function nodeRect(
  node: CanvasNode<unknown>,
  measured?: MeasuredNode,
): Rect {
  return {
    ...node.position,
    width: node.width ?? measured?.width ?? 0,
    height: node.height ?? measured?.height ?? 0,
  };
}

const center = (r: Rect): Point => ({
  x: r.x + r.width / 2,
  y: r.y + r.height / 2,
});

// Point where the ray from the rect's centre towards `toward` leaves the rect.
function clipToRect(rect: Rect, toward: Point): Point {
  const c = center(rect);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  if (dx === 0 && dy === 0) return c;
  const t = Math.min(
    dx === 0 ? Infinity : rect.width / 2 / Math.abs(dx),
    dy === 0 ? Infinity : rect.height / 2 / Math.abs(dy),
  );
  return { x: c.x + dx * Math.min(t, 1), y: c.y + dy * Math.min(t, 1) };
}

function facingSide(rect: Rect, toward: Point): PortSide {
  const c = center(rect);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  if (Math.abs(dx) * rect.height >= Math.abs(dy) * rect.width)
    return dx >= 0 ? "right" : "left";
  return dy >= 0 ? "bottom" : "top";
}

function sideMidpoint(rect: Rect, side: PortSide): Point {
  const c = center(rect);
  if (side === "left") return { x: rect.x, y: c.y };
  if (side === "right") return { x: rect.x + rect.width, y: c.y };
  if (side === "top") return { x: c.x, y: rect.y };
  return { x: c.x, y: rect.y + rect.height };
}

export type Anchor = { point: Point; side: PortSide };

// Anchor for an edge end without a measured port, facing the other end.
export function rectAnchor(
  rect: Rect,
  toward: Point,
  kind: CanvasEdgePath,
): Anchor {
  const side = facingSide(rect, toward);
  return {
    side,
    point:
      kind === "straight" ? clipToRect(rect, toward) : sideMidpoint(rect, side),
  };
}

export const rectCenter = center;

export const sideVector: Record<PortSide, Point> = {
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
  top: { x: 0, y: -1 },
  bottom: { x: 0, y: 1 },
};

const ARROW_SIZE = 9;

export type EdgeGeometry = {
  d: string;
  end: Point;
  direction: Point;
};

export function edgeGeometry(
  kind: CanvasEdgePath,
  from: Anchor,
  to: Anchor,
  arrow = false,
): EdgeGeometry {
  const a = from.point;
  const tip = to.point;
  // With an arrow, the line stops at the head's base so it can't show past the tip.
  const inset = arrow ? ARROW_SIZE : 0;

  if (kind === "straight") {
    const direction = { x: tip.x - a.x, y: tip.y - a.y };
    const length = Math.hypot(direction.x, direction.y) || 1;
    const t = Math.max(0, 1 - inset / length);
    return {
      d: `M${a.x},${a.y} L${a.x + direction.x * t},${a.y + direction.y * t}`,
      end: tip,
      direction,
    };
  }

  const va = sideVector[from.side];
  const vb = sideVector[to.side];
  const b = { x: tip.x + vb.x * inset, y: tip.y + vb.y * inset };

  if (kind === "step") {
    const gap = 24;
    const p1 = { x: a.x + va.x * gap, y: a.y + va.y * gap };
    const p2 = { x: tip.x + vb.x * gap, y: tip.y + vb.y * gap };
    const horizontal = va.x !== 0;
    const knee = horizontal
      ? { x: (p1.x + p2.x) / 2, y: p1.y }
      : { x: p1.x, y: (p1.y + p2.y) / 2 };
    const knee2 = horizontal ? { x: knee.x, y: p2.y } : { x: p2.x, y: knee.y };
    const points = [a, p1, knee, knee2, p2, b];
    return {
      d: "M" + points.map((p) => `${p.x},${p.y}`).join(" L"),
      end: tip,
      direction: { x: -vb.x, y: -vb.y },
    };
  }

  const reach = Math.max(40, Math.hypot(b.x - a.x, b.y - a.y) / 2);
  const c1 = { x: a.x + va.x * reach, y: a.y + va.y * reach };
  const c2 = { x: b.x + vb.x * reach, y: b.y + vb.y * reach };
  return {
    d: `M${a.x},${a.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${b.x},${b.y}`,
    end: tip,
    direction: { x: -vb.x, y: -vb.y },
  };
}

export function arrowHead(
  end: Point,
  direction: Point,
  size = ARROW_SIZE,
): string {
  const length = Math.hypot(direction.x, direction.y) || 1;
  const ux = direction.x / length;
  const uy = direction.y / length;
  const bx = end.x - ux * size;
  const by = end.y - uy * size;
  const w = size * 0.55;
  return `M${end.x},${end.y} L${bx - uy * w},${by + ux * w} L${bx + uy * w},${by - ux * w} Z`;
}
