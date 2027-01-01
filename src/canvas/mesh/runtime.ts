import type { MeshLayout } from "./simulation.js";

// Keep this runtime self-contained: the Blob worker runs its Function#toString source.

export type MeshRuntimeMessage =
  | {
      type: "tick";
      indices?: Int32Array;
      interpolate?: boolean;
      x: Float64Array;
      y: Float64Array;
      revision: number;
      settled: boolean;
      geometry: number;
      groupX: Float64Array;
      groupY: Float64Array;
      // True while a rearrange is still streaming groups in.
      placing: boolean;
      // Nodes placed since the last frame, in the order they should appear.
      revealed?: Int32Array;
      // True while nodes travel to their places after an update.
      travelling: boolean;
    }
  | { type: "ack"; request: number }
  | { type: "error"; message: string };

// How communities relate, by group index: links between similar ones, each one's region or -1, and links between regions.
export type MeshRelations = {
  linkA: Int32Array;
  linkB: Int32Array;
  linkStrength: Float64Array;
  region: Int32Array;
  regionA: Int32Array;
  regionB: Int32Array;
  regionStrength: Float64Array;
};

export type MeshRuntimeScope = {
  postMessage: (message: MeshRuntimeMessage, transfer?: Transferable[]) => void;
  onmessage: ((event: { data: any }) => void) | null;
};

