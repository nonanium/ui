import clipping, { type MultiPolygon, type Ring } from "polygon-clipping";
import type { CanvasEdge, Point } from "../types.js";
import type { MeshEngine } from "./engine.js";
import type { MeshEdgeData } from "./simulation.js";
import type { MeshNode } from "./view.js";

export const COMMUNITY_PADDING = 12;

export type RegionShape = {
  hull: Point[];
  path: Path2D;
  contours?: MultiPolygon;
  left: number;
  right: number;
  top: number;
  bottom: number;
  x: number;
  y: number;
};

const cross = (a: Point, b: Point, c: Point) =>
  (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

export function regionShape(points: Point[]): RegionShape {
  points.sort((a, b) => a.x - b.x || a.y - b.y);
  const half = (ordered: Point[]) => {
    const result: Point[] = [];
    for (const point of ordered) {
      while (
        result.length > 1 &&
        cross(result.at(-2)!, result.at(-1)!, point) <= 0
      )
        result.pop();
      result.push(point);
    }
    result.pop();
    return result;
  };
  const hull = [...half(points), ...half(points.reverse())];
  const path = new Path2D();
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity;
  const normal = (a: Point, b: Point) => Math.atan2(a.x - b.x, b.y - a.y);
  for (let i = 0; i < hull.length; i++) {
    const prev = hull[(i + hull.length - 1) % hull.length];
    const point = hull[i];
    const next = hull[(i + 1) % hull.length];
    path.arc(
      point.x,
      point.y,
      COMMUNITY_PADDING,
      normal(prev, point),
      normal(point, next),
    );
    left = Math.min(left, point.x);
    right = Math.max(right, point.x);
    top = Math.min(top, point.y);
    bottom = Math.max(bottom, point.y);
  }
  path.closePath();
  // A vertex mean always lies inside a convex hull, unlike the box centre.
  const centre = hull.reduce(
    (sum, p) => ({
      x: sum.x + p.x / hull.length,
      y: sum.y + p.y / hull.length,
    }),
    { x: 0, y: 0 },
  );
  return {
    hull,
    path,
    ...centre,
    left: left - COMMUNITY_PADDING,
    right: right + COMMUNITY_PADDING,
    top: top - COMMUNITY_PADDING,
    bottom: bottom + COMMUNITY_PADDING,
  };
}

// Sample the same circular offsets as the canvas path only for contacting hulls.
function outline(shape: RegionShape, padding: number): Ring {
  const ring: Ring = [];
  const { hull } = shape;
  for (let i = 0; i < hull.length; i++) {
    const p = hull[i],
      prev = hull[(i + hull.length - 1) % hull.length],
      next = hull[(i + 1) % hull.length];
    const start = Math.atan2(prev.x - p.x, p.y - prev.y);
    const end = Math.atan2(p.x - next.x, next.y - p.y);
    const span = (end - start + Math.PI * 2) % (Math.PI * 2);
    const steps = Math.max(1, Math.ceil(span / (Math.PI / 10)));
    for (let k = 0; k <= steps; k++) {
      const angle = start + (span * k) / steps;
      ring.push([
        p.x + padding * Math.cos(angle),
        p.y + padding * Math.sin(angle),
      ]);
    }
  }
  ring.push(ring[0]);
  return ring;
}

function pressedShape(shape: RegionShape, contours: MultiPolygon): RegionShape {
  const path = new Path2D();
  for (const polygon of contours)
    for (const ring of polygon) {
      path.moveTo(...ring[0]);
      for (let i = 1; i < ring.length; i++) path.lineTo(...ring[i]);
      path.closePath();
    }
  return { ...shape, path, contours };
}

function ringArea(ring: Ring) {
  const [x, y] = ring[0];
  let area = 0;
  for (let i = 1; i < ring.length; i++) {
    const [ax, ay] = ring[i - 1],
      [bx, by] = ring[i];
    area += (ax - x) * (by - y) - (ay - y) * (bx - x);
  }
  return area;
}

// A sleeping outline stays valid only while every overlapping hull is unchanged.
const pressed = new WeakMap<Region, { neighbours: Region[]; result: Region }>();
const expanded = new WeakMap<Region, Ring>();

// The smaller footprint makes a rounded indentation in the larger one.
function pressOutlines(regions: Region[]) {
  // Sweep along the long axis so tall stacks don't compare every pair in a column.
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const { shape } of regions) {
    left = Math.min(left, shape.left);
    top = Math.min(top, shape.top);
    right = Math.max(right, shape.right);
    bottom = Math.max(bottom, shape.bottom);
  }
  const vertical = bottom - top > right - left;
  const start = (r: Region) => (vertical ? r.shape.top : r.shape.left);
  const ordered = regions.slice().sort((a, b) => start(a) - start(b));
  const cuts = new Map<Region, Region[]>();
  const clearance = 8;
  for (let i = 0; i < ordered.length; i++) {
    const a = ordered[i];
    for (let k = i + 1; k < ordered.length; k++) {
      const b = ordered[k];
      if (start(b) > (vertical ? a.shape.bottom : a.shape.right) + clearance)
        break;
      if (
        vertical
          ? a.shape.right + clearance < b.shape.left ||
            b.shape.right + clearance < a.shape.left
          : a.shape.bottom + clearance < b.shape.top ||
            b.shape.bottom + clearance < a.shape.top
      )
        continue;
      const [inner, outer] =
        a.count < b.count || (a.count === b.count && a.groups[0] < b.groups[0])
          ? [a, b]
          : [b, a];
      let masks = cuts.get(outer);
      if (!masks) cuts.set(outer, (masks = []));
      masks.push(inner);
    }
  }
  return regions.map((region) => {
    const neighbours = cuts.get(region);
    if (!neighbours) {
      pressed.delete(region);
      return region;
    }
    // Keep the original left-to-right clipping order, including ties.
    if (vertical && neighbours.length > 1)
      neighbours.sort(
        (a, b) => a.shape.left - b.shape.left || a.groups[0] - b.groups[0],
      );
    const cached = pressed.get(region);
    if (
      cached &&
      cached.neighbours.length === neighbours.length &&
      neighbours.every((inner, i) => cached.neighbours[i] === inner)
    )
      return cached.result;
    const masks = neighbours.map((inner) => {
      let mask = expanded.get(inner);
      if (!mask) {
        mask = outline(inner.shape, COMMUNITY_PADDING + clearance);
        expanded.set(inner, mask);
      }
      return [mask];
    });
    const { shape } = region;
    const ring = outline(shape, COMMUNITY_PADDING);
    const contours = clipping.difference([ring], ...masks);
    // Bounding boxes can be close without the rounded outlines touching.
    const unchanged =
      contours.length === 1 &&
      contours[0].length === 1 &&
      Math.abs(ringArea(ring) - ringArea(contours[0][0])) <= 1e-8;
    const result = unchanged
      ? region
      : { ...region, shape: pressedShape(shape, contours) };
    pressed.set(region, { neighbours, result });
    return result;
  });
}

