// Groups similar nodes: Louvain modularity communities over weighted links.
export type MeshCommunityLink = {
  source: number;
  target: number;
  weight: number;
};

// Returns a community index per node, numbered by size (0 is the largest); higher resolution gives more, smaller groups.
export function detectMeshCommunities(
  count: number,
  links: readonly MeshCommunityLink[],
  resolution = 1,
): Int32Array {
  let membership = Int32Array.from({ length: count }, (_, i) => i);
  let n = count;
  let max = 0;
  let edges = links.filter(({ source, target, weight }) => {
    if (
      !Number.isInteger(source) ||
      source < 0 ||
      source >= count ||
      !Number.isInteger(target) ||
      target < 0 ||
      target >= count ||
      source === target ||
      !Number.isFinite(weight) ||
      weight <= 0
    )
      return false;
    max = Math.max(max, weight);
    return true;
  });
  if (!edges.length) return membership;
  // Scaling all weights equally preserves modularity and keeps the total finite.
  edges = edges.map((edge) => ({ ...edge, weight: edge.weight / max }));
  let total = 0;
  for (const edge of edges) total += edge.weight;

  for (let level = 0; level < 32; level++) {
    // CSR adjacency of the current (possibly aggregated) graph, with self-loops kept as node weight.
    const start = new Int32Array(n + 1);
    const self = new Float64Array(n);
    for (const l of edges) {
      if (l.source === l.target) self[l.source] += l.weight;
      else {
        start[l.source + 1]++;
        start[l.target + 1]++;
      }
    }
    for (let i = 0; i < n; i++) start[i + 1] += start[i];
    const fill = start.slice(0, n);
    const adj = new Int32Array(start[n]);
    const weight = new Float64Array(start[n]);
    const strength = new Float64Array(n);
    for (const l of edges) {
      if (l.source === l.target) {
        strength[l.source] += 2 * l.weight;
        continue;
      }
      adj[fill[l.source]] = l.target;
      weight[fill[l.source]++] = l.weight;
      adj[fill[l.target]] = l.source;
      weight[fill[l.target]++] = l.weight;
      strength[l.source] += l.weight;
      strength[l.target] += l.weight;
    }

    const community = Int32Array.from({ length: n }, (_, i) => i);
    const tot = strength.slice();
    const toward = new Float64Array(n);
    const touched: number[] = [];
    const m2 = 2 * total;
    let moved = false;
    // Local moving: each node joins the neighbouring community with the best modularity gain.
    for (let pass = 0; pass < 64; pass++) {
      let changes = 0;
      for (let i = 0; i < n; i++) {
        const own = community[i];
        for (let p = start[i]; p < start[i + 1]; p++) {
          const c = community[adj[p]];
          if (weight[p] === 0) continue;
          if (toward[c] === 0) touched.push(c);
          toward[c] += weight[p];
        }
        tot[own] -= strength[i];
        const k = strength[i] * resolution;
        const tolerance = strength[i] * 1e-12;
        const current = toward[own] - (tot[own] * k) / m2;
        let best = own;
        let gain = current;
        for (const c of touched) {
          const g = toward[c] - (tot[c] * k) / m2;
          if (
            g > current + tolerance &&
            (g > gain + tolerance || (g >= gain - tolerance && c < best))
          ) {
            gain = g;
            best = c;
          }
        }
        tot[best] += strength[i];
        for (const c of touched) toward[c] = 0;
        touched.length = 0;
        if (best !== own) {
          community[i] = best;
          changes++;
        }
      }
      if (!changes) break;
      moved = true;
    }
    if (!moved) break;

    // Aggregate: each community becomes one node.
    const ids = renumber(community);
    let size = 0;
    for (const id of ids) size = Math.max(size, id + 1);
    for (let i = 0; i < membership.length; i++)
      membership[i] = ids[membership[i]];
    const merged = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      if (self[i]) {
        const key = ids[i] * size + ids[i];
        merged.set(key, (merged.get(key) ?? 0) + self[i]);
      }
      for (let p = start[i]; p < start[i + 1]; p++) {
        const j = adj[p];
        if (j < i) continue;
        const [a, b] = ids[i] < ids[j] ? [ids[i], ids[j]] : [ids[j], ids[i]];
        merged.set(a * size + b, (merged.get(a * size + b) ?? 0) + weight[p]);
      }
    }
    edges = [...merged].map(([key, w]) => ({
      source: Math.floor(key / size),
      target: key % size,
      weight: w,
    }));
    if (size === n) break;
    n = size;
  }
  return renumber(membership);
}

// Renumbers labels 0..k-1, largest group first, ties by first appearance.
function renumber(labels: Int32Array) {
  const counts = new Map<number, { size: number; first: number }>();
  labels.forEach((label, i) => {
    const entry = counts.get(label);
    if (entry) entry.size++;
    else counts.set(label, { size: 1, first: i });
  });
  const order = [...counts].sort(
    ([, a], [, b]) => b.size - a.size || a.first - b.first,
  );
  const id = new Map(order.map(([label], i) => [label, i]));
  return Int32Array.from(labels, (label) => id.get(label)!);
}