export function meshRuntime(
  scope: MeshRuntimeScope,
  chunkMs: number,
  outlinePadding: number,
  limitFrames = false,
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
    relations?: MeshRelations;
    // Whether any community docks beside another.
    docking: boolean;
    // Songs of small communities left free in the open, which links to other communities don't pull.
    loose: Uint8Array;
    dirty: boolean;
    geometry: number;
    localLinks: number[];
    tether: Int32Array;
    // The song each lone song hangs from like a hair, or -1; hairs follow it and push nothing.
    parent: Int32Array;
    // Hairs, parents first.
    hairs: number[];
    // The community at the root of each hair, or -1.
    host: Int32Array;
    // The host's border side each hair stands on, or -1 before it is placed.
    side: Int8Array;
    // 0..1 per hair; the weaker its match, the longer it is.
    slack: Float64Array;
    alpha: number;
    alphaTarget: number;
    // Skeleton nodes stand in for nearby songs, so they only collide with other communities.
    skeleton?: boolean;
  };

  type Body = {
    members: number[];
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
    // Index of the larger community this small one docks beside, or -1.
    dock: number;
    // The next most similar larger community, which a docked community faces; or -1.
    lean: number;
    // The most similar larger community, which a rearrange docks it beside again; or -1.
    similar: number;
  };

  const now = () =>
    typeof performance === "undefined" ? Date.now() : performance.now();
  const GOLDEN = Math.PI * (3 - Math.sqrt(5));
  const THETA2 = 0.81;
  const ALPHA_MIN = 0.001;
  const CONTACT_STEP = 12;
  const RELEASE_TICKS = 36;
  const TRAVEL_MS = 700;
  // Communities this small dock beside the larger community they are most similar to.
  const DOCKED_MEMBERS = 5;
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
      docking: false,
      loose: new Uint8Array(n),
      dirty: true,
      geometry: 0,
      localLinks: [],
      tether: new Int32Array(n).fill(-1),
      parent: new Int32Array(n).fill(-1),
      hairs: [],
      host: new Int32Array(n).fill(-1),
      side: new Int8Array(n).fill(-1),
      slack: new Float64Array(n),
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
      if (s.communities && s.lback[k] === 2) continue;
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
    const strand = new Int32Array(n).fill(-1);
    s.lbias = new Float64Array(m);
    for (let k = 0; k < m; k++) {
      const a = ls[k];
      const b = lt[k];
      const between = s.communities && s.group[a] !== s.group[b];
      if (s.communities && s.lback[k] === 2) {
        if (
          s.group[a] < 0 &&
          (strand[a] < 0 || s.lrank[strand[a]] < s.lrank[k])
        )
          strand[a] = k;
        continue;
      } else if (!between || (s.group[a] >= 0 && s.group[b] >= 0)) {
        s.localLinks.push(k);
      } else {
        const lone = s.group[a] < 0 ? a : b;
        if (s.tether[lone] < 0 || s.lrank[s.tether[lone]] < s.lrank[k])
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
      if (between) s.lstr[k] *= layout.communityStrength;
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
    growHairs(s, strand);
  }

  // Roots each lone song's chain of links in a community, cutting loops.
  function growHairs(s: State, strand: Int32Array) {
    s.parent.fill(-1);
    s.host.fill(-1);
    s.hairs = [];
    // 0 is unvisited, 1 on the current chain, 2 done.
    const seen = new Uint8Array(s.n);
    for (let i = 0; i < s.n; i++) {
      const chain: number[] = [];
      let at = i;
      while (!seen[at] && strand[at] >= 0) {
        seen[at] = 1;
        chain.push(at);
        const k = strand[at];
        at = s.ls[k] === at ? s.lt[k] : s.ls[k];
      }
      // A chain that closes a loop leaves one of its songs free.
      const free = seen[at] === 1 ? at : -1;
      while (chain.length) {
        const hair = chain.pop()!;
        seen[hair] = 2;
        if (hair === free) continue;
        const k = strand[hair];
        const parent = s.ls[k] === hair ? s.lt[k] : s.ls[k];
        s.parent[hair] = parent;
        s.host[hair] = s.group[parent] >= 0 ? s.group[parent] : s.host[parent];
        s.slack[hair] = 1 - s.lsim[k];
        s.hairs.push(hair);
      }
    }
  }

  // Barnes-Hut quadtrees, stored in flat arrays and reused between ticks.
  // With communities, each community has its own tree, so a song only walks its own and those within reach.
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
  // Per tree slot (ungrouped songs in slot 0): its root cell, or -1 when summed directly, and the bounds of its songs.
  let roots = new Int32Array(0);
  let slotBox = new Float64Array(0);
  let slotStart = new Int32Array(0);
  let slotIndex = new Int32Array(0);
  let slotX = new Float64Array(0);
  let slotY = new Float64Array(0);
  // Slots up to this size skip the tree: summing them directly is faster, and exact.
  const DIRECT = 128;
  // Tree slots by coarse cell of the charge range, as compressed lists with each entry's cell.
  let nearStart = new Int32Array(0);
  let nearSlot = new Int32Array(0);
  let nearCell = new Int32Array(0);
  let nearMask = 0;
  let indexedSlot = new Uint8Array(0);
  const wideSlots: number[] = [];
  let forceX = 0;
  let forceY = 0;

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

  // One envelope bounds all local force sources, including stationary neighbours.
  function activeBounds(s: State) {
    if (!interactive || !s.communities || !s.active) return;
    let left = Infinity,
      right = -Infinity,
      top = Infinity,
      bottom = -Infinity;
    for (let i = 0; i < s.n; i++) {
      if (!s.active[i] || s.parent[i] >= 0) continue;
      left = Math.min(left, s.x[i]);
      right = Math.max(right, s.x[i]);
      top = Math.min(top, s.y[i]);
      bottom = Math.max(bottom, s.y[i]);
    }
    if (left !== Infinity) return { left, right, top, bottom };
  }

  const chargeRange = (s: State) => gap(s) + 4 * s.layout.nodeSpacing;

  function insert(root: number, i: number, x: Float64Array, y: Float64Array) {
    let q = root;
    for (let depth = 0; ; depth++) {
      if (qtype[q] === 0) {
        qtype[q] = 1;
        qpoint[q] = i;
        chain[i] = -1;
        return;
      }
      if (qtype[q] === 1) {
        const j = qpoint[q];
        if ((x[j] === x[i] && y[j] === y[i]) || depth > 48) {
          chain[i] = chain[j];
          chain[j] = i;
          return;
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

  function buildTree(s: State, bounds: ReturnType<typeof activeBounds>) {
    const { n, x, y, group } = s;
    if (chain.length < n) chain = new Int32Array(n);
    let minX = -Infinity;
    let minY = -Infinity;
    let maxX = Infinity;
    let maxY = Infinity;
    if (bounds) {
      const margin = gap(s) + 4 * s.layout.nodeSpacing;
      minX = bounds.left - margin;
      minY = bounds.top - margin;
      maxX = bounds.right + margin;
      maxY = bounds.bottom + margin;
    }
    // A group solved alone during placement has no bodies, so its songs share one tree.
    const slots = s.communities ? s.bodies.length + 1 : 1;
    if (roots.length < slots) {
      roots = new Int32Array(slots);
      slotStart = new Int32Array(slots + 2);
    } else slotStart.fill(0, 0, slots + 2);
    if (slotBox.length < slots * 4) slotBox = new Float64Array(slots * 4);
    for (let g = 0; g < slots; g++) {
      slotBox[g * 4] = slotBox[g * 4 + 2] = Infinity;
      slotBox[g * 4 + 1] = slotBox[g * 4 + 3] = -Infinity;
    }
    const slotOf = (i: number) => (s.communities ? group[i] + 1 : 0);
    for (let i = 0; i < n; i++) {
      const xi = x[i],
        yi = y[i];
      if (s.parent[i] >= 0) continue;
      if (xi < minX || xi > maxX || yi < minY || yi > maxY) continue;
      const g = slotOf(i);
      slotStart[g + 1]++;
      const b = g * 4;
      if (xi < slotBox[b]) slotBox[b] = xi;
      if (xi > slotBox[b + 1]) slotBox[b + 1] = xi;
      if (yi < slotBox[b + 2]) slotBox[b + 2] = yi;
      if (yi > slotBox[b + 3]) slotBox[b + 3] = yi;
    }
    // Each slot's songs side by side, so small slots are summed directly from one run of memory.
    // Filling from the end leaves slot g spanning slotStart[g + 1] to slotStart[g + 2].
    for (let g = 0; g < slots; g++) slotStart[g + 1] += slotStart[g];
    slotStart[slots + 1] = slotStart[slots];
    if (slotIndex.length < n) {
      slotIndex = new Int32Array(n);
      slotX = new Float64Array(n);
      slotY = new Float64Array(n);
    }
    for (let i = n - 1; i >= 0; i--) {
      if (s.parent[i] >= 0) continue;
      if (x[i] < minX || x[i] > maxX || y[i] < minY || y[i] > maxY) continue;
      const k = --slotStart[slotOf(i) + 1];
      slotIndex[k] = i;
      slotX[k] = x[i];
      slotY[k] = y[i];
    }
    qreserve(n * 2 + slots + 8);
    qn = 0;
    for (let g = 0; g < slots; g++) {
      const b = g * 4;
      roots[g] =
        slotStart[g + 2] - slotStart[g + 1] <= DIRECT
          ? -1
          : qnew(
              slotBox[b],
              slotBox[b + 2],
              Math.max(
                slotBox[b + 1] - slotBox[b],
                slotBox[b + 3] - slotBox[b + 2],
              ) + 1,
            );
    }
    for (let g = 0; g < slots; g++) {
      if (roots[g] < 0) continue;
      for (let k = slotStart[g + 1]; k < slotStart[g + 2]; k++)
        insert(roots[g], slotIndex[k], x, y);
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
    if (s.communities) indexSlots(slots, Math.abs(chargeRange(s)));
    return slotStart[slots + 1];
  }

  // Lists every tree slot under each coarse cell within the charge range of its songs.
  function indexSlots(slots: number, range: number) {
    let entries = 0;
    wideSlots.length = 0;
    if (indexedSlot.length < slots) indexedSlot = new Uint8Array(slots);
    else indexedSlot.fill(0, 0, slots);
    const span = (g: number) => {
      const b = g * 4;
      return [
        Math.floor((slotBox[b] - range) / range),
        Math.floor((slotBox[b + 1] + range) / range),
        Math.floor((slotBox[b + 2] - range) / range),
        Math.floor((slotBox[b + 3] + range) / range),
      ];
    };
    const empty = (g: number) => slotStart[g + 1] === slotStart[g + 2];
    for (let g = 0; g < slots; g++) {
      if (empty(g)) continue;
      const [x0, x1, y0, y1] = span(g);
      const cells = (x1 - x0 + 1) * (y1 - y0 + 1);
      // Large or sparse bounds are cheaper to check than to enumerate.
      if (
        !(cells > 0 && cells <= 4096 && entries + cells <= 1 << 20) ||
        x0 < -(2 ** 31) ||
        y0 < -(2 ** 31) ||
        x1 >= 2 ** 31 ||
        y1 >= 2 ** 31
      ) {
        wideSlots.push(g);
        continue;
      }
      indexedSlot[g] = 1;
      entries += cells;
    }
    let size = 64;
    while (size < entries * 2) size <<= 1;
    nearMask = size - 1;
    if (nearStart.length !== size + 1) nearStart = new Int32Array(size + 1);
    else nearStart.fill(0);
    if (nearSlot.length < entries) {
      nearSlot = new Int32Array(entries);
      nearCell = new Int32Array(entries * 2);
    }
    for (let pass = 0; pass < 2; pass++) {
      for (let g = 0; g < slots; g++) {
        if (!indexedSlot[g]) continue;
        const [x0, x1, y0, y1] = span(g);
        for (let cx = x0; cx <= x1; cx++)
          for (let cy = y0; cy <= y1; cy++) {
            const h = cellKey(cx, cy);
            if (pass === 0) nearStart[h + 1]++;
            else {
              const k = nearStart[h]++;
              nearSlot[k] = g;
              nearCell[k * 2] = cx;
              nearCell[k * 2 + 1] = cy;
            }
          }
      }
      // Prefix sums, then fill; filling advances each start to the next bucket's.
      if (pass === 0)
        for (let h = 0; h < size; h++) nearStart[h + 1] += nearStart[h];
    }
    for (let h = size; h > 0; h--) nearStart[h] = nearStart[h - 1];
    nearStart[0] = 0;
  }

  const cellKey = (cx: number, cy: number) =>
    ((cx * 73856093) ^ (cy * 19349663)) & nearMask;

  // Adds the push from one tree to `forceX` and `forceY`.
  function walk(s: State, root: number, i: number, strength: number) {
    const { x, y } = s;
    const xi = x[i];
    const yi = y[i];
    let fx = 0;
    let fy = 0;
    let top = 0;
    stack[top++] = root;
    while (top > 0) {
      const q = stack[--top];
      if (qtype[q] === 2) {
        const dx = qcx[q] - xi;
        const dy = qcy[q] - yi;
        let l = dx * dx + dy * dy;
        const w = qsize[q];
        if (w * w < THETA2 * l) {
          if (l < 1) l = Math.sqrt(l);
          const f = (strength * qmass[q]) / l;
          fx += dx * f;
          fy += dy * f;
        } else {
          const c = q * 4;
          if (qchild[c] >= 0) stack[top++] = qchild[c];
          if (qchild[c + 1] >= 0) stack[top++] = qchild[c + 1];
          if (qchild[c + 2] >= 0) stack[top++] = qchild[c + 2];
          if (qchild[c + 3] >= 0) stack[top++] = qchild[c + 3];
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
        fx += ex * f;
        fy += ey * f;
      }
    }
    forceX += fx;
    forceY += fy;
  }

  // As `walk`, for another community's tree, whose push fades out over the charge range.
  function walkFaded(
    s: State,
    root: number,
    i: number,
    strength: number,
    inverseRange2: number,
  ) {
    const { x, y } = s;
    const xi = x[i];
    const yi = y[i];
    let fx = 0;
    let fy = 0;
    let top = 0;
    stack[top++] = root;
    while (top > 0) {
      const q = stack[--top];
      const w = qsize[q];
      // A cell beyond the falloff exerts nothing.
      const x0 = qx0[q],
        y0 = qy0[q];
      const ox = Math.max(x0 - xi, 0, xi - x0 - w);
      const oy = Math.max(y0 - yi, 0, yi - y0 - w);
      if ((ox * ox + oy * oy) * inverseRange2 >= 1) continue;
      if (qtype[q] === 2) {
        const dx = qcx[q] - xi;
        const dy = qcy[q] - yi;
        let l = dx * dx + dy * dy;
        if (w * w < THETA2 * l) {
          if (l < 1) l = Math.sqrt(l);
          const falloff = 1 - l * inverseRange2;
          if (falloff <= 0) continue;
          const f = ((strength * qmass[q]) / l) * (1.75 * falloff * falloff);
          fx += dx * f;
          fy += dy * f;
        } else {
          const c = q * 4;
          if (qchild[c] >= 0) stack[top++] = qchild[c];
          if (qchild[c + 1] >= 0) stack[top++] = qchild[c + 1];
          if (qchild[c + 2] >= 0) stack[top++] = qchild[c + 2];
          if (qchild[c + 3] >= 0) stack[top++] = qchild[c + 3];
        }
        continue;
      }
      for (let j = qpoint[q]; j >= 0; j = chain[j]) {
        let ex = x[j] - xi;
        let ey = y[j] - yi;
        if (ex === 0 && ey === 0) {
          ex = ((((i * 2654435761) ^ j) % 1000) / 1000 - 0.5) * 1e-3;
          ey = 1e-3;
        }
        let d = ex * ex + ey * ey;
        if (d < 1) d = Math.sqrt(d);
        const falloff = 1 - d * inverseRange2;
        if (falloff <= 0) continue;
        const f = (strength / d) * (1.75 * falloff * falloff);
        fx += ex * f;
        fy += ey * f;
      }
    }
    forceX += fx;
    forceY += fy;
  }

  // Adds the push from every song of a small slot; another community's fades out over the charge range.
  function sum(
    g: number,
    i: number,
    xi: number,
    yi: number,
    strength: number,
    inverseRange2: number,
  ) {
    let fx = 0,
      fy = 0;
    for (let k = slotStart[g + 1], end = slotStart[g + 2]; k < end; k++) {
      let ex = slotX[k] - xi;
      let ey = slotY[k] - yi;
      if (ex === 0 && ey === 0) {
        const j = slotIndex[k];
        if (j === i) continue;
        ex = ((((i * 2654435761) ^ j) % 1000) / 1000 - 0.5) * 1e-3;
        ey = 1e-3;
      }
      let d = ex * ex + ey * ey;
      if (d < 1) d = Math.sqrt(d);
      let f = strength / d;
      if (inverseRange2) {
        const falloff = 1 - d * inverseRange2;
        if (falloff <= 0) continue;
        f *= 1.75 * falloff * falloff;
      }
      fx += ex * f;
      fy += ey * f;
    }
    forceX += fx;
    forceY += fy;
  }

  function chargeOther(
    s: State,
    i: number,
    g: number,
    xi: number,
    yi: number,
    strength: number,
    inverseRange2: number,
  ) {
    const b = g * 4;
    const ox = Math.max(slotBox[b] - xi, 0, xi - slotBox[b + 1]);
    const oy = Math.max(slotBox[b + 2] - yi, 0, yi - slotBox[b + 3]);
    if ((ox * ox + oy * oy) * inverseRange2 >= 1) return;
    if (roots[g] >= 0) walkFaded(s, roots[g], i, strength, inverseRange2);
    else sum(g, i, xi, yi, strength, inverseRange2);
  }

  function charge(s: State, i: number, strength: number) {
    forceX = forceY = 0;
    const xi = s.x[i],
      yi = s.y[i];
    const own = s.communities ? s.group[i] + 1 : 0;
    if (roots[own] >= 0) walk(s, roots[own], i, strength);
    else sum(own, i, xi, yi, strength, 0);
    // Fade distant communities out so a long drag doesn't scatter the entire map.
    const range = s.communities ? Math.abs(chargeRange(s)) : 0;
    if (range > 0) {
      const inverseRange2 = 1 / (range * range);
      const cx = Math.floor(xi / range),
        cy = Math.floor(yi / range);
      const h = cellKey(cx, cy);
      for (let k = nearStart[h]; k < nearStart[h + 1]; k++) {
        const g = nearSlot[k];
        if (g === own || nearCell[k * 2] !== cx || nearCell[k * 2 + 1] !== cy)
          continue;
        chargeOther(s, i, g, xi, yi, strength, inverseRange2);
      }
      for (const g of wideSlots)
        if (g !== own) chargeOther(s, i, g, xi, yi, strength, inverseRange2);
    }
    s.vx[i] += forceX;
    s.vy[i] += forceY;
  }

  // Songs sorted by collision cell into contiguous arrays: a dense row-major grid when the map is
  // compact enough, so the three cells of each neighbouring row form one scan, otherwise a hash.
  let cellStart = new Int32Array(0);
  let cellIndex = new Int32Array(0);
  let cellKeys = new Int32Array(0);
  let sortedX = new Float64Array(0);
  let sortedY = new Float64Array(0);
  let sortedR = new Float64Array(0);
  let sortedCX = new Float64Array(0);
  let sortedCY = new Float64Array(0);
  function collide(s: State, bounds: ReturnType<typeof activeBounds>) {
    const { n, x, y, vx, vy, radius, active } = s;
    let maxR = 0;
    for (let i = 0; i < n; i++) if (radius[i] > maxR) maxR = radius[i];
    const pad = 6;
    const cell = maxR * 2 + pad;
    if (cellKeys.length < n) {
      cellKeys = new Int32Array(n);
      cellIndex = new Int32Array(n);
      sortedX = new Float64Array(n);
      sortedY = new Float64Array(n);
      sortedR = new Float64Array(n);
      sortedCX = new Float64Array(n);
      sortedCY = new Float64Array(n);
    }
    let left = Infinity,
      top = Infinity,
      right = -Infinity,
      bottom = -Infinity;
    for (let i = 0; i < n; i++) {
      if (
        s.parent[i] >= 0 ||
        (bounds &&
          (x[i] < bounds.left - cell ||
            x[i] > bounds.right + cell ||
            y[i] < bounds.top - cell ||
            y[i] > bounds.bottom + cell))
      ) {
        cellKeys[i] = -1;
        continue;
      }
      cellKeys[i] = 0;
      const cx = Math.floor(x[i] / cell),
        cy = Math.floor(y[i] / cell);
      if (cx < left) left = cx;
      if (cx > right) right = cx;
      if (cy < top) top = cy;
      if (cy > bottom) bottom = cy;
    }
    if (left === Infinity) return;
    // One empty column on each side keeps neighbouring rows from wrapping.
    const columns = right - left + 3;
    const rows = bottom - top + 1;
    const dense = columns * rows <= Math.min(32 * n + 64, 1 << 22);
    let size = 1;
    if (dense) size = columns * rows;
    else while (size < n * 2) size <<= 1;
    const mask = size - 1;
    const key = (cx: number, cy: number) =>
      dense
        ? (cy - top) * columns + cx - left + 1
        : ((cx * 73856093) ^ (cy * 19349663)) & mask;
    if (cellStart.length < size + 2) cellStart = new Int32Array(size + 2);
    else cellStart.fill(0, 0, size + 2);
    for (let i = 0; i < n; i++) {
      if (cellKeys[i] < 0) continue;
      const h = key(Math.floor(x[i] / cell), Math.floor(y[i] / cell));
      cellKeys[i] = h;
      cellStart[h + 1]++;
    }
    for (let h = 1; h <= size; h++) cellStart[h] += cellStart[h - 1];
    cellStart[size + 1] = cellStart[size];
    // Filling from the end leaves cell h spanning cellStart[h + 1] to cellStart[h + 2].
    for (let i = n - 1; i >= 0; i--) {
      const h = cellKeys[i];
      if (h < 0) continue;
      const k = --cellStart[h + 1];
      cellIndex[k] = i;
      sortedX[k] = x[i];
      sortedY[k] = y[i];
      sortedR[k] = radius[i];
      sortedCX[k] = Math.floor(x[i] / cell);
      sortedCY[k] = Math.floor(y[i] / cell);
    }
    const pair = (i: number, k: number, skeletonGroup: number) => {
      let dx = sortedX[k] - x[i];
      let dy = sortedY[k] - y[i];
      const gap = radius[i] + sortedR[k] + pad;
      if (dx * dx + dy * dy >= gap * gap) return;
      const j = cellIndex[k];
      if (j === i) return;
      const both = !active || active[j];
      if (both && j < i) return;
      if (skeletonGroup >= 0 && skeletonGroup === s.group[j]) return;
      if (dx === 0 && dy === 0) {
        const angle = ((i + j) * GOLDEN) % (2 * Math.PI);
        dx = Math.cos(angle) * 1e-3;
        dy = Math.sin(angle) * 1e-3;
      }
      const d = Math.sqrt(dx * dx + dy * dy);
      const push = ((gap - d) / d) * 0.5;
      vx[i] -= dx * push;
      vy[i] -= dy * push;
      if (both) {
        vx[j] += dx * push;
        vy[j] += dy * push;
      }
    };
    // Visit only songs inside the collision bounds, in bucket order.
    const count = cellStart[size + 1];
    for (let o = 0; o < count; o++) {
      const i = cellIndex[o];
      if (active && !active[i]) continue;
      const ci = Math.floor(x[i] / cell),
        cj = Math.floor(y[i] / cell);
      const skeletonGroup = s.skeleton ? s.group[i] : -1;
      for (let oy = -1; oy <= 1; oy++) {
        const cy = cj + oy;
        if (dense) {
          if (cy < top || cy > bottom) continue;
          const row = key(ci, cy);
          for (let k = cellStart[row], end = cellStart[row + 3]; k < end; k++)
            pair(i, k, skeletonGroup);
          continue;
        }
        for (let ox = -1; ox <= 1; ox++) {
          const cx = ci + ox;
          const h = key(cx, cy);
          for (let k = cellStart[h + 1], end = cellStart[h + 2]; k < end; k++)
            if (sortedCX[k] === cx && sortedCY[k] === cy)
              pair(i, k, skeletonGroup);
        }
      }
    }
  }

  // Project facing songs onto a shared, bendable boundary along the contact normal.
  function pressBorders(s: State, firstPass: boolean) {
    const { x, y, vx, vy, radius, active, pinned, hold } = s;
    const ordered: Body[] = [];
    const moving = new Set<Body>();
    const corrected = new Set<Body>();
    let shared = false;
    let left = Infinity,
      right = -Infinity,
      top = Infinity,
      bottom = -Infinity;
    for (const body of s.bodies) {
      if (!body.members.length) continue;
      measureBody(s, body);
      if (active && !body.members.some((i) => active[i])) continue;
      moving.add(body);
      left = Math.min(left, body.x - body.rx - 8);
      right = Math.max(right, body.x + body.rx + 8);
      top = Math.min(top, body.y - body.ry - 8);
      bottom = Math.max(bottom, body.y + body.ry + 8);
    }
    // Keep sweep order for contacts but skip sleeping pairs outside the moving bounds.
    for (const body of s.bodies) {
      if (
        body.members.length &&
        body.x + body.rx >= left &&
        body.x - body.rx <= right &&
        body.y + body.ry >= top &&
        body.y - body.ry <= bottom
      )
        ordered.push(body);
    }
    ordered.sort((a, b) => a.x - a.rx - (b.x - b.rx));
    const margin = outlinePadding + 4;
    const fixed = (i: number) => pinned[i] || hold[i] || (active && !active[i]);
    for (let k = 0; k < ordered.length; k++) {
      const a = ordered[k];
      for (let j = k + 1; j < ordered.length; j++) {
        const b = ordered[j];
        if (b.x - a.x > a.rx + b.rx + 8) break;
        if (Math.abs(b.y - a.y) > a.ry + b.ry + 8) continue;
        if (!moving.has(a) && !moving.has(b)) continue;
        const dx = b.x - a.x,
          dy = b.y - a.y;
        const distance = Math.hypot(dx, dy);
        const nx = distance ? dx / distance : 1,
          ny = distance ? dy / distance : 0;
        // Sample each side in narrow strips, spreading pressure only to nearby strips.
        const step = 16;
        const strips = new Map<
          number,
          { left: number; right: number; fixedLeft: number; fixedRight: number }
        >();
        const lateral = (i: number) =>
          Math.round((ny * (x[i] - a.x) - nx * (y[i] - a.y)) / step);
        const along = (i: number) => nx * x[i] + ny * y[i];
        for (const body of [a, b]) {
          for (const i of body.members) {
            const u = along(i),
              v = lateral(i);
            const anchored = fixed(i);
            for (let d = -3; d <= 3; d++) {
              let strip = strips.get(v + d);
              if (!strip)
                strips.set(
                  v + d,
                  (strip = {
                    left: -Infinity,
                    right: Infinity,
                    fixedLeft: -Infinity,
                    fixedRight: Infinity,
                  }),
                );
              const reach = radius[i] + margin - 2 * d * d;
              if (body === a) {
                strip.left = Math.max(strip.left, u + reach);
                if (anchored)
                  strip.fixedLeft = Math.max(strip.fixedLeft, u + reach);
              } else {
                strip.right = Math.min(strip.right, u - reach);
                if (anchored)
                  strip.fixedRight = Math.min(strip.fixedRight, u - reach);
              }
            }
          }
        }
        let share = 0.5;
        if (drag && !drag.released && !a.fixed && !b.fixed) {
          if (a === drag.body) share = 0.75;
          if (b === drag.body) share = 0.25;
        }
        let pressure = 0;
        for (const body of [a, b]) {
          const sign = body === a ? 1 : -1;
          for (const i of body.members) {
            if (fixed(i)) continue;
            const strip = strips.get(lateral(i))!;
            if (strip.left <= strip.right) continue;
            const split = strip.right + (strip.left - strip.right) * share;
            const boundary =
              body === a
                ? Math.min(Math.max(split, strip.fixedLeft), strip.fixedRight)
                : Math.max(Math.min(split, strip.fixedRight), strip.fixedLeft);
            const depth = sign * (along(i) - boundary) + radius[i] + margin;
            if (depth <= 0) continue;
            pressure = Math.max(pressure, depth);
            const push = sign * depth;
            x[i] -= push * nx;
            y[i] -= push * ny;
            const speed = sign * (vx[i] * nx + vy[i] * ny);
            if (speed > 0) {
              vx[i] -= sign * speed * nx;
              vy[i] -= sign * speed * ny;
            }
          }
        }
        if (pressure > 0) {
          // Spread a local impact into the neighbouring mass instead of leaving a permanent dent.
          if (
            firstPass &&
            drag &&
            !drag.released &&
            (a === drag.body || b === drag.body)
          ) {
            const other = a === drag.body ? b : a;
            const sign = other === b ? 1 : -1;
            const impulse = Math.min(4, pressure * 0.55) * sign;
            // Hit the facing songs hardest; the shape springs carry the push through the rest.
            let face = Infinity;
            for (const i of other.members)
              face = Math.min(face, sign * along(i));
            const reach = Math.max(40, 0.35 * Math.max(other.rx, other.ry));
            if (!other.fixed)
              for (const i of other.members)
                if (!fixed(i)) {
                  const depth = sign * along(i) - face;
                  const share = 0.2 + 1.6 * Math.exp(-depth / reach);
                  vx[i] += nx * impulse * share;
                  vy[i] += ny * impulse * share;
                }
          }
          shared ||= corrected.has(a) || corrected.has(b);
          corrected.add(a);
          corrected.add(b);
        }
      }
    }
    return shared;
  }

  // Bound the grip along its travel ray so a jump cannot skip a pinned obstacle.
  function limitGrip(s: State, grip: ReturnType<typeof grab>) {
    const dx = grip.x - grip.body.tx,
      dy = grip.y - grip.body.ty;
    let distance = Math.hypot(dx, dy);
    if (!distance || !grip.anchors.length) return grip;
    const nx = dx / distance,
      ny = dy / distance;
    for (const i of grip.anchors) {
      const x = s.x[i] - grip.cx,
        y = s.y[i] - grip.cy;
      const ahead = x * nx + y * ny;
      if (ahead <= 0) continue;
      const side = x * ny - y * nx;
      const radius = Math.min(
        Math.hypot(x, y),
        s.radius[i] + 2 * outlinePadding + grip.extent * 0.55,
      );
      if (Math.abs(side) >= radius) continue;
      distance = Math.min(
        distance,
        Math.max(0, ahead - Math.sqrt(radius * radius - side * side)),
      );
    }
    return { x: grip.body.tx + nx * distance, y: grip.body.ty + ny * distance };
  }

  // Cache the spring subset until a drag wakes or releases a neighbour.
  let springMask: Uint8Array | undefined;
  let springLinks: number[] | undefined;
  let springs: number[] = [];
  function activeSprings(s: State, active: Uint8Array) {
    if (springMask !== active || springLinks !== s.localLinks) {
      springMask = active;
      springLinks = s.localLinks;
      springs.length = 0;
      for (const k of s.localLinks) {
        if (active[s.ls[k]] || active[s.lt[k]]) springs.push(k);
      }
    }
    return springs;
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
    const grip = s === (skeleton?.s ?? state) ? drag : undefined;
    const target =
      grip && (!grip.released || !grip.applied)
        ? limitGrip(s, grip)
        : undefined;
    if (grip && target) {
      grip.applied = true;
      const { body, cx, cy, extent } = grip;
      measureBody(s, body);
      const dx = target.x - body.tx + cx - body.x,
        dy = target.y - body.ty + cy - body.y;
      // Carry long overview drags through empty space; springs handle the last stretch.
      const slack = Math.min(52, Math.max(18, extent * 0.18));
      const distance = Math.hypot(dx, dy);
      if (distance > slack && !body.fixed && releaseTicks === 0) {
        for (const other of s.bodies) if (other !== body) measureBody(s, other);
        const travel = 1 - slack / distance;
        sweepBody(s, body, dx * travel, dy * travel, 8);
        // Advance the grip into contact in bounded steps; the border solver shares the pressure.
        const blockedX = dx * travel - body.dx,
          blockedY = dy * travel - body.dy;
        const carry = Math.min(
          1,
          CONTACT_STEP / (Math.hypot(blockedX, blockedY) || 1),
        );
        moveBody(body, blockedX * carry, blockedY * carry);
        for (const i of body.members) {
          x[i] += body.dx;
          y[i] += body.dy;
        }
        body.dx = body.dy = 0;
      }
      if (active) wakeContacts(s, active, body);
    }
    const links =
      active && interactive ? activeSprings(s, active) : s.localLinks;
    for (const k of links) {
      const a = ls[k];
      const b = lt[k];
      if (active && !active[a] && !active[b]) continue;
      if ((s.loose[a] || s.loose[b]) && s.group[a] !== s.group[b]) continue;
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
    const bounds = activeBounds(s);
    if (layout.repulsion) {
      const count = buildTree(s, bounds);
      const strength = -layout.repulsion * alpha;
      for (let k = 0; k < count; k++) {
        const i = slotIndex[k];
        if ((!active || active[i]) && !pinned[i] && !hold[i])
          charge(s, i, strength);
      }
    }
    collide(s, bounds);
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
    for (const body of s.bodies) {
      if (!body.members.length) continue;
      let cx = 0,
        cy = 0;
      for (const i of body.members) {
        cx += x[i];
        cy += y[i];
      }
      body.x = cx / body.members.length;
      body.y = cy / body.members.length;
    }
    const damping = grip ? 0.79 : 0.68;
    const recovery = grip?.released ? 1 - releaseTicks / RELEASE_TICKS : 1;
    const gravity = 0.035 * layout.gravity * s.gravityScale * alpha;
    for (let i = 0; i < n; i++) {
      if ((active && !active[i]) || pinned[i] || hold[i] || s.parent[i] >= 0) {
        vx[i] = 0;
        vy[i] = 0;
        continue;
      }
      // Negative indices would leave the arrays' fast path.
      const own = s.group[i],
        hood = s.neighborhood[i];
      const body = s.communities && own >= 0 ? s.bodies[own] : undefined;
      const district = hood >= 0 ? s.districts[hood] : undefined;
      const town = district ? 0.075 * alpha * layout.springStrength : 0;
      const g = body
        ? (district ? 0.018 : 0.05) * alpha * s.gravityScale
        : gravity;
      vx[i] += ((body?.x ?? 0) - x[i]) * g + ((district?.x ?? 0) - x[i]) * town;
      vy[i] += ((body?.y ?? 0) - y[i]) * g + ((district?.y ?? 0) - y[i]) * town;
      const tether = s.tether[i];
      if (tether >= 0) {
        const j = ls[tether] === i ? lt[tether] : ls[tether];
        // A lone song docks just outside its neighbour's community, or near the neighbour itself.
        const dock =
          s.communities && s.group[j] >= 0 ? s.bodies[s.group[j]] : undefined;
        const tx = dock?.x ?? x[j];
        const ty = dock?.y ?? y[j];
        const dx = tx - x[i];
        const dy = ty - y[i];
        const distance = Math.hypot(dx, dy);
        const rest = dock
          ? Math.min(
              ((dock.rx + gap(s) * 0.5) * distance) / (Math.abs(dx) || 1e-9),
              ((dock.ry + gap(s) * 0.5) * distance) / (Math.abs(dy) || 1e-9),
            ) + s.radius[i]
          : layout.localLength + layout.localSpread;
        const pull = (distance - rest) * alpha * (dock ? 0.06 : 0.04);
        if (pull > 0 && distance) {
          vx[i] += (dx * pull) / distance;
          vy[i] += (dy * pull) / distance;
        }
      }
      if (body && grip) {
        // Recover each outline around its moving centroid, not its original map position.
        const spring = (grip.released ? 0.14 : 0.05) * recovery;
        vx[i] += (body.x + grip.restX[i] - x[i]) * spring;
        vy[i] += (body.y + grip.restY[i] - y[i]) * spring;
      }
      if (grip && target && body === grip.body) {
        const pull = grip.pull[i];
        vx[i] += (target.x + grip.offsetX[i] - x[i]) * pull;
        vy[i] += (target.y + grip.offsetY[i] - y[i]) * pull;
      }
      // The grabbed community keeps more momentum so its corners swing and settle.
      const swing = grip && body === grip.body ? 0.86 : damping;
      vx[i] *= swing;
      vy[i] *= swing;
      if (body && interactive && draggedNode < 0) {
        // Keep both sides of a contact within one projection step.
        const speed = Math.hypot(vx[i], vy[i]);
        if (speed > CONTACT_STEP) {
          vx[i] *= CONTACT_STEP / speed;
          vy[i] *= CONTACT_STEP / speed;
        }
      }
      x[i] += vx[i];
      y[i] += vy[i];
    }
    if (grip && target && !grip.released) {
      // Each member trails its grip offset on a leash that lengthens towards the far corners.
      for (const i of grip.body.members) {
        if (pinned[i] || hold[i]) continue;
        const dx = x[i] - target.x - grip.offsetX[i],
          dy = y[i] - target.y - grip.offsetY[i];
        const distance = Math.hypot(dx, dy);
        const excess = Math.min(CONTACT_STEP, distance - grip.leash[i]);
        if (excess <= 0) continue;
        x[i] -= (dx / distance) * excess;
        y[i] -= (dy / distance) * excess;
      }
    }
    const spread = !grip || grip.released;
    if (s.bodies.length > 1 && draggedNode < 0 && (spread || s.docking)) {
      // Only awake communities move, but a docked one is measured against its host.
      const measured = new Set<Body>();
      for (const body of s.bodies) {
        if (!body.members.length) continue;
        if (active && !body.members.some((i) => active[i])) continue;
        for (const b of [body, s.bodies[body.dock]])
          if (b && !measured.has(b)) {
            measured.add(b);
            measureBody(s, b);
          }
      }
      if (spread) {
        repelBodies(s, alpha, true);
        if (!tidying) attractBodies(s, alpha);
        pushSongs(s);
      }
      holdDocks(s);
    }
    if (s.bodies.length > 1 && interactive && draggedNode < 0) {
      // A third community can push a shared edge back into its first contact.
      for (let pass = 0; pass < 4; pass++)
        if (!pressBorders(s, pass === 0)) break;
    }
    if (!s.skeleton) holdHairs(s, tidying ? (active ?? undefined) : undefined);
    s.dirty = true;
  }

  // Outline directions; a border is the farthest reach of a community along each.
  const SIDES = 16;
  const sideX = Float64Array.from({ length: SIDES }, (_, d) =>
    Math.cos((d / SIDES) * Math.PI * 2),
  );
  const sideY = Float64Array.from({ length: SIDES }, (_, d) =>
    Math.sin((d / SIDES) * Math.PI * 2),
  );
  const HAIR_CLEARANCE = 3;
  let borders = new Float64Array(0);
  let borderBox = new Float64Array(0);

  function measureBorders(s: State) {
    const count = s.bodies.length;
    if (borders.length < count * SIDES) {
      borders = new Float64Array(count * SIDES);
      borderBox = new Float64Array(count * 4);
    }
    borders.fill(-Infinity);
    for (let g = 0; g < count; g++) {
      let left = Infinity,
        right = -Infinity,
        top = Infinity,
        bottom = -Infinity;
      for (const i of s.bodies[g].members) {
        const x = s.x[i],
          y = s.y[i],
          r = s.radius[i];
        left = Math.min(left, x - r);
        right = Math.max(right, x + r);
        top = Math.min(top, y - r);
        bottom = Math.max(bottom, y + r);
        for (let d = 0; d < SIDES; d++) {
          // Outlines wrap the square around each song.
          const reach =
            x * sideX[d] +
            y * sideY[d] +
            r * (Math.abs(sideX[d]) + Math.abs(sideY[d])) +
            outlinePadding;
          if (reach > borders[g * SIDES + d]) borders[g * SIDES + d] = reach;
        }
      }
      borderBox[g * 4] = left - outlinePadding;
      borderBox[g * 4 + 1] = right + outlinePadding;
      borderBox[g * 4 + 2] = top - outlinePadding;
      borderBox[g * 4 + 3] = bottom + outlinePadding;
    }
  }

  // Distance past the border along side `d`; negative inside it.
  const beyond = (g: number, d: number, x: number, y: number) =>
    x * sideX[d] + y * sideY[d] - borders[g * SIDES + d];

  function nearestSide(g: number, x: number, y: number) {
    let best = 0;
    for (let d = 1; d < SIDES; d++)
      if (beyond(g, d, x, y) > beyond(g, best, x, y)) best = d;
    return best;
  }

  // The support polygon encloses the drawn outline, even where clipping bends it inwards.
  function keepOut(s: State, i: number) {
    const clearance = s.radius[i] + HAIR_CLEARANCE;
    const depth = (g: number) => {
      const b = g * 4;
      if (
        s.x[i] <= borderBox[b] - clearance ||
        s.x[i] >= borderBox[b + 1] + clearance ||
        s.y[i] <= borderBox[b + 2] - clearance ||
        s.y[i] >= borderBox[b + 3] + clearance
      )
        return 0;
      return (
        clearance - beyond(g, nearestSide(g, s.x[i], s.y[i]), s.x[i], s.y[i])
      );
    };
    const host = s.host[i];
    for (let g = 0; g < s.bodies.length; g++) {
      const push = depth(g);
      if (push <= 1e-6) continue;
      const side = nearestSide(g, s.x[i], s.y[i]);
      s.x[i] += sideX[side] * push;
      s.y[i] += sideY[side] * push;
      // A projection may enter an earlier outline. Escape the union along a cardinal ray.
      let previous = 0;
      while (previous < g && depth(previous) <= 1e-6) previous++;
      if (previous < g) {
        const d = nearestSide(host >= 0 ? host : g, s.x[i], s.y[i]);
        const horizontal = Math.abs(sideX[d]) >= Math.abs(sideY[d]);
        const sign = Math.sign(horizontal ? sideX[d] : sideY[d]);
        const cross = horizontal ? s.y[i] : s.x[i];
        const axis = horizontal ? s.x : s.y;
        let at = axis[i] * sign;
        const spans: [number, number][] = [];
        for (let k = 0; k < s.bodies.length; k++) {
          const b = k * 4;
          const across = b + (horizontal ? 2 : 0);
          if (
            cross <= borderBox[across] - clearance ||
            cross >= borderBox[across + 1] + clearance
          )
            continue;
          const along = b + (horizontal ? 0 : 2);
          const start =
            borderBox[along + (sign < 0 ? 1 : 0)] * sign - clearance;
          const end = borderBox[along + (sign < 0 ? 0 : 1)] * sign + clearance;
          if (end > at) spans.push([start, end]);
        }
        spans.sort((a, b) => a[0] - b[0]);
        for (const [start, end] of spans) {
          if (start >= at) break;
          at = Math.max(at, end);
        }
        axis[i] = at * sign;
        return;
      }
    }
  }

  function constrainHairs(s: State) {
    if (!s.hairs.length) return;
    measureBorders(s);
    for (const i of s.hairs) if (!s.pinned[i] && !s.hold[i]) keepOut(s, i);
  }

  // Where a hair is drawn to: outside the border nearest its match, or outward from the hair before it.
  function hairTarget(s: State, i: number, walk: boolean) {
    const j = s.parent[i],
      host = s.host[i];
    const px = s.x[j],
      py = s.y[j];
    const length =
      s.radius[i] + s.layout.nodeSpacing * (0.3 + 0.7 * s.slack[i]);
    if (host < 0) {
      const dx = s.x[i] - px,
        dy = s.y[i] - py;
      const distance = Math.hypot(dx, dy);
      const reach = length + s.radius[j];
      const angle = i * GOLDEN;
      return {
        x: px + (distance ? dx / distance : Math.cos(angle)) * reach,
        y: py + (distance ? dy / distance : Math.sin(angle)) * reach,
      };
    }
    if (s.group[j] < 0) {
      const d = (s.side[i] = nearestSide(host, px, py));
      const reach = length + s.radius[j];
      return { x: px + sideX[d] * reach, y: py + sideY[d] * reach };
    }
    // Keep the current side unless another is clearly nearer, so hairs don't swap sides as songs shift.
    let d = nearestSide(host, px, py);
    const old = s.side[i];
    if (old >= 0 && beyond(host, d, px, py) - beyond(host, old, px, py) < 24)
      d = old;
    s.side[i] = d;
    if (walk) {
      // Walk around the border instead of pressing against its far side.
      const at = nearestSide(host, s.x[i], s.y[i]);
      const turn = ((d - at + SIDES * 1.5) % SIDES) - SIDES / 2;
      if (Math.abs(turn) > 2) {
        const next = (at + Math.sign(turn) * 2 + SIDES) % SIDES;
        const b = host * 4;
        const cx = (borderBox[b] + borderBox[b + 1]) / 2,
          cy = (borderBox[b + 2] + borderBox[b + 3]) / 2;
        const reach = length - beyond(host, next, cx, cy);
        return { x: cx + sideX[next] * reach, y: cy + sideY[next] * reach };
      }
    }
    const reach = length - beyond(host, d, px, py);
    return { x: px + sideX[d] * reach, y: py + sideY[d] * reach };
  }

  // Similarity draws each hair in, its community and the other hairs hold it off.
  function holdHairs(s: State, only?: Uint8Array) {
    if (!s.hairs.length) return;
    measureBorders(s);
    const { x, y, radius } = s;
    const free = (i: number) =>
      !s.pinned[i] && !s.hold[i] && (!only || only[i] === 1);
    const fromX = Float64Array.from(s.hairs, (i) => x[i]);
    const fromY = Float64Array.from(s.hairs, (i) => y[i]);
    for (const i of s.hairs) {
      if (!free(i)) continue;
      const target = hairTarget(s, i, true);
      const dx = target.x - x[i],
        dy = target.y - y[i];
      const distance = Math.hypot(dx, dy);
      // Far hairs catch up in larger steps than near ones.
      const step = Math.min(
        distance * 0.2,
        CONTACT_STEP + Math.max(0, distance - 120) * 0.2,
      );
      if (distance < 0.05) continue;
      x[i] += (dx / distance) * step;
      y[i] += (dy / distance) * step;
    }
    const spacing = s.layout.nodeSpacing * 0.6;
    let widest = 0;
    for (const i of s.hairs) widest = Math.max(widest, radius[i]);
    const cell = 2 * widest + spacing || 1;
    const buckets = new Map<number, number[]>();
    const hashCell = (x: number, y: number) => (x * 73856093) ^ (y * 19349663);
    for (const a of s.hairs) {
      const cx = Math.floor(x[a] / cell);
      const cy = Math.floor(y[a] / cell);
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const near = buckets.get(hashCell(cx + ox, cy + oy));
          if (!near) continue;
          for (const b of near) {
            let dx = x[b] - x[a],
              dy = y[b] - y[a];
            const apart = radius[a] + radius[b] + spacing;
            if (dx * dx + dy * dy >= apart * apart) continue;
            if (!dx && !dy) {
              const angle = (a + b) * GOLDEN;
              dx = Math.cos(angle) * 1e-3;
              dy = Math.sin(angle) * 1e-3;
            }
            const distance = Math.hypot(dx, dy);
            const push = ((apart - distance) / distance) * 0.5;
            if (free(a)) ((x[a] -= dx * push), (y[a] -= dy * push));
            if (free(b)) ((x[b] += dx * push), (y[b] += dy * push));
          }
        }
      }
      const key = hashCell(cx, cy);
      const near = buckets.get(key);
      if (!near) buckets.set(key, [a]);
      // Sample crowded cells rather than comparing every pair in a stack.
      else if (near.length < 8) near.push(a);
      else near[a % near.length] = a;
    }
    s.hairs.forEach((i, k) => {
      if (!free(i)) return;
      keepOut(s, i);
      if (s.active && (x[i] !== fromX[k] || y[i] !== fromY[k])) s.active[i] = 1;
    });
    s.dirty = true;
  }

  // Puts hairs straight where they belong; with `strays`, only those far off or inside a border.
  function placeHairs(s: State, strays = false, only?: Uint8Array) {
    if (!s.hairs.length) return;
    measureBorders(s);
    // Crowded hairs fan out this far on their own.
    const far = 160 + s.layout.nodeSpacing * 1.5 * Math.sqrt(s.hairs.length);
    const moved = new Uint8Array(s.n);
    for (const i of s.hairs) {
      if (s.pinned[i] || s.hold[i] || (only && !only[i])) continue;
      const host = s.host[i];
      s.side[i] = strays && host >= 0 ? nearestSide(host, s.x[i], s.y[i]) : -1;
      const target = hairTarget(s, i, false);
      if (strays) {
        const x = s.x[i],
          y = s.y[i];
        const near = Math.hypot(target.x - x, target.y - y) < far;
        keepOut(s, i);
        // Saved positions are rounded.
        if (near && Math.hypot(s.x[i] - x, s.y[i] - y) < 1) {
          s.x[i] = x;
          s.y[i] = y;
          continue;
        }
      }
      s.x[i] = target.x;
      s.y[i] = target.y;
      moved[i] = 1;
    }
    if (moved.includes(1)) {
      holdHairs(s, moved);
      s.alpha = Math.max(s.alpha, 0.3);
    }
  }

  // Seed the disconnected islands used when community layout is disabled.
  function* layoutCentres(
    members: Float64Array,
    affinity: Map<number, number>,
    groups: number,
    layout: MeshLayout,
    start?: { cx: Float64Array; cy: Float64Array },
    decay = 0.035,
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
      cx[g] = start ? start.cx[g] : Math.cos(g * GOLDEN) * spiral;
      cy[g] = start ? start.cy[g] : Math.sin(g * GOLDEN) * spiral;
    }
    const occupied = [...members.keys()].filter((g) => members[g]);
    // A warm start only corrects the estimated sizes.
    let alpha = start ? 0.3 : 1;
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
      alpha -= alpha * decay;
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
  // True when communities relate differently than when they were last grouped.
  let regrouped = false;
  const gap = (s: State) => Math.max(12, s.layout.communityGap);

  function buildBodies(s: State) {
    s.bodies = Array.from({ length: s.communities ? groupCount : 0 }, () => ({
      members: [],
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
      dock: -1,
      lean: -1,
      similar: -1,
    }));
    s.group.forEach((g, i) => s.bodies[g]?.members.push(i));
    s.bundles = [];
    if (!s.bodies.length) return;
    const groups = s.bodies.length;
    const affinity = groupAffinity(s, s.group, groups);
    const { relations } = s;
    relations?.linkStrength.forEach((strength, k) => {
      const a = relations.linkA[k],
        b = relations.linkB[k];
      const key = Math.min(a, b) * groups + Math.max(a, b);
      affinity.set(key, Math.max(affinity.get(key) ?? 0, strength));
    });
    const region = (g: number) => relations?.region[g] ?? -1;
    const apart = (a: number, b: number) =>
      region(a) >= 0 && region(b) >= 0 && region(a) !== region(b);
    const best = new Float64Array(groups);
    const next = new Float64Array(groups);
    for (const [key, strength] of affinity) {
      const a = Math.floor(key / groups),
        b = key % groups;
      for (const [from, to] of [
        [a, b],
        [b, a],
      ]) {
        const body = s.bodies[from];
        if (!small(body) || small(s.bodies[to])) continue;
        // A small community stays in its own region when a larger one there is similar at all.
        const fit = strength + (apart(from, to) ? 0 : 1);
        if (fit > best[from]) {
          next[from] = best[from];
          body.lean = body.dock;
          best[from] = fit;
          body.dock = to;
        } else if (fit > next[from]) {
          next[from] = fit;
          body.lean = to;
        }
      }
    }
    for (const body of s.bodies) body.similar = body.dock;
    measureBodies(s);
    dockStrays(s);
    // Docked communities are placed beside their dock, so no link pulls them or weighs down their dock.
    for (const [key, strength] of affinity) {
      // Regions keep their distance, so their communities only draw together within one.
      if (apart(Math.floor(key / groups), key % groups)) continue;
      const a = s.bodies[Math.floor(key / groups)],
        b = s.bodies[key % groups];
      if (!strength || a.dock >= 0 || b.dock >= 0) continue;
      a.weight += strength;
      b.weight += strength;
      s.bundles.push({ a, b, strength });
    }
    s.docking = s.bodies.some((body) => body.dock >= 0);
  }

  const small = (body: Body) =>
    body.members.length > 0 && body.members.length <= DOCKED_MEMBERS;

  // Small communities without a link to a larger one dock beside the nearest.
  function dockStrays(s: State) {
    const hosts = [...s.bodies.keys()].filter(
      (g) => s.bodies[g].members.length && !small(s.bodies[g]),
    );
    for (const body of s.bodies) {
      if (!small(body) || body.dock >= 0) continue;
      let nearest = -1;
      let distance = Infinity;
      for (const g of hosts) {
        const host = s.bodies[g];
        const d = Math.hypot(host.x - body.x, host.y - body.y);
        if (d < distance) ((distance = d), (nearest = g));
      }
      body.dock = nearest;
    }
  }

  // Small communities dock beside the larger one whose outline they sit within the community gap of, or stay free where they are.
  function dockByPosition(s: State, bodies: Body[]) {
    measureBodies(s);
    const hosts = [...s.bodies.keys()].filter(
      (g) => s.bodies[g].members.length && !small(s.bodies[g]),
    );
    for (const body of bodies) {
      if (!small(body)) continue;
      let nearest = -1;
      let closest = gap(s);
      for (const g of hosts) {
        const host = s.bodies[g];
        const dx = body.x - host.x,
          dy = body.y - host.y;
        const distance = Math.hypot(dx, dy) || 1e-3;
        const surface =
          distance -
          dockDistance(s, host, body, dx / distance, dy / distance) +
          dockGap(s);
        if (surface < closest) ((closest = surface), (nearest = g));
      }
      body.dock = nearest;
    }
    s.docking = s.bodies.some((body) => body.dock >= 0);
    loosen(s);
  }

  function loosen(s: State) {
    s.loose.fill(0);
    for (const body of s.bodies)
      if (small(body) && body.dock < 0)
        for (const i of body.members) s.loose[i] = 1;
  }

  // A dropped small community docks where it landed, in the full graph and the skeleton standing in for it.
  function dropped(g: number) {
    const body = state.bodies[g];
    if (!body) return;
    dockByPosition(state, [body]);
    if (skeleton) {
      skeleton.s.bodies[g].dock = body.dock;
      skeleton.s.docking ||= body.dock >= 0;
      loosen(skeleton.s);
    }
  }

  function measureBodies(s: State) {
    for (const body of s.bodies) measureBody(s, body);
  }

  function measureBody(s: State, body: Body, xs = s.x, ys = s.y) {
    let left = Infinity,
      top = Infinity,
      right = -Infinity,
      bottom = -Infinity;
    body.fixed = false;
    for (const i of body.members) {
      const r = s.radius[i] + outlinePadding;
      const x = xs[i],
        y = ys[i];
      left = Math.min(left, x - r);
      right = Math.max(right, x + r);
      top = Math.min(top, y - r);
      bottom = Math.max(bottom, y + r);
      body.fixed ||= !!(s.pinned[i] || s.hold[i]);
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
    for (const i of s.hairs) {
      const host = s.bodies[s.host[i]];
      if (!host || s.pinned[i] || s.hold[i]) continue;
      s.x[i] += host.dx;
      s.y[i] += host.dy;
    }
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

  // Communities push each other apart like large nodes, the lighter one moving more.
  function repelBodies(s: State, alpha: number, live = false) {
    const charge = (s.layout.repulsion / 95) * alpha;
    if (!(charge > 0) || s.bodies.length < 2) return;
    const ordered = s.bodies.filter(
      (body) => body.members.length && body.dock < 0 && awake(s, body),
    );
    if (ordered.length < 2) return;
    const repelPair = (a: Body, b: Body) => {
      if (a.fixed && b.fixed) return;
      const range =
        gap(s) * 1.25 +
        0.15 * Math.min(Math.max(a.rx, a.ry), Math.max(b.rx, b.ry));
      const x = b.x - a.x,
        y = b.y - a.y;
      const sx = Math.abs(x) - a.rx - b.rx;
      const sy = Math.abs(y) - a.ry - b.ry;
      const surface = Math.hypot(Math.max(0, sx), Math.max(0, sy));
      if (surface >= range) return;
      const length = Math.hypot(x, y);
      const dx = length ? x / length : 1,
        dy = length ? y / length : 0;
      const force = (live ? 0.05 : 0.12) * charge * (range - surface);
      const total = a.members.length + b.members.length;
      const shareA = a.fixed ? 0 : b.fixed ? 1 : b.members.length / total;
      a.fx -= dx * force * shareA;
      a.fy -= dy * force * shareA;
      b.fx += dx * force * (1 - shareA);
      b.fy += dy * force * (1 - shareA);
    };
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity,
      extent = 0;
    for (const { x, y, rx, ry } of ordered) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      extent = Math.max(extent, rx, ry);
    }
    // Sweep along the longer axis to avoid checking every pair in a vertical stack.
    const vertical = maxY - minY > maxX - minX;
    const start = (body: Body) =>
      vertical ? body.y - body.ry : body.x - body.rx;
    // The widest range of any pair bounds the sweep.
    const reach = gap(s) * 1.25 + 0.15 * extent;
    ordered.sort((a, b) => start(a) - start(b));
    for (let i = 0; i < ordered.length; i++) {
      const a = ordered[i];
      const end = (vertical ? a.y + a.ry : a.x + a.rx) + reach;
      for (let j = i + 1; j < ordered.length && start(ordered[j]) < end; j++)
        repelPair(a, ordered[j]);
    }
  }

  // Pushing a community that is only partly awake would tear those songs out of it.
  const awake = (s: State, body: Body) =>
    !s.active ||
    (tidying
      ? body.members.every((i) => s.active![i])
      : body.members.some((i) => s.active![i]));

  // Passes the forces between communities on to their songs while the map moves.
  function pushSongs(s: State) {
    for (const body of s.bodies) {
      if (!body.fx && !body.fy) continue;
      if (awake(s, body))
        for (const i of body.members) {
          if (s.pinned[i] || s.hold[i]) continue;
          s.vx[i] += body.fx;
          s.vy[i] += body.fy;
        }
      body.fx = body.fy = 0;
    }
  }

  function attractBodies(s: State, alpha: number) {
    const pull =
      Math.min(0.06, s.layout.communityStrength * s.layout.bridgeStrength * 2) *
      alpha;
    const spacing = gap(s) + Math.max(20, s.layout.bridgeLength * 0.25);
    for (const { a, b, strength } of s.bundles) {
      if (!pull) break;
      // A sleeping community isn't measured.
      if (s.active && !(awake(s, a) && awake(s, b))) continue;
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
      if (!a.fixed) {
        a.fx += (dx * force) / Math.max(1, a.weight);
        a.fy += (dy * force) / Math.max(1, a.weight);
      }
      if (!b.fixed) {
        b.fx -= (dx * force) / Math.max(1, b.weight);
        b.fy -= (dy * force) / Math.max(1, b.weight);
      }
    }
  }

  const dockGap = (s: State) => Math.max(8, gap(s) * 0.2);

  // Centre distance at which `body` sits a small gap outside `host` along the unit direction (ux, uy).
  function dockDistance(
    s: State,
    host: Body,
    body: Body,
    ux: number,
    uy: number,
  ) {
    const reach = ({ rx, ry }: Body) =>
      (rx * ry) / (Math.hypot(ry * ux, rx * uy) || 1);
    return reach(host) + reach(body) + dockGap(s);
  }

  // Spreads each host's docked communities around its outline, leaning towards their next most similar community.
  function placeDocked(s: State) {
    const hosts = new Map<number, Body[]>();
    let cx = 0,
      cy = 0,
      count = 0;
    for (const body of s.bodies) {
      if (!body.members.length) continue;
      if (body.dock >= 0) {
        if (!body.fixed && !s.bodies[body.dock].fixed) {
          const list = hosts.get(body.dock);
          if (list) list.push(body);
          else hosts.set(body.dock, [body]);
        }
      } else {
        cx += body.x;
        cy += body.y;
        count++;
      }
    }
    cx /= count || 1;
    cy /= count || 1;
    for (const [g, list] of hosts) {
      const host = s.bodies[g];
      const angle = new Map<Body, number>();
      for (const body of list) {
        const lean = body.lean >= 0 ? s.bodies[body.lean] : undefined;
        const tx = lean ? lean.x - host.x : host.x - cx;
        const ty = lean ? lean.y - host.y : host.y - cy;
        const jitter =
          ((hash(`dock:${body.members[0]}`) % 101) / 100 - 0.5) * 0.6;
        angle.set(body, Math.atan2(ty, tx) + jitter);
      }
      list.sort((a, b) => angle.get(a)! - angle.get(b)!);
      const radius = (host.rx + host.ry) / 2 + dockGap(s);
      let ring = 0,
        last = -Infinity,
        first = 0;
      for (const body of list) {
        const size = 2 * Math.max(body.rx, body.ry) + 4;
        const step = size / (radius + ring * size);
        let a = Math.max(angle.get(body)!, last + step);
        if (last === -Infinity) first = a;
        // A full ring continues one body further out.
        if (a - first > Math.PI * 2 - step) {
          ring++;
          a = angle.get(body)!;
          first = a;
        }
        last = a;
        const ux = Math.cos(a),
          uy = Math.sin(a);
        const d = dockDistance(s, host, body, ux, uy) + ring * size;
        moveBody(body, host.x + ux * d - body.x, host.y + uy * d - body.y);
      }
    }
  }

  // Keeps each docked community a small gap outside its host's outline.
  function holdDocks(s: State) {
    for (const body of s.bodies) {
      if (body.dock < 0 || !body.members.length) continue;
      if (
        s.active &&
        !(tidying
          ? body.members.every((i) => s.active![i])
          : body.members.some((i) => s.active![i]))
      )
        continue;
      const host = s.bodies[body.dock];
      if (!host.members.length || body.fixed) continue;
      // The held community follows the pointer; it docks again once released.
      if (body === drag?.body && !drag.released) continue;
      const dx = body.x - host.x,
        dy = body.y - host.y;
      const distance = Math.hypot(dx, dy) || 1e-3;
      const ux = dx / distance,
        uy = dy / distance;
      const want = dockDistance(s, host, body, ux, uy);
      const shift = Math.max(
        -CONTACT_STEP,
        Math.min(CONTACT_STEP, (distance - want) * 0.25),
      );
      if (Math.abs(shift) < 0.05) continue;
      for (const i of body.members) {
        s.x[i] -= ux * shift;
        s.y[i] -= uy * shift;
        // Drop the velocity that would carry it back across the target distance.
        const along = s.vx[i] * ux + s.vy[i] * uy;
        if (along * shift > 0) {
          s.vx[i] -= ux * along;
          s.vy[i] -= uy * along;
        }
      }
      measureBody(s, body);
    }
  }

  function applyBodyForces(s: State) {
    for (const body of s.bodies) {
      moveBody(body, body.fx, body.fy);
      body.fx = body.fy = 0;
    }
  }

  // Sweep to the first blocker, then slide along its face.
  function sweepBody(
    s: State,
    body: Body,
    dx: number,
    dy: number,
    pad: number,
  ) {
    for (let pass = 0; pass < 2; pass++) {
      let travel = 1;
      let horizontal = false;
      for (const other of s.bodies) {
        if (other === body || !other.members.length) continue;
        const x = other.x - body.x,
          y = other.y - body.y;
        const rx = body.rx + other.rx + pad,
          ry = body.ry + other.ry + pad;
        if ((!dx && Math.abs(x) >= rx) || (!dy && Math.abs(y) >= ry)) continue;
        const tx = dx ? x / dx : 0,
          ty = dy ? y / dy : 0;
        const wx = dx ? rx / Math.abs(dx) : Infinity,
          wy = dy ? ry / Math.abs(dy) : Infinity;
        const enterX = tx - wx,
          enterY = ty - wy;
        const enter = Math.max(enterX, enterY);
        const exit = Math.min(tx + wx, ty + wy);
        if (enter >= exit || enter >= travel) continue;
        if (enter < 0) {
          if (exit <= 0) continue;
          const nearX = rx - Math.abs(x) <= ry - Math.abs(y);
          if ((nearX ? dx * x : dy * y) <= 0) continue;
          horizontal = nearX;
        } else horizontal = enterX >= enterY;
        travel = Math.max(0, enter);
      }
      moveBody(body, dx * travel, dy * travel);
      if (travel === 1 || !dx || !dy) break;
      dx = horizontal ? 0 : dx * (1 - travel);
      dy = horizontal ? dy * (1 - travel) : 0;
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

  // A group laid out on its own, as plain arrays so a helper worker can solve it as well.
  type PartJob = {
    layout: MeshLayout;
    communities: boolean;
    x: Float64Array;
    y: Float64Array;
    radius: Float64Array;
    neighborhood: Int32Array;
    districts: number[][];
    ls: Int32Array;
    lt: Int32Array;
    lsim: Float64Array;
    lrank: Float64Array;
    lback: Uint8Array;
    priority: Uint8Array;
  };

  function* solvePart(job: PartJob): Generator<void, PartJob> {
    const part = createState(job.x.length, job.layout);
    Object.assign(part, {
      communities: job.communities,
      gravityScale: 0.05 / 0.035,
      x: job.x,
      y: job.y,
      radius: job.radius,
      neighborhood: job.neighborhood,
      districts: job.districts.map((members) => ({ members, x: 0, y: 0 })),
      ls: job.ls,
      lt: job.lt,
      lsim: job.lsim,
      lrank: job.lrank,
      lback: job.lback,
      priority: job.priority,
    });
    prepare(part);
    part.alpha = 1;
    let start = now();
    for (
      let t = 0;
      (!job.communities || t < 100) && part.alpha >= ALPHA_MIN;
      t++
    ) {
      tick(part);
      part.alpha *= 0.95;
      if (now() - start >= 4) {
        yield;
        start = now();
      }
    }
    return job;
  }

  type Helper = { port: MessagePort; busy: number };
  const HELPER_TIMEOUT_MS = 5000;
  // Enough queued groups that a helper keeps working while this worker is busy between messages.
  const HELPER_QUEUE = 4;
  let helpers: Helper[] = [];
  let placements = 0;
  // Groups helpers have finished for a placement, with no positions when they failed.
  const solved = new Map<
    number,
    { epoch: number; x?: Float64Array; y?: Float64Array }
  >();

  // Placement yields to stay responsive; yielding true shows the current positions and waits a frame.
  // "idle" waits briefly for helpers without spinning.
  type Placement = Generator<boolean | "idle" | void, void>;
  const GLIDE_FRAMES = 10;
  let revealQueue: number[] = [];

  // Queues `list` to appear nearest its centre first; `local` indexes each one's position in `xs` and `ys`.
  function reveal(
    xs: ArrayLike<number>,
    ys: ArrayLike<number>,
    list: number[],
    local = list,
  ) {
    const order = list.map((_, k) => k);
    let cx = 0,
      cy = 0;
    for (const k of order) {
      cx += xs[local[k]];
      cy += ys[local[k]];
    }
    cx /= list.length || 1;
    cy /= list.length || 1;
    const distance = Float64Array.from(order, (k) =>
      Math.hypot(xs[local[k]] - cx, ys[local[k]] - cy),
    );
    order.sort((a, b) => distance[a] - distance[b]);
    for (const k of order) revealQueue.push(list[k]);
  }

  // Places circles so that linked ones end up side by side. They slide through each other before growing
  // to full size, so where they start doesn't matter; a given start is only corrected.
  function* packCircles(
    r: number[],
    links: { a: number; b: number; strength: number }[],
    space: number,
    start?: { x: Float64Array; y: Float64Array },
  ): Generator<void, { x: Float64Array; y: Float64Array }> {
    const n = r.length;
    const x = start?.x ?? new Float64Array(n),
      y = start?.y ?? new Float64Array(n);
    if (n < 2) return { x: x.fill(0), y: y.fill(0) };
    const size = Math.sqrt(
      r.reduce((sum, value) => sum + (value + space / 2) ** 2, 0) / n,
    );
    if (!start)
      for (let i = 0; i < n; i++) {
        x[i] = Math.cos(i * GOLDEN) * size * 1.75 * Math.sqrt(i + 0.5);
        y[i] = Math.sin(i * GOLDEN) * size * 1.75 * Math.sqrt(i + 0.5);
      }
    const weight = new Float64Array(n);
    for (const { a, b, strength } of links) {
      weight[a] += strength;
      weight[b] += strength;
    }
    const dx = new Float64Array(n),
      dy = new Float64Array(n);
    // Every step compares all pairs, so thousands of circles get fewer steps.
    const steps = Math.round(
      Math.max(60, Math.min(start ? 90 : 300, 8e7 / (n * n))),
    );
    let began = now();
    for (let t = 0; t < steps; t++) {
      const progress = t / steps;
      const alpha = (1 - progress) * (start ? 0.3 : 1);
      // Without links any order will do, so the circles only close up.
      const grown =
        start || !links.length
          ? 1
          : Math.min(1, Math.max(0, progress - 0.25) / 0.4);
      dx.fill(0);
      dy.fill(0);
      for (const { a, b, strength } of links) {
        const ex = x[b] - x[a],
          ey = y[b] - y[a];
        const d = Math.hypot(ex, ey) || 1e-3;
        const excess = d - (r[a] + r[b] + space) * (1.3 - 0.3 * strength);
        if (excess <= 0) continue;
        const f = (excess / d) * strength * alpha * 0.45;
        dx[a] += (ex * f) / weight[a];
        dy[a] += (ey * f) / weight[a];
        dx[b] -= (ex * f) / weight[b];
        dy[b] -= (ey * f) / weight[b];
      }
      const spread = (1 - grown) * alpha * size * size * 0.35;
      for (let a = 0; a < n; a++)
        for (let b = a + 1; b < n; b++) {
          let ex = x[b] - x[a];
          const ey = y[b] - y[a];
          if (!ex && !ey) ex = 1e-3;
          const d2 = ex * ex + ey * ey;
          const reach = (r[a] + r[b] + space) * grown;
          const overlap = d2 < reach * reach;
          if (!spread && !overlap) continue;
          const d = Math.sqrt(d2);
          let f = spread / Math.max(d2, size * size * 0.05);
          if (overlap) f += ((reach - d) / d) * 0.8;
          // The smaller circle gives way.
          const share = (r[b] * r[b]) / (r[a] * r[a] + r[b] * r[b] || 1);
          dx[a] -= ex * f * share;
          dy[a] -= ey * f * share;
          dx[b] += ex * f * (1 - share);
          dy[b] += ey * f * (1 - share);
        }
      for (let i = 0; i < n; i++) {
        const length = Math.hypot(dx[i], dy[i]);
        const limit = length > size ? size / length : 1;
        // A steady pull to the middle keeps the group round and dense; only the last steps let it settle.
        const away = Math.hypot(x[i], y[i]) || 1;
        const inward =
          Math.min(0.06 * away, size * 0.15) * Math.min(1, (1 - progress) * 5);
        x[i] += dx[i] * limit - (x[i] / away) * inward;
        y[i] += dy[i] * limit - (y[i] / away) * inward;
      }
      if (now() - began >= 4) {
        yield;
        began = now();
      }
    }
    // Centre on the area, which the caller's enclosing circle is measured from.
    let sx = 0,
      sy = 0,
      area = 0;
    for (let i = 0; i < n; i++) {
      sx += x[i] * r[i] * r[i];
      sy += y[i] * r[i] * r[i];
      area += r[i] * r[i];
    }
    for (let i = 0; i < n; i++) {
      x[i] -= sx / (area || 1);
      y[i] -= sy / (area || 1);
    }
    return { x, y };
  }

  // Regions are rarely round, so moves each one whole towards the middle until its communities are
  // `space` away from the next region's.
  function* closeRegions(
    at: { x: Float64Array; y: Float64Array },
    parts: { x: Float64Array; y: Float64Array }[],
    sizes: number[][],
    reach: number[],
    space: number,
  ) {
    const n = reach.length;
    const mass = sizes.map((list) => list.reduce((sum, r) => sum + r * r, 0));
    const step = Math.max(...reach) * 0.05;
    const steps = 160;
    let began = now();
    for (let t = 0; t < steps; t++) {
      // The last third only separates.
      const pull = step * Math.min(1, (0.7 - t / steps) * 3);
      for (let k = 0; k < n && pull > 0; k++) {
        const away = Math.hypot(at.x[k], at.y[k]) || 1;
        const move = Math.min(away * 0.1, pull) / away;
        at.x[k] -= at.x[k] * move;
        at.y[k] -= at.y[k] * move;
      }
      for (let a = 0; a < n; a++)
        for (let b = a + 1; b < n; b++) {
          const ox = at.x[b] - at.x[a],
            oy = at.y[b] - at.y[a];
          if (Math.hypot(ox, oy) >= reach[a] + reach[b] + space) continue;
          let deepest = 0,
            ux = 0,
            uy = 0;
          for (let i = 0; i < sizes[a].length; i++) {
            const ax = ox - parts[a].x[i],
              ay = oy - parts[a].y[i];
            const near = reach[b] + sizes[a][i] + space;
            if (ax * ax + ay * ay >= near * near) continue;
            for (let j = 0; j < sizes[b].length; j++) {
              const dx = ax + parts[b].x[j],
                dy = ay + parts[b].y[j];
              const d = Math.hypot(dx, dy) || 1e-3;
              const overlap = sizes[a][i] + sizes[b][j] + space - d;
              if (overlap <= deepest) continue;
              deepest = overlap;
              ux = dx / d;
              uy = dy / d;
            }
          }
          if (!deepest) continue;
          const share = mass[b] / (mass[a] + mass[b] || 1);
          at.x[a] -= ux * deepest * share;
          at.y[a] -= uy * deepest * share;
          at.x[b] += ux * deepest * (1 - share);
          at.y[b] += uy * deepest * (1 - share);
        }
      if (now() - began >= 4) {
        yield;
        began = now();
      }
    }
  }

  // Similar communities side by side within their region, and similar regions side by side.
  function* placeCommunities(
    s: State,
    extent: Float64Array,
    groups: number,
    start?: { cx: Float64Array; cy: Float64Array },
  ) {
    const cx = new Float64Array(groups);
    const cy = new Float64Array(groups);
    const { relations } = s;
    const r = Array.from(
      { length: groupCount },
      (_, g) => extent[g] + outlinePadding,
    );
    const docked: number[] = [];
    const ring = new Float64Array(groupCount);
    const regions = new Map<number, number[]>();
    const together = !relations?.region.some((region) => region >= 0);
    s.bodies.forEach((body, g) => {
      if (!body.members.length) return;
      if (body.dock >= 0) {
        docked.push(g);
        ring[body.dock] = Math.max(ring[body.dock], 2 * r[g] + dockGap(s));
        return;
      }
      // A community outside every region stands on its own.
      const region = together ? 0 : relations!.region[g];
      const key = region >= 0 ? region : -1 - g;
      const list = regions.get(key);
      if (list) list.push(g);
      else regions.set(key, [g]);
    });
    const keys = [...regions.keys()];
    const unit = new Map(keys.map((key, k) => [key, k]));
    const local = new Int32Array(groupCount).fill(-1);
    const home = new Int32Array(groupCount).fill(-1);
    for (const [key, list] of regions)
      list.forEach((g, k) => {
        local[g] = k;
        home[g] = unit.get(key)!;
      });
    const inner: { a: number; b: number; strength: number }[][] = keys.map(
      () => [],
    );
    const index = new Map(s.bodies.map((body, g) => [body, g]));
    for (const { a, b, strength } of s.bundles) {
      const ga = index.get(a)!,
        gb = index.get(b)!;
      if (home[ga] >= 0 && home[ga] === home[gb])
        inner[home[ga]].push({ a: local[ga], b: local[gb], strength });
    }
    const placed: { x: Float64Array; y: Float64Array }[] = [];
    const sizes: number[][] = [];
    const reach: number[] = [];
    const from = start && {
      x: new Float64Array(keys.length),
      y: new Float64Array(keys.length),
    };
    for (let k = 0; k < keys.length; k++) {
      const list = regions.get(keys[k])!;
      let origin: { x: Float64Array; y: Float64Array } | undefined;
      if (start) {
        for (const g of list) {
          from!.x[k] += start.cx[g] / list.length;
          from!.y[k] += start.cy[g] / list.length;
        }
        origin = {
          x: Float64Array.from(list, (g) => start.cx[g] - from!.x[k]),
          y: Float64Array.from(list, (g) => start.cy[g] - from!.y[k]),
        };
      }
      const size = list.map((g) => r[g] + ring[g]);
      const at = yield* packCircles(size, inner[k], gap(s), origin);
      placed.push(at);
      sizes.push(size);
      reach.push(
        list.reduce(
          (most, _, i) =>
            Math.max(most, Math.hypot(at.x[i], at.y[i]) + size[i]),
          0,
        ),
      );
    }
    const outer: { a: number; b: number; strength: number }[] = [];
    relations?.regionStrength.forEach((strength, k) => {
      const a = unit.get(relations.regionA[k]),
        b = unit.get(relations.regionB[k]);
      if (a !== undefined && b !== undefined) outer.push({ a, b, strength });
    });
    const at = yield* packCircles(reach, outer, gap(s) * 2, from);
    if (!together) {
      // Regions stand apart by more than their communities, also on a large map seen from afar.
      const size = reach.reduce((sum, r) => sum + r, 0) / reach.length;
      yield* closeRegions(at, placed, sizes, reach, gap(s) * 1.5 + size * 0.12);
    }
    keys.forEach((key, k) =>
      regions.get(key)!.forEach((g, i) => {
        cx[g] = at.x[k] + placed[k].x[i];
        cy[g] = at.y[k] + placed[k].y[i];
      }),
    );
    // Shown beside their host until every outline is known.
    docked.forEach((g, k) => {
      const host = s.bodies[g].dock;
      const d = r[host] + r[g] + dockGap(s);
      cx[g] = cx[host] + Math.cos(k * GOLDEN) * d;
      cy[g] = cy[host] + Math.sin(k * GOLDEN) * d;
    });
    return { cx, cy };
  }

  // Group centres: communities by similarity, otherwise islands pulled together by their connectors.
  function* placeCentres(
    s: State,
    extent: Float64Array,
    occupied: Float64Array,
    groupOf: Int32Array,
    groups: number,
    start?: { cx: Float64Array; cy: Float64Array },
  ) {
    if (!s.bodies.length)
      return yield* layoutCentres(
        occupied,
        groupAffinity(s, groupOf, groups, occupied),
        groups,
        s.layout,
        start,
        // A rough first pass shows groups sooner; the warm pass after solving refines it.
        start ? 0.035 : 0.15,
      );
    return yield* placeCommunities(s, extent, groups, start);
  }

  // Deterministic golden-angle scatter, or for large graphs each group solved alone and shown at
  // an estimated centre straight away; once every size is known, the groups glide into place.
  function* rearrange(s: State): Placement {
    s.vx.fill(0);
    s.vy.fill(0);
    // A rearrange docks small communities by similarity again, wherever they were dropped.
    for (const body of s.bodies) body.dock = body.similar;
    s.loose.fill(0);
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
      reveal(
        s.x,
        s.y,
        Array.from({ length: s.n }, (_, i) => i),
      );
      placeHairs(s);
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
    const spacing = s.layout.nodeSpacing;
    // A solved group spans about one node spacing per square root of its size.
    const extent = Float64Array.from(lists, (list) =>
      list.length > 1 ? spacing * Math.sqrt(list.length) : 0,
    );
    const occupied = () =>
      Float64Array.from(extent, (r, g) =>
        lists[g].length > 1 ? Math.max(1, (r / spacing) ** 2) : 0,
      );
    const estimate = yield* placeCentres(
      s,
      extent,
      occupied(),
      groupOf,
      groups,
    );
    const order = [...lists.keys()]
      .filter((g) => lists[g].length > 1)
      .sort(
        (a, b) =>
          Math.hypot(estimate.cx[a], estimate.cy[a]) -
          Math.hypot(estimate.cx[b], estimate.cy[b]),
      );
    const parts: { x: Float64Array; y: Float64Array }[] = [];
    const job = (g: number): PartJob => {
      const list = lists[g];
      const local = new Map(list.map((id, k) => [id, k]));
      const links = linksByGroup[g];
      const n = list.length;
      const x = new Float64Array(n);
      const y = new Float64Array(n);
      const neighborhood = new Int32Array(n).fill(-1);
      const districts: number[][] = [];
      const ids = new Map<number, number>();
      const seedCounts: number[] = [];
      let seedScale = 0;
      list.forEach((id, k) => {
        const global = s.neighborhood[id];
        if (global < 0) return;
        let district = ids.get(global);
        if (district === undefined) {
          ids.set(global, (district = ids.size));
          districts.push([]);
          seedCounts.push(0);
          seedScale += Math.sqrt(s.districts[global].members.length);
        }
        neighborhood[k] = district;
        districts[district].push(k);
      });
      seedScale *= spacing / Math.max(1, ids.size);
      list.forEach((_, k) => {
        const district = neighborhood[k];
        const seed = district >= 0 ? seedCounts[district]++ : k;
        const d = spacing * Math.sqrt(seed + 0.5) * 0.6;
        const offset =
          district >= 0 ? seedScale * Math.sqrt(district + 0.5) : 0;
        x[k] =
          Math.cos(seed * GOLDEN) * d + Math.cos(district * GOLDEN) * offset;
        y[k] =
          Math.sin(seed * GOLDEN) * d + Math.sin(district * GOLDEN) * offset;
      });
      return {
        layout: s.layout,
        communities: s.communities,
        x,
        y,
        radius: Float64Array.from(list, (id) => s.radius[id]),
        neighborhood,
        districts,
        ls: Int32Array.from(links, (k) => local.get(s.ls[k])!),
        lt: Int32Array.from(links, (k) => local.get(s.lt[k])!),
        lsim: Float64Array.from(links, (k) => s.lsim[k]),
        lrank: Float64Array.from(links, (k) => s.lrank[k]),
        lback: Uint8Array.from(links, (k) => s.lback[k]),
        priority: s.priority.length
          ? Uint8Array.from(links, (k) => s.priority[k])
          : new Uint8Array(0),
      };
    };
    const show = (g: number) => {
      const list = lists[g];
      const part = parts[g];
      extent[g] = 0;
      for (let k = 0; k < list.length; k++)
        extent[g] = Math.max(extent[g], Math.hypot(part.x[k], part.y[k]));
      list.forEach((id, k) => {
        if (s.pinned[id] || s.hold[id]) return;
        s.x[id] = estimate.cx[g] + part.x[k];
        s.y[id] = estimate.cy[g] + part.y[k];
      });
      reveal(part.x, part.y, list, Array.from(list.keys()));
      s.dirty = true;
    };
    // Helpers solve groups ahead while this worker solves the next unclaimed one; groups still show in order.
    const epoch = ++placements;
    solved.clear();
    const claimed = new Map<number, { helper: Helper; at: number }>();
    const returned: number[] = [];
    let next = 0;
    let shown = 0;
    while (shown < order.length) {
      // This worker solves the first group itself, so it shows without a round trip.
      for (const helper of next ? helpers : [])
        while (helper.busy < HELPER_QUEUE && next < order.length) {
          const g = order[next++];
          const part = job(g);
          helper.busy++;
          claimed.set(g, { helper, at: now() });
          helper.port.postMessage({ epoch, group: g, part }, [
            part.x.buffer,
            part.y.buffer,
          ]);
        }
      for (const [g, { at }] of claimed) {
        const result = solved.get(g);
        if (result?.epoch === epoch) {
          solved.delete(g);
          claimed.delete(g);
          if (result.x) parts[g] = { x: result.x, y: result.y! };
          else returned.push(g);
        } else if (now() - at > HELPER_TIMEOUT_MS) {
          // A stalled helper's group is solved here; its late answer is ignored.
          claimed.delete(g);
          returned.push(g);
        }
      }
      let advanced = false;
      while (shown < order.length && parts[order[shown]]) {
        show(order[shown++]);
        advanced = true;
      }
      if (advanced) yield;
      if (shown === order.length) break;
      const g = returned.length
        ? returned.pop()!
        : next < order.length
          ? order[next++]
          : -1;
      if (g >= 0) parts[g] = yield* solvePart(job(g));
      else yield "idle";
    }

    // Final centres from the measured sizes, warmed from the estimate.
    const centres = yield* placeCentres(
      s,
      extent,
      occupied(),
      groupOf,
      groups,
      estimate,
    );
    const shownX = s.x.slice();
    const shownY = s.y.slice();
    let reach = 0;
    for (const g of order)
      reach = Math.max(
        reach,
        Math.hypot(centres.cx[g], centres.cy[g]) + extent[g],
      );
    const lone: number[] = [];
    for (let g = 0; g < groups; g++)
      if (lists[g].length === 1 && s.parent[lists[g][0]] < 0)
        lone.push(lists[g][0]);
    const ring = Math.max(
      reach + s.layout.communityGap,
      (lone.length * spacing) / (Math.PI * 2),
    );
    lone.forEach((id, k) => {
      if (s.pinned[id] || s.hold[id]) return;
      const angle = (k / lone.length) * Math.PI * 2;
      shownX[id] = s.x[id] = Math.cos(angle) * ring;
      shownY[id] = s.y[id] = Math.sin(angle) * ring;
    });
    for (const g of order)
      lists[g].forEach((id, k) => {
        if (s.pinned[id] || s.hold[id]) return;
        s.x[id] = centres.cx[g] + parts[g].x[k];
        s.y[id] = centres.cy[g] + parts[g].y[k];
      });
    measureBodies(s);
    if (s.bodies.length) {
      separateBodies(s);
      let partStart = now();
      for (let t = 0; t < 72; t++) {
        if (!frozen) repelBodies(s, 1 - t / 72);
        attractBodies(s, 1 - t / 72);
        applyBodyForces(s);
        separateBodies(s);
        if (now() - partStart >= 4) {
          yield;
          partStart = now();
        }
      }
      applyBodies(s);
      measureBodies(s);
      dockStrays(s);
      placeDocked(s);
      applyBodies(s);
      measureBodies(s);
      // Docked songs appear beside their community instead of gliding in from the ring.
      for (const id of lone)
        if (s.bodies[s.group[id]]?.dock >= 0) {
          shownX[id] = s.x[id];
          shownY[id] = s.y[id];
        }
    }

    // Hairs appear around their community, which carries them along as it glides.
    placeHairs(s);
    for (const i of s.hairs) {
      const root = s.bodies[s.host[i]]?.members[0];
      shownX[i] = s.x[i] + (root === undefined ? 0 : shownX[root] - s.x[root]);
      shownY[i] = s.y[i] + (root === undefined ? 0 : shownY[root] - s.y[root]);
    }

    // Lone songs appear on their ring while the groups glide from their estimates.
    for (const id of [...lone, ...s.hairs]) revealQueue.push(id);
    const finalX = s.x.slice();
    const finalY = s.y.slice();
    for (let f = 1; f < GLIDE_FRAMES; f++) {
      const t = f / GLIDE_FRAMES;
      const e = t * t * (3 - 2 * t);
      for (let i = 0; i < s.n; i++) {
        s.x[i] = shownX[i] + (finalX[i] - shownX[i]) * e;
        s.y[i] = shownY[i] + (finalY[i] - shownY[i]) * e;
      }
      constrainHairs(s);
      s.dirty = true;
      yield true;
    }
    s.x.set(finalX);
    s.y.set(finalY);
    measureBodies(s);
    s.dirty = true;
    s.alpha = Math.max(s.alpha, 0.15);
    // Groups arrive pre-solved, so only their spacing is left to settle.
    cooling = true;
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
  let timer: ReturnType<typeof setTimeout> | "port" | null = null;
  let placement: Placement | null = null;
  // Workers clamp nested zero-delay timers to 4 ms; a message port continues placement at once.
  const port =
    limitFrames && typeof MessageChannel !== "undefined"
      ? new MessageChannel()
      : null;
  let portTurn = 0;
  if (port)
    port.port1.onmessage = ({ data }) => {
      if (data === portTurn) loop();
    };
  function soon() {
    if (!port) return setTimeout(loop, 0);
    port.port2.postMessage(++portTurn);
    return "port" as const;
  }
  function cancel() {
    if (timer === "port") portTurn++;
    else if (timer !== null) clearTimeout(timer);
    timer = null;
  }
  let lastPost = 0;
  // Set after a placement until the map settles or is touched; it cools faster.
  let cooling = false;
  let stillDragging = false;
  let releaseTicks = 0;
  let interactive = false;
  let drag: ReturnType<typeof grab> | undefined;
  let draggedNode = -1;
  let fullFrame = true;
  let awaitingPaint = false;
  let pendingFrame = false;
  // Songs on their way to their places after an update; physics waits until they arrive.
  let travel:
    | {
        fromX: Float64Array;
        fromY: Float64Array;
        x: Float64Array;
        y: Float64Array;
        active: Uint8Array;
        start: number;
      }
    | undefined;
  // Set while the songs woken by an update settle; the rest of the map sleeps.
  let tidying = false;
  let pausedAt = 0;

  function updateMask(s: State, woken: number[], moved: number[]) {
    const active = new Uint8Array(s.n);
    for (const i of woken) active[i] = 1;
    const shifted = new Uint8Array(s.n);
    for (const i of moved) shifted[i] = 1;
    for (const i of s.hairs) {
      const p = s.parent[i];
      if (active[p] || shifted[p]) active[i] = 1;
    }
    return active;
  }

  // Moves travelling songs along and carries on with physics once they are there.
  function advanceTravel(arrive = false) {
    if (!travel) return;
    const { fromX, fromY, x, y, active, start } = travel;
    const t = arrive ? 1 : Math.min(1, (now() - start) / TRAVEL_MS);
    const e = t * t * (3 - 2 * t);
    for (let i = 0; i < state.n; i++) {
      if (state.pinned[i] || state.parent[i] >= 0) continue;
      state.x[i] = t === 1 ? x[i] : fromX[i] + (x[i] - fromX[i]) * e;
      state.y[i] = t === 1 ? y[i] : fromY[i] + (y[i] - fromY[i]) * e;
    }
    holdHairs(state, active);
    state.dirty = true;
    fullFrame = true;
    if (t < 1) return;
    travel = undefined;
    measureBodies(state);
    state.active = active;
    interactive = tidying = true;
    if (state.hairs.some((i) => active[i]))
      state.alpha = Math.max(state.alpha, 0.3);
  }

  // Zoomed out, each community runs as a rough skeleton and its other songs follow by skinning.
  type Skeleton = {
    s: State;
    // Full-graph index of each skeleton node.
    map: Int32Array;
    // Three skeleton anchors and weights per full-graph node; -1 marks a skeleton node.
    anchor: Int32Array;
    weight: Float64Array;
    restX: Float64Array;
    restY: Float64Array;
    anchorX: Float64Array;
    anchorY: Float64Array;
  };
  let wantSkeleton = false;
  let skeleton: Skeleton | null = null;

  function buildSkeleton(full: State): Skeleton {
    const { n, x, y } = full;
    const chosen = new Uint8Array(n);
    const picks: number[][] = [];
    for (const body of full.bodies) {
      const { members } = body;
      const picked: number[] = [];
      picks.push(picked);
      if (!members.length) continue;
      for (const i of members)
        if (full.pinned[i] || full.hold[i]) picked.push(i);
      // Farthest-point sampling reaches the outline first, then fills the interior.
      const count = Math.min(
        members.length,
        6 + Math.floor(Math.sqrt(members.length)),
        24,
      );
      const reach = new Float64Array(members.length).fill(Infinity);
      let cx = 0,
        cy = 0;
      for (const i of members) {
        cx += x[i];
        cy += y[i];
      }
      cx /= members.length;
      cy /= members.length;
      let next = 0;
      for (let k = 1; k < members.length; k++)
        if (
          Math.hypot(x[members[k]] - cx, y[members[k]] - cy) <
          Math.hypot(x[members[next]] - cx, y[members[next]] - cy)
        )
          next = k;
      if (!picked.length) picked.push(members[next]);
      // Squared distances order the same and skip the square roots.
      const cover = (i: number) => {
        for (let k = 0; k < members.length; k++) {
          const dx = x[members[k]] - x[i],
            dy = y[members[k]] - y[i];
          reach[k] = Math.min(reach[k], dx * dx + dy * dy);
        }
      };
      picked.forEach(cover);
      while (picked.length < count) {
        let far = -1;
        for (let k = 0; k < members.length; k++)
          if (reach[k] > 0 && (far < 0 || reach[k] > reach[far])) far = k;
        if (far < 0) break;
        picked.push(members[far]);
        cover(members[far]);
      }
      for (const i of picked) chosen[i] = 1;
    }
    // Hairs follow the full graph instead.
    for (let i = 0; i < n; i++)
      if (full.group[i] < 0 && full.parent[i] < 0) chosen[i] = 1;
    const map: number[] = [];
    const local = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++)
      if (chosen[i]) {
        local[i] = map.length;
        map.push(i);
      }
    const m = map.length;
    const s = createState(m, full.layout);
    s.communities = true;
    s.skeleton = true;
    for (let k = 0; k < m; k++) {
      const i = map[k];
      s.x[k] = x[i];
      s.y[k] = y[i];
      s.vx[k] = full.vx[i];
      s.vy[k] = full.vy[i];
      s.radius[k] = full.radius[i];
      s.group[k] = full.group[i];
      s.pinned[k] = full.pinned[i];
      s.hold[k] = full.hold[i];
    }
    // Brace each skeleton node to its nearest neighbours at their current spacing.
    const ls: number[] = [],
      lt: number[] = [],
      rest: number[] = [];
    const seen = new Set<number>();
    const brace = (a: number, b: number) => {
      const key = Math.min(a, b) * m + Math.max(a, b);
      if (a === b || seen.has(key)) return;
      seen.add(key);
      ls.push(a);
      lt.push(b);
      rest.push(Math.hypot(s.x[a] - s.x[b], s.y[a] - s.y[b]));
    };
    for (const picked of picks) {
      const nodes = picked.map((i) => local[i]);
      for (let p = 0; p < nodes.length; p++) {
        const from = nodes[p];
        const distance = (a: number) =>
          (s.x[a] - s.x[from]) ** 2 + (s.y[a] - s.y[from]) ** 2;
        const order = nodes
          .filter((_, q) => q !== p)
          .map((a) => ({ a, d: distance(a) }))
          .sort((a, b) => a.d - b.d)
          .map(({ a }) => a);
        for (const q of order.slice(0, 3)) brace(nodes[p], q);
        // A spanning brace keeps every skeleton connected.
        if (p > 0) {
          let near = nodes[0];
          for (let q = 1; q < p; q++)
            if (
              Math.hypot(
                s.x[nodes[q]] - s.x[nodes[p]],
                s.y[nodes[q]] - s.y[nodes[p]],
              ) <
              Math.hypot(s.x[near] - s.x[nodes[p]], s.y[near] - s.y[nodes[p]])
            )
              near = nodes[q];
          brace(nodes[p], near);
        }
      }
    }
    for (let k = 0; k < full.ls.length; k++) {
      const a = local[full.ls[k]],
        b = local[full.lt[k]];
      if (
        full.lback[k] !== 2 &&
        a >= 0 &&
        b >= 0 &&
        (full.group[full.ls[k]] < 0 || full.group[full.lt[k]] < 0)
      )
        brace(a, b);
    }
    s.ls = Int32Array.from(ls);
    s.lt = Int32Array.from(lt);
    s.lsim = new Float64Array(ls.length).fill(1);
    s.lrank = new Float64Array(ls.length).fill(1);
    s.lback = new Uint8Array(ls.length);
    prepare(s);
    rest.forEach((length, k) => {
      s.ldist[k] = length;
      s.lstr[k] = 0.35 * full.layout.springStrength;
      s.lbias[k] = 0.5;
    });
    s.alpha = full.alpha;
    s.alphaTarget = full.alphaTarget;
    s.relations = full.relations;
    buildBodies(s);
    full.bodies.forEach((body, g) => {
      s.bodies[g].tx = body.tx;
      s.bodies[g].ty = body.ty;
      s.bodies[g].dock = body.dock;
      s.bodies[g].lean = body.lean;
    });
    loosen(s);
    // Bind every other song to its three nearest skeleton nodes in the same community.
    const anchor = new Int32Array(n * 3).fill(-1);
    const weight = new Float64Array(n * 3);
    const skeletonNodes = picks.map((picked) => picked.map((j) => local[j]));
    const nearD = new Float64Array(3),
      nearK = new Int32Array(3);
    for (let i = 0; i < n; i++) {
      if (local[i] >= 0 || full.group[i] < 0) continue;
      // The three nearest, earlier nodes first on ties.
      let found = 0;
      for (const k of skeletonNodes[full.group[i]]) {
        const dx = s.x[k] - x[i],
          dy = s.y[k] - y[i];
        const d = dx * dx + dy * dy;
        let q = Math.min(found, 3);
        while (q > 0 && nearD[q - 1] > d) {
          if (q < 3) ((nearD[q] = nearD[q - 1]), (nearK[q] = nearK[q - 1]));
          q--;
        }
        if (q < 3) ((nearD[q] = d), (nearK[q] = k));
        found++;
      }
      const near = Math.min(found, 3);
      for (let q = 0; q < near; q++) nearD[q] = Math.sqrt(nearD[q]);
      let total = 0;
      for (let q = 0; q < near; q++)
        total += weight[i * 3 + q] = 1 / (nearD[q] * nearD[q] + 1);
      for (let q = 0; q < near; q++) {
        anchor[i * 3 + q] = nearK[q];
        weight[i * 3 + q] /= total;
      }
      // Grow the nearest skeleton node over the songs it carries.
      const k = nearK[0];
      s.radius[k] = Math.max(
        s.radius[k],
        Math.min(
          nearD[0] * 0.5 + full.radius[i],
          1.25 * full.layout.nodeSpacing,
        ),
      );
    }
    return {
      s,
      map: Int32Array.from(map),
      anchor,
      weight,
      restX: x.slice(),
      restY: y.slice(),
      anchorX: s.x.slice(),
      anchorY: s.y.slice(),
    };
  }

  // Write the skeleton back into the full graph.
  function skin(sk: Skeleton) {
    const { s, map, anchor, weight } = sk;
    for (let k = 0; k < s.n; k++) {
      state.x[map[k]] = s.x[k];
      state.y[map[k]] = s.y[k];
    }
    for (let i = 0; i < state.n; i++) {
      if (anchor[i * 3] < 0) continue;
      let dx = 0,
        dy = 0;
      for (let q = 0; q < 3; q++) {
        const k = anchor[i * 3 + q];
        if (k < 0) break;
        dx += (s.x[k] - sk.anchorX[k]) * weight[i * 3 + q];
        dy += (s.y[k] - sk.anchorY[k]) * weight[i * 3 + q];
      }
      state.x[i] = sk.restX[i] + dx;
      state.y[i] = sk.restY[i] + dy;
    }
    state.bodies.forEach((body, g) => {
      body.tx = s.bodies[g].tx;
      body.ty = s.bodies[g].ty;
    });
    state.dirty = true;
  }

  // Return to full detail; the full graph already holds the skinned positions.
  function dropSkeleton() {
    if (!skeleton) return;
    if (drag && skeleton.s.bodies.includes(drag.body)) drag = undefined;
    skeleton = null;
    springMask = undefined;
    state.vx.fill(0);
    state.vy.fill(0);
    measureBodies(state);
  }

  // The state that physics runs on: the skeleton while zoomed out, otherwise the full graph.
  function simulation() {
    if (
      !wantSkeleton ||
      frozen ||
      placement ||
      tidying ||
      draggedNode >= 0 ||
      // Grips and released holds index the full graph, so finish them there.
      released.size > 0 ||
      (drag && !skeleton) ||
      !state.communities ||
      !state.bodies.some((body) => body.members.length)
    ) {
      dropSkeleton();
      return state;
    }
    if (!skeleton) {
      state.active = null;
      skeleton = buildSkeleton(state);
    }
    return skeleton.s;
  }

  function gripAnchors(s: State, body: Body) {
    const group = s.group[body.members[0]];
    const anchors: number[] = [];
    for (let i = 0; i < s.n; i++)
      if (s.pinned[i] && s.group[i] >= 0 && s.group[i] !== group)
        anchors.push(i);
    return anchors;
  }

  function grab(
    s: State,
    body: Body,
    grabX: number,
    grabY: number,
    x = s.x,
    y = s.y,
  ) {
    const { n, adjStart, adj, group } = s;
    const offsetX = new Float64Array(n),
      offsetY = new Float64Array(n);
    const pull = new Float64Array(n);
    const leash = new Float64Array(n);
    let nearest = body.members[0],
      distance = Infinity;
    for (const i of body.members) {
      offsetX[i] = x[i] - body.tx;
      offsetY[i] = y[i] - body.ty;
      const d = Math.hypot(offsetX[i] - grabX, offsetY[i] - grabY);
      if (d < distance) {
        distance = d;
        nearest = i;
      }
    }
    // Propagate the grip along links, with a soft floor for disconnected members.
    const queue = [nearest];
    pull[nearest] = 0.4;
    for (const i of queue) {
      for (let k = adjStart[i]; k < adjStart[i + 1]; k++) {
        const j = adj[k];
        if (group[j] !== group[i] || pull[j]) continue;
        pull[j] = Math.max(0.001, pull[i] * 0.68);
        queue.push(j);
      }
    }
    measureBody(s, body, x, y);
    const extent = Math.max(body.rx, body.ry);
    // Nearby songs follow the grip first, even across sparse or disconnected links.
    for (const i of body.members) {
      const d =
        Math.hypot(offsetX[i] - grabX, offsetY[i] - grabY) /
        Math.max(extent, 1);
      pull[i] = 0.036 + pull[i] * 0.55 + 0.15 / (1 + 5 * d * d);
      // Far corners may trail further, like loose mass hanging off the grip.
      leash[i] = Math.max(18, extent * 0.12) + Math.min(1, d) * extent * 0.4;
    }
    const restX = x.slice(),
      restY = y.slice();
    for (const { members } of s.bodies) {
      let cx = 0,
        cy = 0;
      for (const i of members) {
        cx += x[i];
        cy += y[i];
      }
      for (const i of members) {
        restX[i] -= cx / members.length;
        restY[i] -= cy / members.length;
      }
    }
    return {
      body,
      anchors: gripAnchors(s, body),
      cx: body.x,
      cy: body.y,
      extent,
      x: body.tx,
      y: body.ty,
      offsetX,
      offsetY,
      pull,
      leash,
      restX,
      restY,
      applied: false,
      released: false,
    };
  }

  // Point drags only disturb foreign songs within one short edge of the disc.
  function wakeSongContacts(s: State, i: number) {
    const active = s.active!;
    const reach = s.radius[i] + Math.max(6, Math.min(32, s.layout.nodeSpacing));
    const x = s.x[i],
      y = s.y[i];
    for (let j = 0; j < s.n; j++) {
      if (s.group[i] >= 0 && s.group[j] === s.group[i]) continue;
      // Hairs wake themselves when what they hang from moves.
      if (j !== i && s.parent[j] >= 0) continue;
      const dx = s.x[j] - x,
        dy = s.y[j] - y;
      const limit = reach + s.radius[j];
      if (j === i || (!s.pinned[j] && dx * dx + dy * dy <= limit * limit)) {
        if (!active[j]) springMask = undefined;
        active[j] = 1;
      } else if (active[j]) {
        springMask = undefined;
        // Publish the last contact position before the song goes back to sleep.
        active[j] = 0;
        fullFrame = true;
      }
    }
  }

  // Wake whole communities on approach, and keep them awake through the rebound.
  function wakeContacts(s: State, active: Uint8Array, { x, y, rx, ry }: Body) {
    const reach = gap(s) + 4 * s.layout.nodeSpacing;
    const left = x - rx - reach;
    const right = x + rx + reach;
    const top = y - ry - reach;
    const bottom = y + ry + reach;
    for (let i = 0; i < s.n; i++) {
      if (
        active[i] ||
        s.x[i] < left ||
        s.x[i] > right ||
        s.y[i] < top ||
        s.y[i] > bottom
      )
        continue;
      springMask = undefined;
      const other = s.bodies[s.group[i]];
      if (other) for (const j of other.members) active[j] = 1;
      else active[i] = 1;
    }
  }

  function reheat() {
    interactive = true;
    cooling = false;
    state.alphaTarget = 0.3;
    state.alpha = Math.max(state.alpha, 0.3);
    wake();
  }
  let revision = 0;
  // The community being dragged, which docks where it is dropped.
  let heldGroup = -1;
  // Set after an error, until a new graph arrives.
  let broken = false;
  const released = new Set<number>();

  function post(settled: boolean) {
    // Let physics advance without queuing stale worker frames behind a slow paint.
    if (!settled && limitFrames) {
      if (awaitingPaint) {
        if (drag || placement || revealQueue.length) pendingFrame = true;
        return;
      }
      awaitingPaint = true;
    }
    pendingFrame = false;
    // Each patch covers the full active set, even if the page skipped a frame.
    let indices: Int32Array | undefined;
    if (
      !fullFrame &&
      !settled &&
      interactive &&
      !stillDragging &&
      !frozen &&
      state.active &&
      state.n >= 256
    ) {
      let count = 0;
      for (let i = 0; i < state.n; i++) count += state.active[i];
      if (count < state.n / 2) {
        indices = new Int32Array(count);
        let k = 0;
        for (let i = 0; i < state.n; i++) if (state.active[i]) indices[k++] = i;
      }
    }
    fullFrame = false;
    const x = indices ? new Float64Array(indices.length) : state.x.slice();
    const y = indices ? new Float64Array(indices.length) : state.y.slice();
    if (indices)
      for (let k = 0; k < indices.length; k++) {
        x[k] = state.x[indices[k]];
        y[k] = state.y[indices[k]];
      }
    const groupX = Float64Array.from(state.bodies, (body) => body.tx);
    const groupY = Float64Array.from(state.bodies, (body) => body.ty);
    if (state.dirty) {
      state.geometry++;
      state.dirty = false;
    }
    lastPost = now();
    const revealed = revealQueue.length
      ? Int32Array.from(revealQueue)
      : undefined;
    revealQueue = [];
    scope.postMessage(
      {
        type: "tick",
        placing: placement !== null,
        travelling: travel !== undefined,
        revealed,
        interpolate: !!drag && !stillDragging && !frozen && !settled,
        indices,
        x,
        y,
        revision,
        settled,
        geometry: state.geometry,
        groupX,
        groupY,
      },
      [
        x.buffer,
        y.buffer,
        groupX.buffer,
        groupY.buffer,
        ...(indices ? [indices.buffer] : []),
        ...(revealed ? [revealed.buffer] : []),
      ],
    );
  }

  function settle() {
    cooling = tidying = false;
    springMask = undefined;
    springLinks = undefined;
    springs = [];
    draggedNode = -1;
    interactive = false;
    state.active = null;
    if (skeleton) {
      skeleton.s.active = null;
      measureBodies(skeleton.s);
    }
    if (released.size) {
      for (const i of released) state.hold[i] = 0;
      released.clear();
    }
    measureBodies(state);
  }

  function fail(error: unknown) {
    cancel();
    placement = null;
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
      let wait = false;
      let idle = false;
      do {
        const next = placement.next();
        if (next.done) placement = null;
        else {
          wait = next.value === true;
          idle = next.value === "idle";
        }
      } while (placement && !wait && !idle && now() - start < chunkMs);
      if (placement) {
        // Streamed groups show at most once per frame; a glide step waits for the next one.
        if (wait || (revealQueue.length && now() - lastPost >= 16)) post(false);
        // Helper answers queue behind a port that keeps posting to itself, so a timer lets them in.
        timer = wait
          ? setTimeout(loop, Math.max(0, 16 - (now() - start)))
          : idle
            ? setTimeout(loop, 2)
            : helpers.some(({ busy }) => busy)
              ? setTimeout(loop, 0)
              : soon();
        return;
      }
      if (!frozen) {
        post(false);
        wake();
        return;
      }
    }
    if (travel && !frozen) {
      advanceTravel();
      post(false);
      timer = setTimeout(loop, Math.max(0, 16 - (now() - start)));
      return;
    }
    if (frozen || state.n === 0) {
      settle();
      post(true);
      return;
    }
    // A settled graph has nothing to simulate, so zooming alone never builds a skeleton.
    const sim =
      state.alpha < ALPHA_MIN && state.alphaTarget === 0 ? state : simulation();
    // Keep a spring tick visible even on small graphs that fit many ticks per frame.
    for (let t = 0; t < (interactive ? 1 : 12); t++) {
      if (state.alpha < ALPHA_MIN && state.alphaTarget === 0) break;
      if (state.active && draggedNode >= 0)
        wakeSongContacts(state, draggedNode);
      sim.alpha = state.alpha;
      tick(sim);
      if (drag?.released && ++releaseTicks >= RELEASE_TICKS) drag = undefined;
      state.alpha +=
        (state.alphaTarget - state.alpha) *
        (interactive ? 0.04 : cooling ? 0.09 : 0.05);
      if (now() - start > chunkMs) break;
    }
    if (skeleton) {
      skin(skeleton);
      holdHairs(state);
    }
    const settled = state.alpha < ALPHA_MIN && state.alphaTarget === 0;
    if (settled) settle();
    post(settled);
    if (!settled) timer = setTimeout(loop, Math.max(0, 16 - (now() - start)));
  }

  function wake() {
    if (!timer && !paused && !broken) timer = soon();
  }

  scope.onmessage = ({ data }) => {
    try {
      if (data.type === "painted") {
        awaitingPaint = false;
        if (pendingFrame) post(false);
        return;
      }
      receive(data);
    } catch (error) {
      fail(error);
    }
    // Lets the main thread know the worker is alive even when nothing moves.
    scope.postMessage({ type: "ack", request: data.request });
  };

  function receive(data: any) {
    if (broken && !["graph", "pause", "freeze", "skeleton"].includes(data.type))
      return;
    if (
      (data.revision ?? revision) !== revision ||
      data.start ||
      data.type === "graph"
    ) {
      fullFrame = true;
      pendingFrame = false;
    }
    revision = data.revision ?? revision;
    // Anything that touches the layout finds every song already in its place.
    if (
      ["layout", "pins", "drag", "drag-group", "rearrange"].includes(
        data.type,
      ) ||
      (data.type === "freeze" && data.frozen)
    ) {
      // Pinning snapshots the selected songs at the last displayed position.
      if (data.type === "pins") state.pinned = data.pinned;
      advanceTravel(true);
      if (data.type === "layout" && tidying) interactive = false;
      if (data.type !== "pins") tidying = false;
    }
    switch (data.type) {
      case "helpers":
        helpers = (data.ports as MessagePort[]).map((port) => {
          const helper = { port, busy: 0 };
          port.onmessage = ({ data: done }) => {
            helper.busy--;
            if (done.epoch === placements) solved.set(done.group, done);
          };
          return helper;
        });
        break;
      case "helper": {
        // This runtime only solves groups for the layout worker on the other end of the port.
        const port = data.port as MessagePort;
        port.onmessage = ({ data: { epoch, group, part } }) => {
          try {
            const solve = solvePart(part);
            let result = solve.next();
            while (!result.done) result = solve.next();
            const { x, y } = result.value;
            port.postMessage({ epoch, group, x, y }, [x.buffer, y.buffer]);
          } catch {
            port.postMessage({ epoch, group });
          }
        };
        break;
      }
      case "graph": {
        travel = undefined;
        broken = false;
        cooling = false;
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
        s.relations = data.relations;
        regrouped = false;
        groupCount = data.groupNames.length;
        draggedNode = -1;
        drag = undefined;
        interactive = stillDragging = tidying = false;
        prepare(s);
        s.alpha = Math.max(data.keepAlpha ? state.alpha : 0, data.reheat ?? 0);
        skeleton = null;
        state = s;
        released.clear();
        heldGroup = -1;
        revealQueue = [];
        placement = data.rearrange ? rearrange(s) : null;
        // Small communities dock by where they are going, not by where they set off.
        const transition = frozen ? undefined : data.transition;
        const { x: fromX, y: fromY } = s;
        if (transition) {
          s.x = transition.x;
          s.y = transition.y;
        }
        buildBodies(s);
        for (let g = 0; g < s.bodies.length; g++) {
          s.bodies[g].tx = data.groupX?.[g] ?? 0;
          s.bodies[g].ty = data.groupY?.[g] ?? 0;
        }
        // Without a new placement, the map's positions say where small communities were left.
        if (!placement) dockByPosition(s, s.bodies);
        if (transition) {
          s.x = fromX;
          s.y = fromY;
          const moved: number[] = [];
          for (let i = 0; i < s.n; i++)
            if (fromX[i] !== transition.x[i] || fromY[i] !== transition.y[i])
              moved.push(i);
          const active = updateMask(s, transition.wake, moved);
          s.x = fromX.slice();
          s.y = fromY.slice();
          measureBodies(s);
          travel = {
            fromX,
            fromY,
            x: transition.x,
            y: transition.y,
            active,
            start: paused ? pausedAt : now(),
          };
          wake();
          break;
        }
        if (!placement && !frozen && !data.preservePositions) {
          separateBodies(s);
          applyBodies(s);
        }
        if (!placement && !frozen && !data.update) placeHairs(s, true);
        if (data.update) {
          interactive = tidying = true;
          state.active = updateMask(state, data.local ?? [], data.update.moved);
          placeHairs(
            s,
            data.update.restore && !frozen,
            data.update.restore && !frozen ? undefined : state.active,
          );
        } else if (data.local?.length) {
          state.active = neighbourhood(
            state,
            data.local,
            data.preservePositions ? data.local.length : 64,
          );
        }
        wake();
        break;
      }
      case "layout":
        dropSkeleton();
        state.layout = data.layout;
        prepare(state);
        if (!interactive) state.active = null;
        state.alpha = Math.max(state.alpha, data.reheat);
        wake();
        break;
      case "relations":
        state.relations = data.relations;
        regrouped = true;
        break;
      case "radius":
        dropSkeleton();
        state.radius = data.radius;
        if (!frozen) constrainHairs(state);
        state.dirty = true;
        wake();
        break;
      case "pins":
        dropSkeleton();
        state.pinned = data.pinned;
        if (data.position) {
          for (let i = 0; i < state.n; i++) {
            if (!state.pinned[i]) continue;
            state.x[i] = data.position.x[i];
            state.y[i] = data.position.y[i];
          }
          state.dirty = fullFrame = true;
        }
        if (drag) drag.anchors = gripAnchors(state, drag.body);
        measureBodies(state);
        state.alpha = Math.max(state.alpha, 0.3);
        wake();
        break;
      case "positions":
        travel = undefined;
        if (tidying) interactive = tidying = false;
        dropSkeleton();
        state.x = data.x;
        state.y = data.y;
        state.dirty = true;
        measureBodies(state);
        state.vx.fill(0);
        state.vy.fill(0);
        state.active = data.local?.length
          ? neighbourhood(state, data.local, 64)
          : null;
        state.alpha = Math.max(state.alpha, data.reheat);
        wake();
        break;
      case "drag": {
        dropSkeleton();
        const i = data.index;
        const body = state.bodies[state.group[i]];
        if (data.start) {
          drag = undefined;
          if (state.communities) {
            state.active = new Uint8Array(state.n);
            for (const j of body?.members ?? [i]) state.active[j] = 1;
          } else
            state.active = state.n > 64 ? neighbourhood(state, [i], 48) : null;
          released.delete(i);
        }
        draggedNode = state.communities ? i : -1;
        state.hold[i] = 1;
        state.x[i] = data.x;
        state.y[i] = data.y;
        state.vx[i] = state.vy[i] = 0;
        state.dirty = true;
        stillDragging = data.still;
        if (frozen || stillDragging) {
          fullFrame = pendingFrame = true;
          post(false);
        } else reheat();
        break;
      }
      case "drag-group": {
        heldGroup = data.group;
        const body = state.bodies[data.group];
        if (
          !body?.members.length ||
          body.members.some((i) => state.pinned[i])
        ) {
          wake();
          break;
        }
        if (released.size)
          for (const i of body.members)
            if (released.delete(i)) state.hold[i] = 0;
        draggedNode = -1;
        stillDragging = data.still;
        if (frozen || stillDragging) {
          dropSkeleton();
          drag = undefined;
          measureBodies(state);
          sweepBody(
            state,
            body,
            data.x - body.tx,
            data.y - body.ty,
            gap(state),
          );
          separateBodies(state, body, true);
          applyBodies(state);
          constrainHairs(state);
          state.dirty = true;
          fullFrame = pendingFrame = true;
          post(false);
          break;
        }
        const sim = simulation();
        const held = sim.bodies[data.group];
        if (drag?.body !== held || drag.released) {
          releaseTicks = 0;
          const origin = (values?: Float64Array) =>
            values && skeleton
              ? Float64Array.from(skeleton.map, (i) => values[i])
              : values;
          drag = grab(
            sim,
            held,
            data.grabX,
            data.grabY,
            origin(data.originX),
            origin(data.originY),
          );
          sim.active = new Uint8Array(sim.n);
        }

        drag.applied = false;
        drag.x = data.x;
        drag.y = data.y;
        reheat();
        break;
      }
      case "release-group":
        if (heldGroup >= 0) dropped(heldGroup);
        heldGroup = -1;
        if (drag) {
          // Only a pointer sample that has not been applied gets a final pull.
          drag.released = true;
          releaseTicks = 0;
        }
        stillDragging = false;
        state.alphaTarget = 0;
        wake();
        break;
      case "release":
        if (state.communities) dropped(state.group[data.index]);
        if (state.parent[data.index] >= 0 && !frozen) {
          const i = data.index;
          state.hold[i] = 0;
          if (stillDragging && !state.pinned[i]) {
            measureBorders(state);
            const target = hairTarget(state, i, false);
            state.x[i] = target.x;
            state.y[i] = target.y;
            keepOut(state, i);
            state.dirty = true;
          } else state.alpha = Math.max(state.alpha, 0.3);
        } else released.add(data.index);
        stillDragging = false;
        state.alphaTarget = 0;
        wake();
        break;
      case "rearrange":
        dropSkeleton();
        draggedNode = -1;
        drag = undefined;
        state.alphaTarget = 0;
        interactive = stillDragging = false;
        revealQueue = [];
        if (regrouped) {
          const { bodies } = state;
          buildBodies(state);
          state.bodies.forEach((body, g) => {
            body.tx = bodies[g].tx;
            body.ty = bodies[g].ty;
          });
          regrouped = false;
        }
        placement = rearrange(state);
        state.active = null;
        wake();
        break;
      case "freeze":
        frozen = data.frozen;
        if (frozen) {
          drag = undefined;
          state.alphaTarget = 0;
        }
        wake();
        break;
      case "skeleton":
        wantSkeleton = data.on;
        if (!wantSkeleton) dropSkeleton();
        wake();
        break;
      case "pause":
        if (data.paused && !paused) pausedAt = now();
        if (!data.paused && paused && travel) travel.start += now() - pausedAt;
        paused = data.paused;
        if (paused) cancel();
        wake();
        break;
    }
  }
}