export function regionContains(shape: RegionShape, x: number, y: number) {
  if (x < shape.left || x > shape.right || y < shape.top || y > shape.bottom)
    return false;
  if (shape.contours) {
    let inside = false;
    for (const polygon of shape.contours)
      for (const ring of polygon)
        for (let i = 1; i < ring.length; i++) {
          const [ax, ay] = ring[i - 1],
            [bx, by] = ring[i];
          if (ay > y !== by > y && x < ax + ((bx - ax) * (y - ay)) / (by - ay))
            inside = !inside;
        }
    return inside;
  }
  const p = { x, y };
  let inside = true;
  for (let i = 0; i < shape.hull.length; i++) {
    const a = shape.hull[i];
    const b = shape.hull[(i + 1) % shape.hull.length];
    if (cross(a, b, p) >= 0) continue;
    inside = false;
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const t = Math.max(
      0,
      Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy)),
    );
    if (Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy)) <= COMMUNITY_PADDING)
      return true;
  }
  return inside;
}

export function regionExit(shape: RegionShape, dx: number, dy: number) {
  const length = Math.hypot(dx, dy);
  if (!length) return 0;
  if (shape.contours) {
    let exit: number | undefined;
    for (const polygon of shape.contours)
      for (const ring of polygon)
        for (let i = 1; i < ring.length; i++) {
          const [ax, ay] = ring[i - 1],
            [bx, by] = ring[i];
          const ex = bx - ax,
            ey = by - ay,
            det = dx * ey - dy * ex;
          if (!det) continue;
          const u = ((ax - shape.x) * dy - (ay - shape.y) * dx) / det;
          if (u < 0 || u > 1) continue;
          const t = ((ax - shape.x) * ey - (ay - shape.y) * ex) / det;
          if (t >= 0 && (exit === undefined || t > exit)) exit = t;
        }
    return exit;
  }
  let t = Infinity;
  for (let i = 0; i < shape.hull.length; i++) {
    const a = shape.hull[i];
    const b = shape.hull[(i + 1) % shape.hull.length];
    const ex = b.x - a.x,
      ey = b.y - a.y;
    const speed = ey * dx - ex * dy;
    if (speed > 0)
      t = Math.min(
        t,
        (cross(a, b, shape) + COMMUNITY_PADDING * Math.hypot(ex, ey)) / speed,
      );
  }
  return Number.isFinite(t) ? t : 0;
}

