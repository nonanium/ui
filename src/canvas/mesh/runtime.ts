import type { MeshLayout } from "./simulation.js";

// Keep this runtime self-contained: the Blob worker runs its Function#toString source.

export type MeshRuntimeMessage =
  | {
      type: "tick";
      x: Float64Array;
      y: Float64Array;
      revision: number;
      settled: boolean;
    }
  | { type: "ack"; request: number }
  | { type: "error"; message: string };

export type MeshRuntimeScope = {
  postMessage: (message: MeshRuntimeMessage, transfer?: Transferable[]) => void;
  onmessage: ((event: { data: any }) => void) | null;
};

export function meshRuntime(scope: MeshRuntimeScope, chunkMs: number) {
  type State = {
    n: number;
    x: Float64Array;
    y: Float64Array;
    vx: Float64Array;
    vy: Float64Array;
    radius: Float64Array;
    group: Int32Array;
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
    cx: Float64Array;
    cy: Float64Array;
    hasCentre: Uint8Array;
    alpha: number;
    alphaTarget: number;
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
      cx: new Float64Array(0),
      cy: new Float64Array(0),
      hasCentre: new Uint8Array(0),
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
    s.lbias = new Float64Array(m);
    for (let k = 0; k < m; k++) {
      const a = ls[k];
      const b = lt[k];
      const between = s.communities && s.group[a] !== s.group[b];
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
      let sx = 0;
      let sy = 0;
      if (qtype[q] === 1) {
        for (let j = qpoint[q]; j >= 0; j = chain[j]) {
          mass++;
          sx += x[j];
          sy += y[j];
        }
      } else if (qtype[q] === 2) {
        for (let k = 0; k < 4; k++) {
          const c = qchild[q * 4 + k];
          if (c < 0 || qmass[c] === 0) continue;
          mass += qmass[c];
          sx += qcx[c] * qmass[c];
          sy += qcy[c] * qmass[c];
        }
      }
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
      if (qmass[q] === 0) continue;
      const dx = qcx[q] - xi;
      const dy = qcy[q] - yi;
      let l = dx * dx + dy * dy;
      const w = qsize[q];
      if (qtype[q] === 2) {
        if ((w * w) / THETA2 < l) {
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
        if (j === i) continue;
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
    for (let k = 0; k < ls.length; k++) {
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
    // Gravity stays on with communities so outliers cannot drift away.
    const g =
      0.035 *
      layout.gravity *
      s.gravityScale *
      (s.communities ? 0.4 : 1) *
      alpha;
    const anchor = layout.communityStrength * alpha;
    for (let i = 0; i < n; i++) {
      if ((active && !active[i]) || pinned[i] || hold[i]) {
        vx[i] = 0;
        vy[i] = 0;
        continue;
      }
      vx[i] -= x[i] * g;
      vy[i] -= y[i] * g;
      const gi = s.group[i];
      if (s.communities && gi >= 0 && s.hasCentre[gi]) {
        vx[i] += (s.cx[gi] - x[i]) * anchor;
        vy[i] += (s.cy[gi] - y[i]) * anchor;
      }
      vx[i] *= 0.5;
      vy[i] *= 0.5;
      x[i] += vx[i];
      y[i] += vy[i];
    }
    s.alpha += (s.alphaTarget - s.alpha) * 0.05;
  }

  // Community centres: linked communities sit closer, sized by membership.
  function* layoutCentres(
    members: Float64Array,
    affinity: Map<number, number>,
    groups: number,
    layout: MeshLayout,
    previous: { x: Float64Array; y: Float64Array; has: Uint8Array } | null,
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
      cx[g] = previous?.has[g] ? previous.x[g] : Math.cos(g * GOLDEN) * spiral;
      cy[g] = previous?.has[g] ? previous.y[g] : Math.sin(g * GOLDEN) * spiral;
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

  function groupStats(s: State, groupOf: Int32Array, groups: number) {
    const members = new Float64Array(groups);
    for (let i = 0; i < s.n; i++) if (groupOf[i] >= 0) members[groupOf[i]]++;
    const sums = new Map<number, number>();
    const counts = new Map<number, number>();
    const best = new Map<number, number>();
    for (let k = 0; k < s.ls.length; k++) {
      const a = groupOf[s.ls[k]];
      const b = groupOf[s.lt[k]];
      if (a < 0 || b < 0 || a === b) continue;
      const key = Math.min(a, b) * groups + Math.max(a, b);
      if (s.lback[k]) best.set(key, Math.max(best.get(key) ?? 0, s.lrank[k]));
      else {
        sums.set(key, (sums.get(key) ?? 0) + s.lrank[k]);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const affinity = new Map(best);
    for (const [key, sum] of sums) affinity.set(key, sum / counts.get(key)!);
    return { members, affinity };
  }

  let groupNames: string[] = [];
  let centreMemory = new Map<string, { x: number; y: number }>();

  function* placeCommunities(s: State, fresh: boolean) {
    const groups = groupNames.length;
    s.cx = new Float64Array(groups);
    s.cy = new Float64Array(groups);
    s.hasCentre = new Uint8Array(groups);
    if (!s.communities || groups === 0) return;
    const { members, affinity } = groupStats(s, s.group, groups);
    const previous = {
      x: new Float64Array(groups),
      y: new Float64Array(groups),
      has: new Uint8Array(groups),
    };
    if (!fresh)
      groupNames.forEach((name, g) => {
        const old = centreMemory.get(name);
        if (old) {
          previous.x[g] = old.x;
          previous.y[g] = old.y;
          previous.has[g] = 1;
        }
      });
    const { cx, cy } = yield* layoutCentres(
      members,
      affinity,
      groups,
      s.layout,
      previous,
    );
    s.cx = cx;
    s.cy = cy;
    for (let g = 0; g < groups; g++) {
      s.hasCentre[g] = members[g] ? 1 : 0;
      centreMemory.set(groupNames[g], { x: cx[g], y: cy[g] });
    }
  }

  // Groups for staged placement: communities when on, otherwise islands joined by local links.
  function placementGroups(s: State) {
    if (s.communities && groupNames.length) {
      let groups = groupNames.length;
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
    if (s.n < 1000) {
      yield* placeCommunities(s, true);
      let index = 0;
      for (let i = 0; i < s.n; i++) {
        if (s.pinned[i] || s.hold[i]) continue;
        const g = s.group[i];
        const centre = s.communities && g >= 0 && s.hasCentre[g];
        const spread = centre
          ? Math.max(
              s.layout.nodeSpacing *
                Math.sqrt(s.n / Math.max(groupNames.length, 1)),
              s.layout.nodeSpacing,
            ) * 0.6
          : Math.sqrt(s.n) * s.layout.nodeSpacing;
        const distance =
          spread * Math.sqrt(((hash(`radius:${i}`) % 257) + 1) / 257);
        const angle = index++ * GOLDEN;
        s.x[i] = (centre ? s.cx[g] : 0) + Math.cos(angle) * distance;
        s.y[i] = (centre ? s.cy[g] : 0) + Math.sin(angle) * distance;
      }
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
      part.gravityScale = 0.05 / 0.035;
      const links = linksByGroup[g];
      part.ls = Int32Array.from(links, (k) => local.get(s.ls[k])!);
      part.lt = Int32Array.from(links, (k) => local.get(s.lt[k])!);
      part.lsim = Float64Array.from(links, (k) => s.lsim[k]);
      part.lrank = Float64Array.from(links, (k) => s.lrank[k]);
      part.lback = Uint8Array.from(links, (k) => s.lback[k]);
      list.forEach((id, k) => {
        part.radius[k] = s.radius[id];
        const d = s.layout.nodeSpacing * Math.sqrt(k + 0.5) * 0.6;
        part.x[k] = Math.cos(k * GOLDEN) * d;
        part.y[k] = Math.sin(k * GOLDEN) * d;
      });
      prepare(part);
      part.alpha = 1;
      while (part.alpha >= ALPHA_MIN) {
        tick(part);
        yield;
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
    const { affinity } = groupStats(s, groupOf, groups);
    for (const key of affinity.keys())
      if (!multi[Math.floor(key / groups)] || !multi[key % groups])
        affinity.delete(key);
    const centres = yield* layoutCentres(
      multi,
      affinity,
      groups,
      s.layout,
      null,
    );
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
    if (s.communities) {
      s.cx = centres.cx;
      s.cy = centres.cy;
      s.hasCentre = Uint8Array.from(groupNames, (_, g) =>
        lists[g].length ? 1 : 0,
      );
      groupNames.forEach((name, g) => {
        if (lists[g].length === 1) {
          s.cx[g] = s.x[lists[g][0]];
          s.cy[g] = s.y[lists[g][0]];
        }
        centreMemory.set(name, { x: s.cx[g], y: s.cy[g] });
      });
    }
    s.alpha = Math.max(s.alpha, 0.15);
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
  let anchors: Generator<void, void> | null = null;
  let revision = 0;
  // Set after an error, until a new graph arrives.
  let broken = false;
  const released = new Set<number>();

  function post(settled: boolean) {
    const x = state.x.slice();
    const y = state.y.slice();
    scope.postMessage({ type: "tick", x, y, revision, settled }, [
      x.buffer,
      y.buffer,
    ]);
  }

  function settle() {
    state.active = null;
    for (const i of released) state.hold[i] = 0;
    released.clear();
  }

  function fail(error: unknown) {
    if (timer !== null) clearTimeout(timer);
    timer = placement = anchors = null;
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
    if (paused || broken) return;
    const start = now();
    if (placement || anchors) {
      do {
        if (placement) {
          if (placement.next().done) placement = null;
        } else if (anchors?.next().done) anchors = null;
      } while ((placement || anchors) && now() - start < chunkMs);
      if (placement || anchors) {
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
    // Matches the earlier pace of about 12 ticks per frame, bounded by the time slice.
    for (let t = 0; t < 12; t++) {
      if (state.alpha < ALPHA_MIN && state.alphaTarget === 0) break;
      tick(state);
      if (now() - start > chunkMs) break;
    }
    const settled = state.alpha < ALPHA_MIN && state.alphaTarget === 0;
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
        s.pinned = data.pinned;
        s.ls = data.ls;
        s.lt = data.lt;
        s.lsim = data.lsim;
        s.lrank = data.lrank;
        s.lback = data.lback;
        s.communities = data.communities;
        groupNames = data.groupNames;
        prepare(s);
        s.alpha = Math.max(data.keepAlpha ? state.alpha : 0, data.reheat ?? 0);
        state = s;
        released.clear();
        placement = data.rearrange ? rearrange(s) : null;
        anchors = data.rearrange ? null : placeCommunities(s, false);
        if (data.local?.length)
          state.active = neighbourhood(state, data.local, 64);
        wake();
        break;
      }
      case "layout":
        state.layout = data.layout;
        if (state.communities !== data.communities || data.replace) {
          const changed = state.communities !== data.communities;
          state.communities = data.communities;
          anchors = placeCommunities(state, changed);
        }
        prepare(state);
        state.active = null;
        state.alpha = Math.max(state.alpha, data.reheat);
        wake();
        break;
      case "radius":
        state.radius = data.radius;
        wake();
        break;
      case "pins":
        state.pinned = data.pinned;
        state.alpha = Math.max(state.alpha, 0.3);
        wake();
        break;
      case "positions":
        state.x = data.x;
        state.y = data.y;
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
        if (data.start) {
          // Large maps repair locally around the drag, as Gamma does; small ones stay fully live.
          state.active = state.n > 64 ? neighbourhood(state, [i], 48) : null;
          released.delete(i);
        }
        state.hold[i] = 1;
        state.x[i] = data.x;
        state.y[i] = data.y;
        state.alphaTarget = 0.3;
        state.alpha = Math.max(state.alpha, 0.3);
        wake();
        break;
      }
      case "release":
        released.add(data.index);
        state.alphaTarget = 0;
        wake();
        break;
      case "rearrange":
        placement = rearrange(state);
        anchors = null;
        state.active = null;
        wake();
        break;
      case "freeze":
        frozen = data.frozen;
        if (!frozen) state.active = null;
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
