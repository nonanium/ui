import type { MeshLayout } from "./simulation.js";

// Keep this runtime self-contained: the Blob worker runs its Function#toString source.

export type MeshRuntimeMessage =
  | {
      type: "tick";
      x: Float64Array;
      y: Float64Array;
      revision: number;
      settled: boolean;
      geometry: number;
      groupX: Float64Array;
      groupY: Float64Array;
    }
  | { type: "ack"; request: number }
  | { type: "error"; message: string };

export type MeshRuntimeScope = {
  postMessage: (message: MeshRuntimeMessage, transfer?: Transferable[]) => void;
  onmessage: ((event: { data: any }) => void) | null;
};

export function meshRuntime(
  scope: MeshRuntimeScope,
  chunkMs: number,
  outlinePadding: number,
) {
  type State = {
    n: number;
    x: Float64Array;
    y: Float64Array;
    vx: Float64Array;
    vy: Float64Array;
    radius: Float64Array;
    group: Int32Array;
    neighborhood: Int32Array;
    priority: Uint8Array;
    districts: { members: number[]; x: number; y: number }[];
    pinned: Uint8Array;
    hold: Uint8Array;
    active: Uint8Array | null;
    ls: Int32Array;
    lt: Int32Array;
    lsim: Float64Array;
    lrank: Float64Array;
    lback: Uint8Array;
    ldist: Float64Array;
    lstr: Float64Array;
    lbias: Float64Array;
    adjStart: Int32Array;
    adj: Int32Array;
    layout: MeshLayout;
    communities: boolean;
    gravityScale: number;
    bodies: Body[];
    bundles: { a: Body; b: Body; strength: number }[];
    dirty: boolean;
    geometry: number;
    localLinks: number[];
    tether: Int32Array;
    alpha: number;
    alphaTarget: number;
  };

  type Body = {
    members: number[];
    corners: number[];
    x: number;
    y: number;
    rx: number;
    ry: number;
    dx: number;
    dy: number;
    tx: number;
    ty: number;
    fx: number;
    fy: number;
    fixed: boolean;
    weight: number;
  };

  const now = () =>
    typeof performance === "undefined" ? Date.now() : performance.now();
  const GOLDEN = Math.PI * (3 - Math.sqrt(5));
  const THETA2 = 0.81;
  const ALPHA_MIN = 0.001;
  const hash = (value: string) => {
    let h = 0;
    for (let i = 0; i < value.length; i++)
      h = (h * 31 + value.charCodeAt(i)) | 0;
    return Math.abs(h);
  };

  function createState(n: number, layout: MeshLayout): State {
    return {
      n,
      x: new Float64Array(n),
      y: new Float64Array(n),
      vx: new Float64Array(n),
      vy: new Float64Array(n),
      radius: new Float64Array(n).fill(5),
      group: new Int32Array(n).fill(-1),
      neighborhood: new Int32Array(n).fill(-1),
      priority: new Uint8Array(0),
      districts: [],
      pinned: new Uint8Array(n),
      hold: new Uint8Array(n),
      active: null,
      ls: new Int32Array(0),
      lt: new Int32Array(0),
      lsim: new Float64Array(0),
      lrank: new Float64Array(0),
      lback: new Uint8Array(0),
      ldist: new Float64Array(0),
      lstr: new Float64Array(0),
      lbias: new Float64Array(0),
      adjStart: new Int32Array(n + 1),
      adj: new Int32Array(0),
      layout,
      communities: false,
      gravityScale: 1,
      bodies: [],
      bundles: [],
      dirty: true,
      geometry: 0,
      localLinks: [],
      tether: new Int32Array(n).fill(-1),
      alpha: 0,
      alphaTarget: 0,
    };
  }

  // Precomputes each link's rest length, strength and bias, plus adjacency for local repair.
  function prepare(s: State) {
    const { n, ls, lt, layout } = s;
    const m = ls.length;
    const connector = new Uint8Array(m);
    const localDegree = new Uint32Array(n);
    const count = new Uint32Array(n);
    for (let k = 0; k < m; k++) {
      const a = ls[k];
      const b = lt[k];
      count[a]++;
      count[b]++;
      connector[k] =
        s.lback[k] || (s.communities && s.group[a] !== s.group[b]) ? 1 : 0;
      if (!connector[k]) {
        localDegree[a]++;
        localDegree[b]++;
      }
    }
    s.ldist = new Float64Array(m);
    s.lstr = new Float64Array(m);
    s.localLinks = [];
    s.tether.fill(-1);
    s.lbias = new Float64Array(m);
    for (let k = 0; k < m; k++) {
      const a = ls[k];
      const b = lt[k];
      const between = s.communities && s.group[a] !== s.group[b];
      if (!between) s.localLinks.push(k);
      else {
        const lone = s.group[a] < 0 ? a : s.group[b] < 0 ? b : -1;
        if (
          lone >= 0 &&
          (s.tether[lone] < 0 || s.lrank[s.tether[lone]] < s.lrank[k])
        )
          s.tether[lone] = k;
      }
      const bridge =
        connector[k] === 1 &&
        localDegree[a] > 0 &&
        localDegree[b] > 0 &&
        (!s.communities || between);
      const uncertainty = 1 - s.lsim[k];
      s.ldist[k] = bridge
        ? layout.bridgeLength + uncertainty * layout.bridgeSpread
        : layout.localLength + uncertainty * layout.localSpread;
      // A connector that is a node's only tether keeps a strength floor.
      const score =
        connector[k] && !bridge ? Math.max(s.lrank[k], 0.5) : s.lrank[k];
      s.lstr[k] =
        score === 0
          ? 0
          : 0.28 *
            layout.springStrength *
            Math.pow(score, layout.springExponent) *
            (bridge ? layout.bridgeStrength : 1);
      const priority = s.priority[k];
      if (priority !== undefined && priority < 255 && !between) {
        const districts = s.neighborhood[a] !== s.neighborhood[b];
        s.lstr[k] *= priority === 2 ? 1.55 : priority === 1 ? 0.8 : 0.16;
        if (districts) {
          s.lstr[k] *= priority === 2 ? 0.7 : 0.28;
          s.ldist[k] += layout.nodeSpacing;
        } else if (priority === 2) s.ldist[k] *= 0.78;
      }
      s.lbias[k] = count[a] / (count[a] + count[b]);
    }
    const start = new Int32Array(n + 1);
    for (let k = 0; k < m; k++) {
      start[ls[k] + 1]++;
      start[lt[k] + 1]++;
    }
    for (let i = 0; i < n; i++) start[i + 1] += start[i];
    const fill = start.slice(0, n);
    const adj = new Int32Array(m * 2);
    for (let k = 0; k < m; k++) {
      adj[fill[ls[k]]++] = lt[k];
      adj[fill[lt[k]]++] = ls[k];
    }
    s.adjStart = start;
    s.adj = adj;
  }

  // Barnes-Hut quadtree, stored in flat arrays and reused between ticks.
  let qCap = 0;
  let qx0 = new Float64Array(0);
  let qy0 = new Float64Array(0);
  let qsize = new Float64Array(0);
  let qtype = new Int8Array(0);
  let qpoint = new Int32Array(0);
  let qchild = new Int32Array(0);
  let qmass = new Float64Array(0);
  let qgroup = new Int32Array(0);
  let qcx = new Float64Array(0);
  let qcy = new Float64Array(0);
  let qn = 0;
  let chain = new Int32Array(0);
  let stack = new Int32Array(0);

  function qreserve(capacity: number) {
    if (capacity <= qCap) return;
    const grow = <T extends Float64Array | Int32Array | Int8Array>(
      old: T,
      size: number,
      make: (n: number) => T,
    ) => {
      const next = make(size);
      next.set(old as never);
      return next;
    };
    const cap = Math.max(capacity, qCap * 2, 64);
    qx0 = grow(qx0, cap, (k) => new Float64Array(k));
    qy0 = grow(qy0, cap, (k) => new Float64Array(k));
    qsize = grow(qsize, cap, (k) => new Float64Array(k));
    qtype = grow(qtype, cap, (k) => new Int8Array(k));
    qpoint = grow(qpoint, cap, (k) => new Int32Array(k));
    qchild = grow(qchild, cap * 4, (k) => new Int32Array(k));
    qmass = grow(qmass, cap, (k) => new Float64Array(k));
    qgroup = grow(qgroup, cap, (k) => new Int32Array(k));
    qcx = grow(qcx, cap, (k) => new Float64Array(k));
    qcy = grow(qcy, cap, (k) => new Float64Array(k));
    stack = new Int32Array(cap);
    qCap = cap;
  }

  function qnew(x0: number, y0: number, size: number) {
    if (qn >= qCap) qreserve(qn + 1);
    const q = qn++;
    qx0[q] = x0;
    qy0[q] = y0;
    qsize[q] = size;
    qtype[q] = 0;
    qpoint[q] = -1;
    qchild[q * 4] =
      qchild[q * 4 + 1] =
      qchild[q * 4 + 2] =
      qchild[q * 4 + 3] =
        -1;
    return q;
  }

  function qchildFor(q: number, px: number, py: number) {
    const half = qsize[q] / 2;
    const right = px >= qx0[q] + half ? 1 : 0;
    const bottom = py >= qy0[q] + half ? 1 : 0;
    const slot = q * 4 + right + bottom * 2;
    let c = qchild[slot];
    if (c < 0) {
      c = qnew(qx0[q] + right * half, qy0[q] + bottom * half, half);
      qchild[slot] = c;
    }
    return c;
  }

  function buildTree(s: State) {
    const { n, x, y } = s;
    if (chain.length < n) chain = new Int32Array(n);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      if (x[i] < minX) minX = x[i];
      if (y[i] < minY) minY = y[i];
      if (x[i] > maxX) maxX = x[i];
      if (y[i] > maxY) maxY = y[i];
    }
    qreserve(n * 2 + 8);
    qn = 0;
    const root = qnew(minX, minY, Math.max(maxX - minX, maxY - minY) + 1);
    for (let i = 0; i < n; i++) {
      let q = root;
      for (let depth = 0; ; depth++) {
        if (qtype[q] === 0) {
          qtype[q] = 1;
          qpoint[q] = i;
          chain[i] = -1;
          break;
        }
        if (qtype[q] === 1) {
          const j = qpoint[q];
          if ((x[j] === x[i] && y[j] === y[i]) || depth > 48) {
            chain[i] = chain[j];
            chain[j] = i;
            break;
          }
          qtype[q] = 2;
          qpoint[q] = -1;
          const c = qchildFor(q, x[j], y[j]);
          qtype[c] = 1;
          qpoint[c] = j;
        }
        q = qchildFor(q, x[i], y[i]);
      }
    }
    // Children always have higher indices than their parents.
    for (let q = qn - 1; q >= 0; q--) {
      let mass = 0;
      let group = -3;
      let sx = 0;
      let sy = 0;
      if (qtype[q] === 1) {
        for (let j = qpoint[q]; j >= 0; j = chain[j]) {
          group = !mass || group === s.group[j] ? s.group[j] : -2;
          mass++;
          sx += x[j];
          sy += y[j];
        }
      } else if (qtype[q] === 2) {
        for (let k = 0; k < 4; k++) {
          const c = qchild[q * 4 + k];
          if (c < 0 || qmass[c] === 0) continue;
          group = !mass || group === qgroup[c] ? qgroup[c] : -2;
          mass += qmass[c];
          sx += qcx[c] * qmass[c];
          sy += qcy[c] * qmass[c];
        }
      }
      qgroup[q] = group;
      qmass[q] = mass;
      qcx[q] = mass ? sx / mass : 0;
      qcy[q] = mass ? sy / mass : 0;
    }
  }

  function charge(s: State, i: number, strength: number) {
    const { x, y, vx, vy } = s;
    const xi = x[i];
    const yi = y[i];
    let top = 0;
    stack[top++] = 0;
    while (top > 0) {
      const q = stack[--top];
      if (
        qmass[q] === 0 ||
        (s.communities && qgroup[q] !== -2 && qgroup[q] !== s.group[i])
      )
        continue;
      const dx = qcx[q] - xi;
      const dy = qcy[q] - yi;
      let l = dx * dx + dy * dy;
      const w = qsize[q];
      if (qtype[q] === 2) {
        if ((!s.communities || qgroup[q] !== -2) && (w * w) / THETA2 < l) {
          if (l < 1) l = Math.sqrt(l);
          const f = (strength * qmass[q]) / l;
          vx[i] += dx * f;
          vy[i] += dy * f;
        } else {
          for (let k = 0; k < 4; k++) {
            const c = qchild[q * 4 + k];
            if (c >= 0) stack[top++] = c;
          }
        }
        continue;
      }
      for (let j = qpoint[q]; j >= 0; j = chain[j]) {
        if (j === i || (s.communities && s.group[i] !== s.group[j])) continue;
        let ex = x[j] - xi;
        let ey = y[j] - yi;
        if (ex === 0 && ey === 0) {
          ex = ((((i * 2654435761) ^ j) % 1000) / 1000 - 0.5) * 1e-3;
          ey = 1e-3;
        }
        let d = ex * ex + ey * ey;
        if (d < 1) d = Math.sqrt(d);
        const f = strength / d;
        vx[i] += ex * f;
        vy[i] += ey * f;
      }
    }
  }

  // Spatial hash so collision only checks neighbouring cells.
  let head = new Int32Array(0);
  let nextInCell = new Int32Array(0);
  function collide(s: State) {
    const { n, x, y, vx, vy, radius, active } = s;
    let maxR = 0;
    for (let i = 0; i < n; i++) if (radius[i] > maxR) maxR = radius[i];
    const pad = 6;
    const cell = maxR * 2 + pad;
    let size = 1;
    while (size < n * 2) size <<= 1;
    const mask = size - 1;
    if (head.length !== size) head = new Int32Array(size);
    head.fill(-1);
    if (nextInCell.length < n) nextInCell = new Int32Array(n);
    const key = (cx: number, cy: number) =>
      ((cx * 73856093) ^ (cy * 19349663)) & mask;
    for (let i = 0; i < n; i++) {
      const h = key(Math.floor(x[i] / cell), Math.floor(y[i] / cell));
      nextInCell[i] = head[h];
      head[h] = i;
    }
    for (let i = 0; i < n; i++) {
      if (active && !active[i]) continue;
      const cx = Math.floor(x[i] / cell);
      const cy = Math.floor(y[i] / cell);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          for (let j = head[key(cx + ox, cy + oy)]; j >= 0; j = nextInCell[j]) {
            if (
              j === i ||
              (s.communities &&
                s.group[i] >= 0 &&
                s.group[j] >= 0 &&
                s.group[i] !== s.group[j]) ||
              Math.floor(x[j] / cell) !== cx + ox ||
              Math.floor(y[j] / cell) !== cy + oy
            )
              continue;
            const both = !active || active[j];
            if (both && j < i) continue;
            let dx = x[j] - x[i];
            let dy = y[j] - y[i];
            if (dx === 0 && dy === 0) {
              const angle = ((i + j) * GOLDEN) % (2 * Math.PI);
              dx = Math.cos(angle) * 1e-3;
              dy = Math.sin(angle) * 1e-3;
            }
            const gap = radius[i] + radius[j] + pad;
            const d2 = dx * dx + dy * dy;
            if (d2 >= gap * gap) continue;
            const d = Math.sqrt(d2);
            const push = ((gap - d) / d) * 0.5;
            vx[i] -= dx * push;
            vy[i] -= dy * push;
            if (both) {
              vx[j] += dx * push;
              vy[j] += dy * push;
            }
          }
        }
      }
    }
  }

  function tick(s: State) {
    const {
      n,
      x,
      y,
      vx,
      vy,
      ls,
      lt,
      ldist,
      lstr,
      lbias,
      active,
      pinned,
      hold,
      layout,
    } = s;
    const alpha = s.alpha;
    for (const k of s.localLinks) {
      const a = ls[k];
      const b = lt[k];
      if (active && !active[a] && !active[b]) continue;
      let dx = x[b] + vx[b] - x[a] - vx[a];
      const dy = y[b] + vy[b] - y[a] - vy[a];
      if (dx === 0 && dy === 0) dx = 1e-3;
      const l = Math.sqrt(dx * dx + dy * dy);
      const f = ((l - ldist[k]) / l) * alpha * lstr[k];
      const bias = lbias[k];
      vx[b] -= dx * f * bias;
      vy[b] -= dy * f * bias;
      vx[a] += dx * f * (1 - bias);
      vy[a] += dy * f * (1 - bias);
    }
    if (layout.repulsion) {
      buildTree(s);
      const strength = -layout.repulsion * alpha;
      for (let i = 0; i < n; i++)
        if ((!active || active[i]) && !pinned[i] && !hold[i])
          charge(s, i, strength);
    }
    collide(s);
    for (const district of s.districts) {
      if (!district) continue;
      let x = 0,
        y = 0;
      for (const i of district.members) {
        x += s.x[i];
        y += s.y[i];
      }
      district.x = x / district.members.length;
      district.y = y / district.members.length;
    }
    const gravity = 0.035 * layout.gravity * s.gravityScale * alpha;
    for (let i = 0; i < n; i++) {
      if ((active && !active[i]) || pinned[i] || hold[i]) {
        vx[i] = 0;
        vy[i] = 0;
        continue;
      }
      const body = s.communities ? s.bodies[s.group[i]] : undefined;
      const district = s.districts[s.neighborhood[i]];
      const town = district ? 0.075 * alpha * layout.springStrength : 0;
      const g = body
        ? (district ? 0.018 : 0.05) * alpha * s.gravityScale
        : gravity;
      vx[i] += ((body?.x ?? 0) - x[i]) * g + ((district?.x ?? 0) - x[i]) * town;
      vy[i] += ((body?.y ?? 0) - y[i]) * g + ((district?.y ?? 0) - y[i]) * town;
      const tether = s.tether[i];
      if (tether >= 0) {
        const j = ls[tether] === i ? lt[tether] : ls[tether];
        const dx = x[j] - x[i];
        const dy = y[j] - y[i];
        const distance = Math.hypot(dx, dy);
        const pull = Math.max(0, distance - layout.bridgeLength) * alpha * 0.04;
        if (pull && distance) {
          vx[i] += (dx * pull) / distance;
          vy[i] += (dy * pull) / distance;
        }
      }
      vx[i] *= 0.5;
      vy[i] *= 0.5;
      x[i] += vx[i];
      y[i] += vy[i];
    }
    s.dirty = true;
  }

  // Seed the disconnected islands used when community layout is disabled.
  function* layoutCentres(
    members: Float64Array,
    affinity: Map<number, number>,
    groups: number,
    layout: MeshLayout,
  ) {
    const cx = new Float64Array(groups);
    const cy = new Float64Array(groups);
    const cvx = new Float64Array(groups);
    const cvy = new Float64Array(groups);
    const r = new Float64Array(groups);
    for (let g = 0; g < groups; g++) {
      r[g] = Math.max(
        layout.nodeSpacing * Math.sqrt(members[g]),
        layout.nodeSpacing,
      );
      const spiral = layout.nodeSpacing * Math.sqrt(g + 0.5) * 3;
      cx[g] = Math.cos(g * GOLDEN) * spiral;
      cy[g] = Math.sin(g * GOLDEN) * spiral;
    }
    const occupied = [...members.keys()].filter((g) => members[g]);
    let alpha = 1;
    for (let t = 0; t < 240 && alpha >= ALPHA_MIN; t++) {
      for (const [k, value] of affinity) {
        const a = Math.floor(k / groups);
        const b = k % groups;
        const dx = cx[b] + cvx[b] - cx[a] - cvx[a] || 1e-3;
        const dy = cy[b] + cvy[b] - cy[a] - cvy[a];
        const d = Math.sqrt(dx * dx + dy * dy);
        const rest =
          r[a] + r[b] + layout.communityGap + (1 - value) * layout.bridgeSpread;
        const f = ((d - rest) / d) * alpha * 0.18 * value * 0.5;
        cvx[b] -= dx * f;
        cvy[b] -= dy * f;
        cvx[a] += dx * f;
        cvy[a] += dy * f;
      }
      for (let i = 0; i < occupied.length; i++) {
        const a = occupied[i];
        for (let j = i + 1; j < occupied.length; j++) {
          const b = occupied[j];
          const dx = cx[b] - cx[a] || 1e-3;
          const dy = cy[b] - cy[a];
          const d2 = Math.max(dx * dx + dy * dy, 1);
          const d = Math.sqrt(d2);
          cvx[a] -= (dx * r[a] * 5 * alpha) / d2;
          cvy[a] -= (dy * r[a] * 5 * alpha) / d2;
          cvx[b] += (dx * r[b] * 5 * alpha) / d2;
          cvy[b] += (dy * r[b] * 5 * alpha) / d2;
          const gap = r[a] + r[b] + layout.communityGap;
          if (d < gap) {
            const push = ((gap - d) / d) * 0.5;
            cvx[a] -= dx * push;
            cvy[a] -= dy * push;
            cvx[b] += dx * push;
            cvy[b] += dy * push;
          }
        }
      }
      for (let g = 0; g < groups; g++) {
        cvx[g] = (cvx[g] - cx[g] * 0.015 * alpha) * 0.6;
        cvy[g] = (cvy[g] - cy[g] * 0.015 * alpha) * 0.6;
        cx[g] += cvx[g];
        cy[g] += cvy[g];
      }
      alpha -= alpha * 0.035;
      yield;
    }
    return { cx, cy };
  }

  function groupAffinity(
    s: State,
    groupOf: Int32Array,
    groups: number,
    occupied?: Float64Array,
  ) {
    const sums = new Map<number, number>();
    const counts = new Map<number, number>();
    const best = new Map<number, number>();
    for (let k = 0; k < s.ls.length; k++) {
      const a = groupOf[s.ls[k]];
      const b = groupOf[s.lt[k]];
      if (
        a < 0 ||
        b < 0 ||
        a === b ||
        (occupied && (!occupied[a] || !occupied[b]))
      )
        continue;
      const key = Math.min(a, b) * groups + Math.max(a, b);
      if (s.lback[k]) best.set(key, Math.max(best.get(key) ?? 0, s.lrank[k]));
      else {
        sums.set(key, (sums.get(key) ?? 0) + s.lrank[k]);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const affinity = new Map(best);
    for (const [key, sum] of sums) affinity.set(key, sum / counts.get(key)!);
    return affinity;
  }

  let groupCount = 0;
  const gap = (s: State) => Math.max(12, s.layout.communityGap);

  function buildBodies(s: State) {
    s.bodies = Array.from({ length: s.communities ? groupCount : 0 }, () => ({
      members: [],
      corners: [],
      x: 0,
      y: 0,
      rx: 0,
      ry: 0,
      dx: 0,
      dy: 0,
      tx: 0,
      ty: 0,
      fx: 0,
      fy: 0,
      fixed: false,
      weight: 0,
    }));
    s.group.forEach((g, i) => s.bodies[g]?.members.push(i));
    s.bundles = [];
    if (!s.bodies.length) return;
    const affinity = groupAffinity(s, s.group, s.bodies.length);
    for (const [key, strength] of affinity) {
      if (!strength) continue;
      const a = s.bodies[Math.floor(key / s.bodies.length)];
      const b = s.bodies[key % s.bodies.length];
      a.weight += strength;
      b.weight += strength;
      s.bundles.push({ a, b, strength });
    }
    measureBodies(s);
  }

  const cornerDirections = Array.from(
    { length: 8 },
    (_, k) =>
      [Math.cos((k * Math.PI) / 4), Math.sin((k * Math.PI) / 4)] as const,
  );

  const extremes = new Float64Array(cornerDirections.length);

  function measureBodies(s: State, corners = false) {
    for (const body of s.bodies) measureBody(s, body, corners);
  }

  function measureBody(s: State, body: Body, corners = false) {
    let left = Infinity,
      top = Infinity,
      right = -Infinity,
      bottom = -Infinity;
    body.fixed = false;
    if (corners) {
      extremes.fill(-Infinity);
      body.corners.length = 0;
    }
    for (const i of body.members) {
      const r = s.radius[i] + outlinePadding;
      const x = s.x[i],
        y = s.y[i];
      left = Math.min(left, x - r);
      right = Math.max(right, x + r);
      top = Math.min(top, y - r);
      bottom = Math.max(bottom, y + r);
      body.fixed ||= !!(s.pinned[i] || s.hold[i]);
      if (!corners) continue;
      for (let k = 0; k < cornerDirections.length; k++) {
        const [dx, dy] = cornerDirections[k];
        const projection = x * dx + y * dy + r;
        if (projection > extremes[k]) {
          extremes[k] = projection;
          body.corners[k] = i;
        }
      }
    }
    body.x = (left + right) / 2;
    body.y = (top + bottom) / 2;
    body.rx = (right - left) / 2;
    body.ry = (bottom - top) / 2;
  }

  function moveBody(body: Body, dx: number, dy: number) {
    body.x += dx;
    body.y += dy;
    body.dx += dx;
    body.dy += dy;
  }

  function applyBodies(s: State) {
    for (const body of s.bodies) {
      if (!body.dx && !body.dy) continue;
      for (const i of body.members) {
        s.x[i] += body.dx;
        s.y[i] += body.dy;
      }
      body.tx += body.dx;
      body.ty += body.dy;
      body.dx = body.dy = 0;
    }
  }

  function repelBodies(s: State, alpha: number, corners: boolean) {
    const charge = s.layout.repulsion * alpha;
    if (!(charge > 0) || s.bodies.length < 2) return;
    const range = gap(s) + 115;
    const pushCorner = (
      body: Body,
      other: Body,
      dx: number,
      dy: number,
      force: number,
    ) => {
      for (let k = 0; k < body.corners.length; k++) {
        const i = body.corners[k];
        if (body.corners.indexOf(i) !== k) continue;
        const x = s.x[i] - body.x,
          y = s.y[i] - body.y;
        const facing = (x * dx + y * dy) / (Math.hypot(x, y) || 1);
        if (facing <= 0) continue;
        const distance = Math.hypot(
          Math.max(0, Math.abs(s.x[i] - other.x) - other.rx),
          Math.max(0, Math.abs(s.y[i] - other.y) - other.ry),
        );
        const push = force * facing ** 2 * Math.max(0, 1 - distance / range);
        s.vx[i] -= dx * push;
        s.vy[i] -= dy * push;
      }
    };
    const repelPair = (a: Body, b: Body) => {
      if (a === dragged || b === dragged) return;
      const moveA = !a.fixed;
      const moveB = !b.fixed;
      if (!moveA && !moveB) return;
      const x = b.x - a.x,
        y = b.y - a.y;
      const sx = Math.abs(x) - a.rx - b.rx;
      const sy = Math.abs(y) - a.ry - b.ry;
      if (sx >= range || sy >= range) return;
      const surface = Math.hypot(Math.max(0, sx), Math.max(0, sy));
      if (surface >= range) return;
      const length = Math.hypot(x, y);
      const dx = length ? x / length : 1,
        dy = length ? y / length : 0;
      const force = (charge / (surface + 32)) * (1 - surface / range);
      if (moveA) {
        a.fx -= dx * force * 0.35;
        a.fy -= dy * force * 0.35;
        if (corners) pushCorner(a, b, dx, dy, force * 2.4);
      }
      if (moveB) {
        b.fx += dx * force * 0.35;
        b.fy += dy * force * 0.35;
        if (corners) pushCorner(b, a, -dx, -dy, force * 2.4);
      }
    };
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    for (const { x, y } of s.bodies) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    // Sweep along the longer axis to avoid checking every pair in a vertical stack.
    const vertical = maxY - minY > maxX - minX;
    const start = (body: Body) =>
      vertical ? body.y - body.ry : body.x - body.rx;
    const ordered = s.bodies.slice().sort((a, b) => start(a) - start(b));
    for (let i = 0; i < ordered.length; i++) {
      const a = ordered[i];
      const end = (vertical ? a.y + a.ry : a.x + a.rx) + range;
      for (let j = i + 1; j < ordered.length && start(ordered[j]) < end; j++)
        repelPair(a, ordered[j]);
    }
  }

  function attractBodies(s: State, alpha: number) {
    const pull =
      Math.min(0.06, s.layout.communityStrength * s.layout.bridgeStrength * 2) *
      alpha;
    const spacing = gap(s) + Math.max(20, s.layout.bridgeLength * 0.25);
    for (const { a, b, strength } of s.bundles) {
      if (!pull) break;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length = Math.hypot(dx, dy);
      if (!length) continue;
      const rest =
        Math.min(
          ((a.rx + b.rx + spacing) * length) / Math.abs(dx),
          ((a.ry + b.ry + spacing) * length) / Math.abs(dy),
        ) +
        (1 - strength) * s.layout.bridgeSpread * 0.35;
      const force =
        (Math.min(30, Math.max(0, length - rest)) * strength * pull) / length;
      if (!a.fixed && a !== dragged) {
        a.fx += (dx * force) / Math.max(1, a.weight);
        a.fy += (dy * force) / Math.max(1, a.weight);
      }
      if (!b.fixed && b !== dragged) {
        b.fx -= (dx * force) / Math.max(1, b.weight);
        b.fy -= (dy * force) / Math.max(1, b.weight);
      }
    }
  }

  function applyBodyForces(s: State) {
    for (const body of s.bodies) {
      moveBody(body, body.fx, body.fy);
      body.fx = body.fy = 0;
    }
  }

  // Deform the facing corners before the hard collision moves either footprint.
  function flexContacts(
    s: State,
    dragged: Body,
    movedX: number,
    movedY: number,
  ) {
    const spacing = gap(s);
    const repulsion = Math.min(1, s.layout.repulsion / 180);
    const reachBeforeContact = repulsion ? 100 : 0;
    const maxFlex = 48;
    for (const other of s.bodies) {
      if (other === dragged) continue;
      const x = other.x - dragged.x,
        y = other.y - dragged.y;
      const px = dragged.rx + other.rx + spacing - Math.abs(x);
      const py = dragged.ry + other.ry + spacing - Math.abs(y);
      const separation = Math.hypot(Math.max(0, -px), Math.max(0, -py));
      if (repulsion ? separation >= reachBeforeContact : px <= 0 || py <= 0)
        continue;
      const horizontal = px < py;
      const sign = Math.sign(horizontal ? x : y) || 1;
      const travel = sign * (horizontal ? movedX : movedY);
      if (travel <= 0) continue;
      const near = 1 - separation / (reachBeforeContact || 1);
      const pressure =
        Math.max(0, Math.min(px, py)) * 0.85 + travel * repulsion * near ** 2;
      const amount = Math.min(maxFlex, pressure, travel * 0.95);
      const across = horizontal ? s.y : s.x;
      const along = horizontal ? s.x : s.y;
      for (const [body, neighbor, direction] of [
        [dragged, other, -sign],
        [other, dragged, sign],
      ] as const) {
        if (body.fixed || body.members.length < 3) continue;
        const half = horizontal ? body.rx : body.ry;
        const crossHalf = horizontal ? body.ry : body.rx;
        const center = horizontal ? body.x : body.y;
        const cross = horizontal ? body.y : body.x;
        const target = horizontal ? neighbor.y : neighbor.x;
        const projected = Math.max(
          cross - crossHalf,
          Math.min(cross + crossHalf, target),
        );
        const reach = Math.min(115, Math.max(42, crossHalf * 0.95));
        for (const i of body.members) {
          const toward = direction * (center - along[i]);
          const edge = Math.max(
            0,
            Math.min(1, (toward - half * 0.1) / Math.max(8, half * 0.7)),
          );
          const lateral = Math.max(
            0,
            1 - Math.abs(across[i] - projected) / reach,
          );
          const offset = flexOffsets.get(i) ?? {
            x: 0,
            y: 0,
            travel: 0,
            vx: 0,
            vy: 0,
          };
          const used = offset.travel;
          const push = Math.min(
            maxFlex - used,
            amount * edge * lateral * lateral * (3 - 2 * lateral),
          );
          if (push < 0.02) continue;
          along[i] += direction * push;
          offset.travel += push;
          if (horizontal) offset.x += direction * push;
          else offset.y += direction * push;
          flexOffsets.set(i, offset);
          s.dirty = true;
        }
        measureBody(s, body);
      }
    }
  }

  function separateBodies(s: State, dragged?: Body, still = false) {
    // With repulsion and motion enabled, the configured gap is soft.
    const pad = !frozen && !still && s.layout.repulsion > 0 ? 12 : gap(s);
    const fixed = (body: Body) => body.fixed || (still && body !== dragged);
    const ordered = s.bodies.slice();
    const byLeft = (a: Body, b: Body) => a.x - a.rx - (b.x - b.rx);
    for (let pass = 0; pass < 4; pass++) {
      let moved = false;
      ordered.sort(byLeft);
      for (let i = 0; i < ordered.length; i++) {
        const a = ordered[i];
        for (let j = i + 1; j < ordered.length; j++) {
          const b = ordered[j];
          if (b.x - b.rx >= a.x + a.rx + pad) break;
          if (fixed(a) && fixed(b)) continue;
          const dx = b.x - a.x,
            dy = b.y - a.y;
          const px = a.rx + b.rx + pad - Math.abs(dx);
          const py = a.ry + b.ry + pad - Math.abs(dy);
          if (px <= 1e-6 || py <= 1e-6) continue;
          const sx = px <= py ? (Math.sign(dx) || 1) * (px + 1e-4) : 0;
          const sy = px > py ? (Math.sign(dy) || 1) * (py + 1e-4) : 0;
          const share =
            fixed(a) || (a === dragged && !fixed(b))
              ? 0
              : fixed(b) || b === dragged
                ? 1
                : 0.5;
          moveBody(a, -sx * share, -sy * share);
          moveBody(b, sx * (1 - share), sy * (1 - share));
          moved = true;
        }
      }
      if (!moved) return;
    }
    // Pack any remaining contacts left-to-right after the local collision passes.
    ordered.sort((a, b) => Number(fixed(b)) - Number(fixed(a)) || byLeft(a, b));
    const placed: Body[] = [];
    for (const body of ordered) {
      if (!fixed(body)) {
        const blockers = placed.filter(
          (other) => Math.abs(body.y - other.y) < body.ry + other.ry + pad,
        );
        for (const other of blockers.sort(byLeft)) {
          const right = other.x + other.rx + pad;
          if (
            body.x - body.rx < right - 1e-6 &&
            body.x + body.rx + pad > other.x - other.rx + 1e-6
          )
            moveBody(body, right - (body.x - body.rx) + 1e-4, 0);
        }
      }
      placed.push(body);
    }
  }

  // Groups for staged placement: communities when on, otherwise islands joined by local links.
  function placementGroups(s: State) {
    if (s.bodies.length) {
      let groups = groupCount;
      const groupOf = Int32Array.from(s.group, (g) => (g < 0 ? groups++ : g));
      return { groupOf, groups };
    }
    const parent = new Int32Array(s.n);
    for (let i = 0; i < s.n; i++) parent[i] = i;
    const root = (i: number) => {
      while (parent[i] !== i) i = parent[i] = parent[parent[i]];
      return i;
    };
    for (let k = 0; k < s.ls.length; k++)
      if (!s.lback[k]) parent[root(s.ls[k])] = root(s.lt[k]);
    const ids = new Map<number, number>();
    const groupOf = new Int32Array(s.n);
    for (let i = 0; i < s.n; i++) {
      const r = root(i);
      if (!ids.has(r)) ids.set(r, ids.size);
      groupOf[i] = ids.get(r)!;
    }
    return { groupOf, groups: ids.size };
  }

  // Deterministic golden-angle scatter, or for large graphs each group solved alone, then assembled.
  function* rearrange(s: State) {
    s.vx.fill(0);
    s.vy.fill(0);
    if (!s.bodies.length && s.n < 1000) {
      let index = 0;
      for (let i = 0; i < s.n; i++) {
        if (s.pinned[i] || s.hold[i]) continue;
        const distance =
          s.layout.nodeSpacing *
          Math.sqrt(s.n) *
          Math.sqrt(((hash(`radius:${i}`) % 257) + 1) / 257);
        const angle = index++ * GOLDEN;
        s.x[i] = Math.cos(angle) * distance;
        s.y[i] = Math.sin(angle) * distance;
      }
      s.dirty = true;
      s.alpha = Math.max(s.alpha, 0.6);
      return;
    }

    const { groupOf, groups } = placementGroups(s);
    const lists: number[][] = Array.from({ length: groups }, () => []);
    for (let i = 0; i < s.n; i++) lists[groupOf[i]].push(i);
    const linksByGroup: number[][] = lists.map(() => []);
    for (let k = 0; k < s.ls.length; k++) {
      const g = groupOf[s.ls[k]];
      if (g === groupOf[s.lt[k]]) linksByGroup[g].push(k);
    }
    const extent = new Float64Array(groups);
    const parts: { list: number[]; x: Float64Array; y: Float64Array }[] = [];
    let partStart = now();
    for (let g = 0; g < groups; g++) {
      const list = lists[g];
      if (list.length < 2) {
        parts.push({
          list,
          x: new Float64Array(list.length),
          y: new Float64Array(list.length),
        });
        continue;
      }
      const local = new Map(list.map((id, k) => [id, k]));
      const part = createState(list.length, s.layout);
      part.communities = s.communities;
      part.gravityScale = 0.05 / 0.035;
      const links = linksByGroup[g];
      part.ls = Int32Array.from(links, (k) => local.get(s.ls[k])!);
      part.lt = Int32Array.from(links, (k) => local.get(s.lt[k])!);
      part.lsim = Float64Array.from(links, (k) => s.lsim[k]);
      part.lrank = Float64Array.from(links, (k) => s.lrank[k]);
      part.lback = Uint8Array.from(links, (k) => s.lback[k]);
      if (s.priority.length)
        part.priority = Uint8Array.from(links, (k) => s.priority[k]);
      const districts = new Map<number, number>();
      const seedCounts: number[] = [];
      let seedScale = 0;
      list.forEach((id, k) => {
        const global = s.neighborhood[id];
        if (global < 0) return;
        let local = districts.get(global);
        if (local === undefined) {
          districts.set(global, (local = districts.size));
          part.districts.push({ members: [], x: 0, y: 0 });
          seedCounts.push(0);
          seedScale += Math.sqrt(s.districts[global].members.length);
        }
        part.neighborhood[k] = local;
        part.districts[local].members.push(k);
      });
      seedScale *= s.layout.nodeSpacing / Math.max(1, districts.size);
      list.forEach((id, k) => {
        part.radius[k] = s.radius[id];
        const district = part.neighborhood[k];
        const seed = district >= 0 ? seedCounts[district]++ : k;
        const d = s.layout.nodeSpacing * Math.sqrt(seed + 0.5) * 0.6;
        const offset =
          district >= 0 ? seedScale * Math.sqrt(district + 0.5) : 0;
        part.x[k] =
          Math.cos(seed * GOLDEN) * d + Math.cos(district * GOLDEN) * offset;
        part.y[k] =
          Math.sin(seed * GOLDEN) * d + Math.sin(district * GOLDEN) * offset;
      });
      prepare(part);
      part.alpha = 1;
      for (
        let t = 0;
        (!s.communities || t < 100) && part.alpha >= ALPHA_MIN;
        t++
      ) {
        tick(part);
        part.alpha *= 0.95;
        if (now() - partStart >= 4) {
          yield;
          partStart = now();
        }
      }
      for (let k = 0; k < list.length; k++)
        extent[g] = Math.max(extent[g], Math.hypot(part.x[k], part.y[k]));
      parts.push({ list, x: part.x, y: part.y });
    }
    const multi = new Float64Array(groups);
    for (let g = 0; g < groups; g++)
      multi[g] =
        lists[g].length > 1
          ? Math.max(1, (extent[g] / s.layout.nodeSpacing) ** 2)
          : 0;
    const centres = s.bodies.length
      ? { cx: new Float64Array(groups), cy: new Float64Array(groups) }
      : yield* layoutCentres(
          multi,
          groupAffinity(s, groupOf, groups, multi),
          groups,
          s.layout,
        );
    if (s.bodies.length) {
      const spacing = Math.sqrt(
        extent
          .subarray(0, groupCount)
          .reduce((sum, r) => sum + (r + gap(s) / 2) ** 2, 0) /
          Math.max(1, groupCount),
      );
      for (let g = 0; g < groupCount; g++) {
        const d = spacing * 1.75 * Math.sqrt(g + 0.5);
        centres.cx[g] = Math.cos(g * GOLDEN) * d;
        centres.cy[g] = Math.sin(g * GOLDEN) * d;
      }
    }
    let reach = 0;
    for (let g = 0; g < groups; g++)
      if (multi[g])
        reach = Math.max(
          reach,
          Math.hypot(centres.cx[g], centres.cy[g]) + extent[g],
        );
    let lone = 0;
    const loneCount = lists.filter((l) => l.length === 1).length;
    const ring = Math.max(
      reach + s.layout.communityGap,
      (loneCount * s.layout.nodeSpacing) / (Math.PI * 2),
    );
    for (let g = 0; g < groups; g++) {
      const part = parts[g];
      part.list.forEach((id, k) => {
        if (s.pinned[id] || s.hold[id]) return;
        if (part.list.length === 1) {
          const angle = (lone++ / loneCount) * Math.PI * 2;
          s.x[id] = Math.cos(angle) * ring;
          s.y[id] = Math.sin(angle) * ring;
        } else {
          s.x[id] = centres.cx[g] + part.x[k];
          s.y[id] = centres.cy[g] + part.y[k];
        }
      });
    }
    measureBodies(s);
    if (s.bodies.length) {
      separateBodies(s);
      for (let t = 0; t < 72; t++) {
        if (!frozen) repelBodies(s, 1 - t / 72, false);
        attractBodies(s, 1 - t / 72);
        applyBodyForces(s);
        separateBodies(s);
        if (now() - partStart >= 4) {
          yield;
          partStart = now();
        }
      }
      applyBodies(s);
    }
    s.dirty = true;
    s.alpha = Math.max(s.alpha, 0.15);
    pendingDetail ||= overview && s.bodies.length > 0;
  }

  // Up to `limit` nodes around the seeds, breadth first, for local repair.
  function neighbourhood(s: State, seeds: number[], limit: number) {
    const active = new Uint8Array(s.n);
    const queue = seeds.slice();
    let count = 0;
    for (const i of queue) if (!active[i]) ((active[i] = 1), count++);
    for (let q = 0; q < queue.length && count < limit; q++) {
      const i = queue[q];
      for (let p = s.adjStart[i]; p < s.adjStart[i + 1] && count < limit; p++) {
        const j = s.adj[p];
        if (!active[j]) {
          active[j] = 1;
          count++;
          queue.push(j);
        }
      }
    }
    return active;
  }

  let state = createState(0, {} as MeshLayout);
  let frozen = false;
  let paused = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let placement: Generator<void, void> | null = null;
  let overview = false;
  let pendingDetail = false;
  let dragged: Body | undefined;
  let stillDragging = false;
  const flexOffsets = new Map<
    number,
    { x: number; y: number; travel: number; vx: number; vy: number }
  >();
  let lastFlexFrame = 0;
  let revision = 0;
  // Set after an error, until a new graph arrives.
  let broken = false;
  const released = new Set<number>();

  function post(settled: boolean) {
    const x = state.x.slice();
    const y = state.y.slice();
    const groupX = Float64Array.from(state.bodies, (body) => body.tx);
    const groupY = Float64Array.from(state.bodies, (body) => body.ty);
    if (state.dirty) {
      state.geometry++;
      state.dirty = false;
    }
    scope.postMessage(
      {
        type: "tick",
        x,
        y,
        revision,
        settled,
        geometry: state.geometry,
        groupX,
        groupY,
      },
      [x.buffer, y.buffer, groupX.buffer, groupY.buffer],
    );
  }

  function settle() {
    state.active = null;
    if (released.size) {
      for (const i of released) state.hold[i] = 0;
      released.clear();
      measureBodies(state);
    }
  }

  function fail(error: unknown) {
    if (timer !== null) clearTimeout(timer);
    timer = placement = null;
    broken = true;
    const message = error instanceof Error ? error.message : String(error);
    scope.postMessage({ type: "error", message });
  }

  function loop() {
    try {
      step();
    } catch (error) {
      fail(error);
    }
  }

  function step() {
    timer = null;
    if (paused || broken || stillDragging) return;
    const start = now();
    if (placement) {
      do {
        if (placement.next().done) placement = null;
      } while (placement && now() - start < chunkMs);
      if (placement) {
        timer = setTimeout(loop, 0);
        return;
      }
      if (!frozen) {
        post(false);
        wake();
        return;
      }
    }
    if (frozen || state.n === 0) {
      settle();
      post(true);
      return;
    }
    if (!dragged && flexOffsets.size) {
      const dt = lastFlexFrame
        ? Math.min((start - lastFlexFrame) / 1000, 0.05)
        : 1 / 60;
      lastFlexFrame = start;
      // A damped spring lets the compressed edge pass its resting shape once before settling.
      const damping = 13,
        frequency = 22;
      const stiffness = damping ** 2 + frequency ** 2;
      const decay = Math.exp(-damping * dt);
      const cosine = Math.cos(frequency * dt);
      const sine = Math.sin(frequency * dt) / frequency;
      for (const [i, offset] of flexOffsets) {
        if (state.bodies[state.group[i]].fixed) {
          flexOffsets.delete(i);
          continue;
        }
        const { x, y, vx, vy } = offset;
        offset.x = decay * (x * cosine + (vx + damping * x) * sine);
        offset.y = decay * (y * cosine + (vy + damping * y) * sine);
        offset.vx =
          decay * (vx * cosine - (stiffness * x + damping * vx) * sine);
        offset.vy =
          decay * (vy * cosine - (stiffness * y + damping * vy) * sine);
        if (
          Math.hypot(offset.x, offset.y) < 0.12 &&
          Math.hypot(offset.vx, offset.vy) < 2
        ) {
          offset.x = offset.y = 0;
          flexOffsets.delete(i);
        }
        state.x[i] += offset.x - x;
        state.y[i] += offset.y - y;
        offset.travel = Math.hypot(offset.x, offset.y);
        state.dirty = true;
      }
      measureBodies(state);
      separateBodies(state);
      applyBodies(state);
    }
    const coarse = (overview || !!dragged) && state.bodies.length > 0;
    pendingDetail ||= coarse && overview && state.alpha >= ALPHA_MIN;
    for (let t = 0; t < 12; t++) {
      if (state.alpha < ALPHA_MIN && state.alphaTarget === 0) break;
      if (!coarse) {
        tick(state);
        measureBodies(
          state,
          !state.active &&
            state.layout.repulsion > 0 &&
            state.bodies.length > 1,
        );
      }
      if (!state.active) {
        repelBodies(state, state.alpha, !coarse);
        attractBodies(state, state.alpha);
        applyBodyForces(state);
      }
      separateBodies(state, dragged);
      if (!coarse) applyBodies(state);
      state.alpha += (state.alphaTarget - state.alpha) * 0.05;
      if (now() - start > chunkMs) break;
    }
    if (coarse) applyBodies(state);
    const settled =
      state.alpha < ALPHA_MIN &&
      state.alphaTarget === 0 &&
      (!!dragged || !flexOffsets.size);
    if (settled) settle();
    post(settled);
    if (!settled) timer = setTimeout(loop, Math.max(0, 16 - (now() - start)));
  }

  function wake() {
    if (!timer && !paused && !broken) timer = setTimeout(loop, 0);
  }

  scope.onmessage = ({ data }) => {
    try {
      receive(data);
    } catch (error) {
      fail(error);
    }
    // Lets the main thread know the worker is alive even when nothing moves.
    scope.postMessage({ type: "ack", request: data.request });
  };

  function receive(data: any) {
    if (broken && !["graph", "pause", "freeze"].includes(data.type)) return;
    revision = data.revision ?? revision;
    switch (data.type) {
      case "graph": {
        broken = false;
        const s = createState(data.x.length, data.layout);
        s.x = data.x;
        s.y = data.y;
        s.radius = data.radius;
        s.group = data.group;
        s.neighborhood = data.neighborhood;
        s.priority = data.priority;
        for (let i = 0; i < s.n; i++) {
          const id = s.neighborhood[i];
          if (id < 0) continue;
          (s.districts[id] ??= { members: [], x: 0, y: 0 }).members.push(i);
        }
        s.pinned = data.pinned;
        s.ls = data.ls;
        s.lt = data.lt;
        s.lsim = data.lsim;
        s.lrank = data.lrank;
        s.lback = data.lback;
        s.communities = data.communities;
        groupCount = data.groupNames.length;
        overview = data.overview;
        pendingDetail = false;
        dragged = undefined;
        stillDragging = false;
        flexOffsets.clear();
        prepare(s);
        s.alpha = Math.max(data.keepAlpha ? state.alpha : 0, data.reheat ?? 0);
        state = s;
        released.clear();
        placement = data.rearrange ? rearrange(s) : null;
        buildBodies(s);
        for (let g = 0; g < s.bodies.length; g++) {
          s.bodies[g].tx = data.groupX?.[g] ?? 0;
          s.bodies[g].ty = data.groupY?.[g] ?? 0;
        }
        if (!placement && !frozen && !data.preservePositions) {
          separateBodies(s);
          applyBodies(s);
        }
        pendingDetail = overview && s.alpha >= ALPHA_MIN;
        if (data.local?.length)
          state.active = neighbourhood(state, data.local, 64);
        wake();
        break;
      }
      case "layout":
        state.layout = data.layout;
        prepare(state);
        state.active = null;
        state.alpha = Math.max(state.alpha, data.reheat);
        pendingDetail ||= overview && state.bodies.length > 0;
        if (!frozen) {
          separateBodies(state, dragged, stillDragging);
          applyBodies(state);
        }
        wake();
        break;
      case "overview":
        overview = data.overview;
        if (overview) pendingDetail ||= state.alpha >= ALPHA_MIN;
        else if (pendingDetail) {
          pendingDetail = false;
          state.alpha = Math.max(state.alpha, 0.3);
          wake();
        }
        break;
      case "radius":
        state.radius = data.radius;
        state.dirty = true;
        measureBodies(state);
        if (!frozen) {
          separateBodies(state, dragged, stillDragging);
          applyBodies(state);
        }
        wake();
        break;
      case "pins":
        state.pinned = data.pinned;
        measureBodies(state);
        state.alpha = Math.max(state.alpha, 0.3);
        wake();
        break;
      case "positions":
        flexOffsets.clear();
        state.x = data.x;
        state.y = data.y;
        state.dirty = true;
        measureBodies(state);
        if (!frozen) {
          separateBodies(state);
          applyBodies(state);
        }
        pendingDetail ||= overview && state.bodies.length > 0;
        state.vx.fill(0);
        state.vy.fill(0);
        state.active = data.local?.length
          ? neighbourhood(state, data.local, 64)
          : null;
        state.alpha = Math.max(state.alpha, data.reheat);
        wake();
        break;
      case "drag": {
        const i = data.index;
        const body = state.bodies[state.group[i]];
        if (data.start) {
          state.active =
            !body && state.n > 64 ? neighbourhood(state, [i], 48) : null;
          released.delete(i);
          if (body) {
            // A direct recording edit interrupts any pending layout motion.
            state.alpha = state.alphaTarget = 0;
            pendingDetail = false;
            flexOffsets.clear();
          }
        }
        state.hold[i] = 1;
        const oldX = state.x[i],
          oldY = state.y[i];
        const before = body && {
          x: body.x,
          y: body.y,
          rx: body.rx,
          ry: body.ry,
        };
        state.x[i] = data.x;
        state.y[i] = data.y;
        state.vx[i] = state.vy[i] = 0;
        if (body && before) {
          measureBody(state, body);
          const penetration = (a: typeof before, b: Body) =>
            Math.max(
              0,
              Math.min(
                a.rx + b.rx + 1 - Math.abs(a.x - b.x),
                a.ry + b.ry + 1 - Math.abs(a.y - b.y),
              ),
            );
          const overlap = state.bodies.some(
            (other) =>
              other !== body &&
              penetration(body, other) > penetration(before, other) + 1e-6,
          );
          if (overlap) {
            state.x[i] = oldX;
            state.y[i] = oldY;
            measureBody(state, body);
          }
          state.dirty = true;
          post(false);
          break;
        }
        state.dirty = true;
        state.alphaTarget = 0.3;
        state.alpha = Math.max(state.alpha, 0.3);
        wake();
        break;
      }
      case "drag-group": {
        const body = state.bodies[data.group];
        if (!body || body.fixed) {
          wake();
          break;
        }
        if (!dragged)
          for (const offset of flexOffsets.values()) offset.vx = offset.vy = 0;
        dragged = body;
        stillDragging = data.still;
        const dx = data.x - body.tx,
          dy = data.y - body.ty;
        const still = frozen || stillDragging;
        moveBody(body, dx, dy);
        if (still) flexOffsets.clear();
        else {
          applyBodies(state);
          flexContacts(state, body, dx, dy);
        }
        separateBodies(state, body, still);
        applyBodies(state);
        post(false);
        wake();
        break;
      }
      case "release-group":
        lastFlexFrame = 0;
        dragged = undefined;
        stillDragging = false;
        wake();
        break;
      case "release": {
        const body = state.bodies[state.group[data.index]];
        if (body) {
          state.hold[data.index] = 0;
          measureBody(state, body);
          wake();
          break;
        }
        released.add(data.index);
        state.alphaTarget = 0;
        wake();
        break;
      }
      case "rearrange":
        flexOffsets.clear();
        placement = rearrange(state);
        state.active = null;
        wake();
        break;
      case "freeze":
        frozen = data.frozen;
        if (frozen) flexOffsets.clear();
        if (!frozen && !placement) {
          state.active = null;
          separateBodies(state, dragged, stillDragging);
          applyBodies(state);
        }
        wake();
        break;
      case "pause":
        paused = data.paused;
        if (paused && timer) (clearTimeout(timer), (timer = null));
        wake();
        break;
    }
  }
}