export type Region = {
  groups: number[];
  shape: RegionShape;
  count: number;
  x: number;
  y: number;
  radar?: number[];
};

type RegionFrame = { region: Region; dx: number; dy: number };
type RegionLink = { a: number; b: number; count: number };

type RegionInput = {
  nodes: readonly MeshNode[];
  edges: readonly CanvasEdge<MeshEdgeData>[];
  group: Int32Array;
  hidden: Uint8Array;
  radius: Float64Array;
  es: Int32Array;
  et: Int32Array;
  members: number[][];
};

export class CommunityRegions {
  links: RegionLink[] | null = null;
  loose: Path2D | null = null;
  displayed: RegionFrame[] = [];
  private regionGeometry = -1;
  private regions: Region[] = [];
  private shapes: (Region | undefined)[] = [];
  private lastX = new Float64Array(0);
  private lastY = new Float64Array(0);
  private pairs: [number, number][] | null = null;
  private pairZoom = 0;
  private merged = new Map<
    number,
    { dx: number; dy: number; region: Region }
  >();

  invalidate(topology = false) {
    this.regionGeometry = -1;
    this.shapes = [];
    if (topology) {
      this.links = null;
      this.displayed = [];
      this.resetPairs();
    }
  }

  resetPairs() {
    this.pairs = null;
  }

  at({ x, y }: Point) {
    return this.displayed.find(({ region, dx, dy }) =>
      regionContains(region.shape, x - dx, y - dy),
    );
  }

  prepare(
    zoom: number,
    far: boolean,
    engine: MeshEngine,
    { nodes, group, hidden, radius, es, et, edges, members }: RegionInput,
    radar: boolean,
    overview: boolean,
  ) {
    if (!this.links) {
      const pairs = new Map<number, RegionLink>();
      const groups = members.length;
      for (let k = 0; k < es.length; k++) {
        const a = es[k],
          b = et[k];
        if (
          a < 0 ||
          b < 0 ||
          hidden[a] ||
          hidden[b] ||
          edges[k].data?.shown === false
        )
          continue;
        const ga = group[a],
          gb = group[b];
        if (ga < 0 || gb < 0 || ga === gb) continue;
        const lo = Math.min(ga, gb),
          hi = Math.max(ga, gb);
        const key = lo * groups + hi;
        const pair = pairs.get(key);
        if (pair) pair.count++;
        else pairs.set(key, { a: lo, b: hi, count: 1 });
      }
      this.links = [...pairs.values()];
    }
    if (this.regionGeometry !== engine.geometry || (overview && !this.loose)) {
      this.regionGeometry = engine.geometry;
      this.merged.clear();
      this.regions = [];
      if (this.lastX.length !== nodes.length) {
        this.lastX = new Float64Array(nodes.length);
        this.lastY = new Float64Array(nodes.length);
        this.shapes = [];
      }
      members.forEach((list, g) => {
        // A local drag doesn't invalidate the hulls of sleeping communities.
        const cached = this.shapes[g];
        if (
          cached &&
          list.every(
            (i) =>
              this.lastX[i] === engine.x[i] && this.lastY[i] === engine.y[i],
          )
        ) {
          this.regions.push(cached);
          return;
        }
        const points: Point[] = [];
        let count = 0,
          scored = 0;
        let scores: number[] | undefined;
        for (const i of list) {
          this.lastX[i] = engine.x[i];
          this.lastY[i] = engine.y[i];
          if (hidden[i]) continue;
          count++;
          const x = engine.x[i],
            y = engine.y[i],
            r = radius[i];
          points.push(
            { x: x - r, y: y - r },
            { x: x + r, y: y - r },
            { x: x + r, y: y + r },
            { x: x - r, y: y + r },
          );
          const values = radar ? nodes[i].data.scores : undefined;
          if (values && values.length >= 3) {
            scores ??= Array(values.length).fill(0);
            if (scores.length !== values.length) continue;
            scored++;
            values.forEach((value, j) => {
              scores![j] += Math.min(1, Math.max(0, value || 0));
            });
          }
        }
        if (!count) return;
        const region = {
          groups: [g],
          shape: regionShape(points),
          count,
          x: engine.groupX[g] ?? 0,
          y: engine.groupY[g] ?? 0,
          radar: scores?.map((value) => value / scored),
        };
        this.shapes[g] = region;
        this.regions.push(region);
      });
      this.regions = pressOutlines(this.regions);
      this.loose = overview ? new Path2D() : null;
      if (this.loose)
        group.forEach((g, i) => {
          if (g < 0 && !hidden[i]) {
            const x = engine.x[i],
              y = engine.y[i],
              r = radius[i];
            this.loose!.moveTo(x + r, y);
            this.loose!.arc(x, y, r, 0, Math.PI * 2);
          }
        });
    }
    const displayed = this.regions.map<RegionFrame>((region) => ({
      region,
      dx: (engine.groupX[region.groups[0]] ?? 0) - region.x,
      dy: (engine.groupY[region.groups[0]] ?? 0) - region.y,
    }));
    this.displayed = far
      ? this.mergeRegions(displayed, zoom, members.length)
      : displayed;
  }

