import type { Point } from "../types.js";

// Cells along the longer side of a traced area; finer cells only where the shapes are small.
const CELLS = 128;

// Squared distances to the nearest zero along one line, by the lower envelope of parabolas.
function sweep(
  grid: Float64Array,
  from: number,
  step: number,
  n: number,
  line: Float64Array,
  at: Int32Array,
  edge: Float64Array,
) {
  for (let i = 0; i < n; i++) line[i] = grid[from + i * step];
  let k = 0;
  at[0] = 0;
  edge[0] = -Infinity;
  edge[1] = Infinity;
  for (let q = 1; q < n; q++) {
    const meet = (p: number) =>
      (line[q] + q * q - line[p] - p * p) / (2 * q - 2 * p);
    let s = meet(at[k]);
    while (s <= edge[k]) s = meet(at[--k]);
    at[++k] = q;
    edge[k] = s;
    edge[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (edge[k + 1] < q) k++;
    grid[from + q * step] = (q - at[k]) ** 2 + line[at[k]];
  }
}

// Distance in cells from every cell to the nearest one in `mask` equal to `value`.
function distances(
  mask: Uint8Array,
  value: number,
  width: number,
  height: number,
) {
  const grid = Float64Array.from(mask, (m) => (m === value ? 0 : 1e12));
  const size = Math.max(width, height);
  const line = new Float64Array(size),
    at = new Int32Array(size),
    edge = new Float64Array(size + 1);
  for (let x = 0; x < width; x++) sweep(grid, x, width, height, line, at, edge);
  for (let y = 0; y < height; y++)
    sweep(grid, y * width, 1, width, line, at, edge);
  return grid.map(Math.sqrt);
}

// Smooth outlines `reach` around convex hulls, closing every gap up to twice `close` wide between them.
export function traceAround(
  hulls: readonly (readonly Point[])[],
  reach: number,
  close: number,
): [number, number][][] {
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity;
  for (const hull of hulls)
    for (const { x, y } of hull) {
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  const pad = reach + close;
  const cell = Math.max(
    (Math.max(right - left, bottom - top) + pad * 2) / CELLS,
    reach / 3,
  );
  left -= pad + cell * 2;
  top -= pad + cell * 2;
  const width = Math.ceil((right + pad - left) / cell) + 3;
  const height = Math.ceil((bottom + pad - top) / cell) + 3;
  const mask = new Uint8Array(width * height);
  for (const hull of hulls) {
    let low = Infinity,
      high = -Infinity;
    for (const { y } of hull) {
      low = Math.min(low, y);
      high = Math.max(high, y);
    }
    // A hull between two rows or columns still marks the closest cell.
    const first = Math.round((low - top) / cell),
      last = Math.round((high - top) / cell);
    for (let row = first; row <= last; row++) {
      const y = Math.min(high, Math.max(low, top + row * cell));
      let a = Infinity,
        b = -Infinity;
      for (let i = 0; i < hull.length; i++) {
        const p = hull[i],
          q = hull[(i + 1) % hull.length];
        if (y < Math.min(p.y, q.y) || y > Math.max(p.y, q.y)) continue;
        const x =
          p.y === q.y ? p.x : p.x + ((q.x - p.x) * (y - p.y)) / (q.y - p.y);
        a = Math.min(a, x, p.y === q.y ? q.x : x);
        b = Math.max(b, x, p.y === q.y ? q.x : x);
      }
      if (a > b) continue;
      mask.fill(
        1,
        row * width + Math.round((a - left) / cell),
        row * width + Math.round((b - left) / cell) + 1,
      );
    }
  }
  const grown = distances(mask, 1, width, height);
  for (let i = 0; i < mask.length; i++)
    mask[i] = grown[i] * cell <= pad ? 1 : 0;
  const depth = distances(mask, 0, width, height);
  const level = close / cell;
  for (let i = 0; i < depth.length; i++) depth[i] -= level;

  // Marching squares: each crossing leads to the next, keeping the inside on one side.
  const next = new Map<number, number>();
  const inside = (i: number) => depth[i] > 0;
  for (let y = 0; y + 1 < height; y++)
    for (let x = 0; x + 1 < width; x++) {
      const i = y * width + x;
      const a = inside(i),
        b = inside(i + 1),
        c = inside(i + width + 1),
        d = inside(i + width);
      const code = (a ? 1 : 0) | (b ? 2 : 0) | (c ? 4 : 0) | (d ? 8 : 0);
      if (!code || code === 15) continue;
      // Crossings by grid edge: even numbers run right from their cell, odd ones down.
      const up = i * 2,
        side = (i + 1) * 2 + 1,
        down = (i + width) * 2,
        near = i * 2 + 1;
      const go = (from: number, to: number) => next.set(from, to);
      if (code === 1) go(up, near);
      else if (code === 2) go(side, up);
      else if (code === 3) go(side, near);
      else if (code === 4) go(down, side);
      else if (code === 5) (go(up, near), go(down, side));
      else if (code === 6) go(down, up);
      else if (code === 7) go(down, near);
      else if (code === 8) go(near, down);
      else if (code === 9) go(up, down);
      else if (code === 10) (go(side, up), go(near, down));
      else if (code === 11) go(side, down);
      else if (code === 12) go(near, side);
      else if (code === 13) go(up, side);
      else go(near, up);
    }
  const rings: [number, number][][] = [];
  const point = (key: number): [number, number] => {
    const i = key >> 1;
    const down = (key & 1) === 1;
    const j = down ? i + width : i + 1;
    const t = depth[i] / (depth[i] - depth[j]);
    return [
      left + ((i % width) + (down ? 0 : t)) * cell,
      top + (Math.floor(i / width) + (down ? t : 0)) * cell,
    ];
  };
  while (next.size) {
    const [start] = next.keys();
    const ring: [number, number][] = [];
    let key: number | undefined = start;
    while (key !== undefined) {
      ring.push(point(key));
      const to = next.get(key);
      next.delete(key);
      key = to;
    }
    // Ground enclosed by communities belongs to the region, so only outer rings stay.
    let area = 0;
    for (let i = 1; i < ring.length; i++)
      area += ring[i - 1][0] * ring[i][1] - ring[i][0] * ring[i - 1][1];
    if (area > 0 && ring.length > 3) rings.push(ring);
  }
  return rings;
}
