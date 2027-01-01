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
  return hullShape([...half(points), ...half(points.reverse())]);
}

// Rounds a counterclockwise hull that starts at its leftmost, then topmost, vertex.
function hullShape(hull: Point[]): RegionShape {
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

// Corner scratch space, shared by every outline.
let cornerX = new Float64Array(0);
let cornerY = new Float64Array(0);
let pocket = new Int32Array(0);
// The extreme corners in eight directions, counterclockwise from +x, and each octagon edge as a·x + b·y + c > 0 inside.
const ex = new Float64Array(8),
  ey = new Float64Array(8),
  best = new Float64Array(8),
  edgeA = new Float64Array(8),
  edgeB = new Float64Array(8),
  edgeC = new Float64Array(8),
  edgeReach = new Float64Array(8),
  heads = new Int32Array(8);

// The outline of the squares around songs. Corners outside the octagon of extreme corners
// lie in one pocket per octagon edge, and each pocket is closed by quickhull, so no sort is needed.
function squaresShape(
  xs: Float64Array,
  ys: Float64Array,
  rs: Float64Array,
  count: number,
) {
  best.fill(-Infinity);
  const extreme = (d: number, cx: number, cy: number, reach: number) => {
    if (reach > best[d]) {
      best[d] = reach;
      ex[d] = cx;
      ey[d] = cy;
    }
  };
  for (let k = 0; k < count; k++) {
    const left = xs[k] - rs[k],
      right = xs[k] + rs[k],
      top = ys[k] - rs[k],
      bottom = ys[k] + rs[k];
    extreme(0, right, top, right);
    extreme(1, right, bottom, right + bottom);
    extreme(2, left, bottom, bottom);
    extreme(3, left, bottom, -left + bottom);
    extreme(4, left, top, -left);
    extreme(5, left, top, -left - top);
    extreme(6, left, top, -top);
    extreme(7, right, top, right - top);
  }
  if (cornerX.length < count * 4) {
    cornerX = new Float64Array(count * 4);
    cornerY = new Float64Array(count * 4);
    pocket = new Int32Array(count * 4);
  }
  // Pockets as linked lists of corners; a corner lies outside at most one octagon edge.
  heads.fill(-1);
  let corners = 0;
  // A square's corner reaches at most r·(|a| + |b|) past its centre's edge test.
  for (let d = 0; d < 8; d++) {
    const e = (d + 1) % 8;
    edgeA[d] = -(ey[e] - ey[d]);
    edgeB[d] = ex[e] - ex[d];
    edgeC[d] = -edgeA[d] * ex[d] - edgeB[d] * ey[d];
    edgeReach[d] = Math.abs(edgeA[d]) + Math.abs(edgeB[d]);
  }
  const inside = (x: number, y: number, r: number) => {
    for (let d = 0; d < 8; d++)
      if (edgeA[d] * x + edgeB[d] * y + edgeC[d] - r * edgeReach[d] <= 0)
        return false;
    return true;
  };
  const sort = (x: number, y: number) => {
    for (let d = 0; d < 8; d++) {
      const e = (d + 1) % 8;
      if ((ex[e] - ex[d]) * (y - ey[d]) - (ey[e] - ey[d]) * (x - ex[d]) < 0) {
        cornerX[corners] = x;
        cornerY[corners] = y;
        pocket[corners] = heads[d];
        heads[d] = corners++;
        return;
      }
    }
  };
  for (let k = 0; k < count; k++) {
    const x = xs[k],
      y = ys[k],
      r = rs[k];
    // Leave a margin for rounding; corners near an edge still go through the exact test.
    if (inside(x, y, r * 1.001 + 1e-6)) continue;
    sort(x - r, y - r);
    sort(x + r, y - r);
    sort(x + r, y + r);
    sort(x - r, y + r);
  }
  const hull: Point[] = [];
  // Appends the hull strictly outside a→b, excluding both ends, for the corners listed from `head`.
  const close = (
    ax: number,
    ay: number,
    bx: number,
    by: number,
    head: number,
  ) => {
    let far = -1,
      distance = 0;
    for (let k = head; k >= 0; k = pocket[k]) {
      const outside =
        (by - ay) * (cornerX[k] - ax) - (bx - ax) * (cornerY[k] - ay);
      if (outside > distance) ((distance = outside), (far = k));
    }
    if (far < 0) return;
    const fx = cornerX[far],
      fy = cornerY[far];
    let before = -1,
      after = -1;
    for (let k = head; k >= 0;) {
      const next = pocket[k];
      if ((fy - ay) * (cornerX[k] - ax) - (fx - ax) * (cornerY[k] - ay) > 0) {
        pocket[k] = before;
        before = k;
      } else if (
        (by - fy) * (cornerX[k] - fx) - (bx - fx) * (cornerY[k] - fy) >
        0
      ) {
        pocket[k] = after;
        after = k;
      }
      k = next;
    }
    close(ax, ay, fx, fy, before);
    hull.push({ x: fx, y: fy });
    close(fx, fy, bx, by, after);
  };
  for (let d = 0; d < 8; d++) {
    hull.push({ x: ex[d], y: ey[d] });
    const e = (d + 1) % 8;
    close(ex[d], ey[d], ex[e], ey[e], heads[d]);
  }
  // Extreme corners may repeat or sit on a straight edge; keep only turning vertices.
  const kept: Point[] = [];
  for (const point of hull) {
    while (kept.length > 1 && cross(kept.at(-2)!, kept.at(-1)!, point) <= 0)
      kept.pop();
    kept.push(point);
  }
  while (kept.length > 2) {
    if (cross(kept.at(-2)!, kept.at(-1)!, kept[0]) <= 0) kept.pop();
    else if (cross(kept.at(-1)!, kept[0], kept[1]) <= 0) kept.shift();
    else break;
  }
  let first = 0;
  for (let i = 1; i < kept.length; i++)
    if (
      kept[i].x < kept[first].x ||
      (kept[i].x === kept[first].x && kept[i].y < kept[first].y)
    )
      first = i;
  return hullShape([...kept.slice(first), ...kept.slice(0, first)]);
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

export function pressedShape(
  shape: RegionShape,
  contours: MultiPolygon,
): RegionShape {
  const path = new Path2D();
  for (const polygon of contours)
    for (const ring of polygon) {
      path.moveTo(...ring[0]);
      for (let i = 1; i < ring.length; i++) path.lineTo(...ring[i]);
      path.closePath();
    }
  return { ...shape, path, contours };
}

export function ringArea(ring: Ring) {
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

function averageScores(
  list: number[],
  nodes: readonly MeshNode[],
  hidden: Uint8Array,
) {
  let scored = 0;
  let scores: number[] | undefined;
  for (const i of list) {
    if (hidden[i]) continue;
    const values = nodes[i].data.scores;
    if (values && values.length >= 3) {
      scores ??= Array(values.length).fill(0);
      if (scores.length !== values.length) continue;
      scored++;
      values.forEach((value, j) => {
        scores![j] += Math.min(1, Math.max(0, value || 0));
      });
    }
  }
  return scores?.map((value) => value / scored);
}

export type Region = {
  groups: number[];
  shape: RegionShape;
  count: number;
  x: number;
  y: number;
  radar?: number[];
  // Set for a region of several communities, with the largest piece of its outline.
  territory?: number;
  main?: RegionShape;
  // Just above its topmost community.
  crown?: Point;
};

export type RegionFrame = { region: Region; dx: number; dy: number };
type RegionLink = { a: number; b: number; count: number };

type RegionInput = {
  nodes: readonly MeshNode[];
  edges: readonly CanvasEdge<MeshEdgeData>[];
  group: Int32Array;
  hidden: Uint8Array;
  // Nodes on their way to their community, which its outline leaves out until they arrive.
  travelling?: Uint8Array;
  radius: Float64Array;
  es: Int32Array;
  et: Int32Array;
  members: number[][];
};

export class CommunityRegions {
  links: RegionLink[] | null = null;
  loose: Path2D | null = null;
  // Lines from lone songs to their closest match, for the overview.
  hairs: Path2D | null = null;
  hairSegments: number[] = [];
  displayed: RegionFrame[] = [];
  private regionGeometry = -1;
  private regions: Region[] = [];
  private shapes: (Region | undefined)[] = [];
  private lastX = new Float64Array(0);
  private lastY = new Float64Array(0);
  private clusters: number[][] | null = null;
  private pairZoom = 0;
  private merged = new Map<number, { offsets: number[][]; region: Region }>();
  private radars = new Map<number, number[] | undefined>();
  private xs = new Float64Array(0);
  private ys = new Float64Array(0);
  private rs = new Float64Array(0);

  invalidate(topology = false) {
    this.regionGeometry = -1;
    this.shapes = [];
    this.radars.clear();
    if (topology) {
      this.links = null;
      this.displayed = [];
      this.hairs = null;
      this.hairSegments.length = 0;
      this.resetPairs();
    }
  }

  resetPairs() {
    this.clusters = null;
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
    {
      nodes,
      group,
      hidden,
      travelling,
      radius,
      es,
      et,
      edges,
      members,
    }: RegionInput,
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
        if (this.xs.length < list.length) {
          this.xs = new Float64Array(list.length);
          this.ys = new Float64Array(list.length);
          this.rs = new Float64Array(list.length);
        }
        let count = 0;
        for (const i of list) {
          this.lastX[i] = engine.x[i];
          this.lastY[i] = engine.y[i];
          if (hidden[i] || travelling?.[i]) continue;
          this.xs[count] = engine.x[i];
          this.ys[count] = engine.y[i];
          this.rs[count++] = radius[i];
        }
        if (!count) return;
        // Scores don't move with the songs, so each community averages them once.
        if (!this.radars.has(g))
          this.radars.set(
            g,
            radar ? averageScores(list, nodes, hidden) : undefined,
          );
        const region = {
          groups: [g],
          shape: squaresShape(this.xs, this.ys, this.rs, count),
          count,
          x: engine.groupX[g] ?? 0,
          y: engine.groupY[g] ?? 0,
          radar: this.radars.get(g),
        };
        this.shapes[g] = region;
        this.regions.push(region);
      });
      this.regions = pressOutlines(this.regions);
      this.loose = overview ? new Path2D() : null;
      if (this.loose)
        group.forEach((g, i) => {
          if ((g < 0 || travelling?.[i]) && !hidden[i]) {
            const x = engine.x[i],
              y = engine.y[i],
              r = radius[i];
            this.loose!.moveTo(x + r, y);
            this.loose!.arc(x, y, r, 0, Math.PI * 2);
          }
        });
      this.hairs = null;
      this.hairSegments.length = 0;
      if (overview)
        edges.forEach(({ data }, k) => {
          const a = es[k],
            b = et[k];
          if (data?.kind !== "closest" || data.shown === false) return;
          if (a < 0 || b < 0 || hidden[a] || hidden[b]) return;
          const path = (this.hairs ??= new Path2D());
          this.hairSegments.push(
            k,
            engine.x[a],
            engine.y[a],
            engine.x[b],
            engine.y[b],
          );
          path.moveTo(engine.x[a], engine.y[a]);
          path.lineTo(engine.x[b], engine.y[b]);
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

  // Joins linked, nearby communities into one blob, so related content reads as one region.
  private mergeRegions(displayed: RegionFrame[], zoom: number, groups: number) {
    const bounds = ({ region: { shape }, dx, dy }: RegionFrame) => ({
      left: shape.left + dx,
      right: shape.right + dx,
      top: shape.top + dy,
      bottom: shape.bottom + dy,
    });
    type Box = ReturnType<typeof bounds>;
    const box = new Map(
      displayed.map((entry) => [entry.region.groups[0], bounds(entry)]),
    );
    const byGroup = new Map(
      displayed.map((entry) => [entry.region.groups[0], entry]),
    );
    const near = (a: Box, b: Box) =>
      Math.hypot(
        Math.max(0, a.left - b.right, b.left - a.right),
        Math.max(0, a.top - b.bottom, b.top - a.bottom),
      );
    const union = (list: number[]) =>
      list.reduce<Box>(
        (all, g) => {
          const b = box.get(g)!;
          return {
            left: Math.min(all.left, b.left),
            right: Math.max(all.right, b.right),
            top: Math.min(all.top, b.top),
            bottom: Math.max(all.bottom, b.bottom),
          };
        },
        { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity },
      );
    // A blob must not swallow a community that isn't part of it.
    const clear = (list: number[]) => {
      const outline = union(list);
      for (const [g, other] of box)
        if (!list.includes(g) && near(outline, other) < 3) return false;
      return true;
    };
    const mergeable = (g: number) =>
      byGroup.has(g) && !byGroup.get(g)!.region.shape.contours;
    if (
      !this.clusters ||
      zoom < this.pairZoom * 0.8 ||
      zoom > this.pairZoom * 1.25
    ) {
      this.pairZoom = zoom;
      const reach = 48 / zoom;
      const candidates: { a: number; b: number; score: number }[] = [];
      for (const { a, b, count } of this.links!) {
        if (!mergeable(a) || !mergeable(b)) continue;
        const distance = near(box.get(a)!, box.get(b)!);
        if (distance > reach) continue;
        candidates.push({
          a,
          b,
          score: distance * zoom - 8 * Math.min(3, Math.log2(1 + count)),
        });
      }
      const clusters = new Map<number, number[]>();
      const owner = new Map<number, number>();
      const find = (g: number) => owner.get(g) ?? g;
      for (const { a, b } of candidates.sort(
        (a, b) => a.score - b.score || a.a - b.a || a.b - b.b,
      )) {
        const ra = find(a),
          rb = find(b);
        if (ra === rb) continue;
        const joined = [
          ...(clusters.get(ra) ?? [ra]),
          ...(clusters.get(rb) ?? [rb]),
        ];
        if (!clear(joined)) continue;
        const root = Math.min(ra, rb);
        clusters.delete(ra);
        clusters.delete(rb);
        clusters.set(
          root,
          joined.sort((x, y) => x - y),
        );
        for (const g of joined) owner.set(g, root);
      }
      this.clusters = [...clusters.values()];
    }
    const merged: RegionFrame[] = [];
    for (const list of this.clusters) {
      if (!list.every(mergeable)) continue;
      // Every member must still sit close to another one, or the blob would bridge a gap.
      const close = list.every((g) =>
        list.some(
          (h) => h !== g && near(box.get(g)!, box.get(h)!) * zoom <= 72,
        ),
      );
      if (!close || !clear(list)) continue;
      const [first, ...rest] = list.map((g) => byGroup.get(g)!);
      const offsets = rest.map(({ dx, dy }) => [dx - first.dx, dy - first.dy]);
      let cached = this.merged.get(list[0]);
      if (
        !cached ||
        cached.region.groups.join() !== list.join() ||
        cached.offsets.some(
          ([dx, dy], i) => dx !== offsets[i][0] || dy !== offsets[i][1],
        )
      ) {
        cached = {
          offsets,
          region: {
            groups: list,
            count: list.reduce(
              (sum, g) => sum + byGroup.get(g)!.region.count,
              0,
            ),
            shape: regionShape([
              ...first.region.shape.hull,
              ...rest.flatMap(({ region }, i) =>
                region.shape.hull.map(({ x, y }) => ({
                  x: x + offsets[i][0],
                  y: y + offsets[i][1],
                })),
              ),
            ]),
            x: 0,
            y: 0,
          },
        };
        this.merged.set(list[0], cached);
      }
      for (const g of list) byGroup.delete(g);
      merged.push({ region: cached.region, dx: first.dx, dy: first.dy });
    }
    return [...byGroup.values(), ...merged];
  }
}