  private mergeRegions(displayed: RegionFrame[], zoom: number, groups: number) {
    const bounds = ({ region: { shape }, dx, dy }: RegionFrame) => ({
      left: shape.left + dx,
      right: shape.right + dx,
      top: shape.top + dy,
      bottom: shape.bottom + dy,
    });
    const box = new Map(
      displayed.map((entry) => [entry.region.groups[0], bounds(entry)]),
    );
    const byGroup = new Map(
      displayed.map((entry) => [entry.region.groups[0], entry]),
    );
    const near = (a: ReturnType<typeof bounds>, b: ReturnType<typeof bounds>) =>
      Math.hypot(
        Math.max(0, a.left - b.right, b.left - a.right),
        Math.max(0, a.top - b.bottom, b.top - a.bottom),
      );
    if (
      !this.pairs ||
      zoom < this.pairZoom * 0.8 ||
      zoom > this.pairZoom * 1.25
    ) {
      this.pairZoom = zoom;
      const linkCounts = new Map(
        this.links!.map(({ a, b, count }) => [a * groups + b, count]),
      );
      const candidates: { a: number; b: number; score: number }[] = [];
      const sorted = [...box].sort((a, b) => a[1].left - b[1].left);
      const reach = 58 / zoom;
      for (let i = 0; i < sorted.length; i++) {
        const [ga, a] = sorted[i];
        for (let j = i + 1; j < sorted.length; j++) {
          const [gb, b] = sorted[j];
          if (b.left - a.right > reach) break;
          const distance = near(a, b);
          if (distance > reach) continue;
          const lo = Math.min(ga, gb),
            hi = Math.max(ga, gb);
          const count = linkCounts.get(lo * groups + hi) ?? 0;
          candidates.push({
            a: lo,
            b: hi,
            score: distance * zoom - 8 * Math.min(3, Math.log2(1 + count)),
          });
        }
      }
      this.pairs = [];
      const used = new Set<number>();
      for (const { a, b } of candidates.sort(
        (a, b) => a.score - b.score || a.a - b.a || a.b - b.b,
      )) {
        if (used.has(a) || used.has(b)) continue;
        this.pairs.push([a, b]);
        used.add(a);
        used.add(b);
      }
    }
    const merged: RegionFrame[] = [];
    for (const [ga, gb] of this.pairs) {
      const a = byGroup.get(ga),
        b = byGroup.get(gb);
      if (!a || !b || a.region.shape.contours || b.region.shape.contours)
        continue;
      const ba = box.get(ga)!,
        bb = box.get(gb)!;
      if (near(ba, bb) * zoom > 72) continue;
      const union = {
        left: Math.min(ba.left, bb.left),
        right: Math.max(ba.right, bb.right),
        top: Math.min(ba.top, bb.top),
        bottom: Math.max(ba.bottom, bb.bottom),
      };
      let clear = true;
      for (const [g, other] of box) {
        if (g !== ga && g !== gb && near(union, other) < 3) {
          clear = false;
          break;
        }
      }
      if (!clear) continue;
      let cached = this.merged.get(ga);
      const dx = b.dx - a.dx,
        dy = b.dy - a.dy;
      if (
        !cached ||
        cached.dx !== dx ||
        cached.dy !== dy ||
        cached.region.groups[1] !== gb
      ) {
        cached = {
          dx,
          dy,
          region: {
            groups: [ga, gb],
            count: a.region.count + b.region.count,
            shape: regionShape([
              ...a.region.shape.hull,
              ...b.region.shape.hull.map(({ x, y }) => ({
                x: x + dx,
                y: y + dy,
              })),
            ]),
            x: 0,
            y: 0,
          },
        };
        this.merged.set(ga, cached);
      }
      box.set(ga, union);
      box.delete(gb);
      byGroup.delete(ga);
      byGroup.delete(gb);
      merged.push({ region: cached.region, dx: a.dx, dy: a.dy });
    }
    return [...byGroup.values(), ...merged];
  }
}
