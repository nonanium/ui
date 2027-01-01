import { detectMeshCommunities } from "./communities.js";
import { meshPulls, meshRanking, type MeshEdgeData } from "./simulation.js";

type Edge = { data?: MeshEdgeData };
const MIN_NEIGHBORHOOD_COMMUNITY = 16;

export function meshNeighborhoods(
  group: Int32Array,
  members: number[][],
  es: Int32Array,
  et: Int32Array,
  edges: readonly Edge[],
) {
  const neighborhood = new Int32Array(group.length).fill(-1);
  const lists: number[][] = [];
  const localIndex = new Int32Array(group.length);
  members.forEach((list) =>
    list.forEach((id, i) => {
      localIndex[id] = i;
    }),
  );
  const internal: { source: number; target: number; weight: number }[][] =
    members.map(() => []);
  edges.forEach(({ data }, k) => {
    const a = es[k],
      b = et[k],
      g = group[a];
    if (
      g < 0 ||
      g === undefined ||
      g !== group[b] ||
      a === b ||
      !meshPulls(data) ||
      members[g].length < MIN_NEIGHBORHOOD_COMMUNITY
    )
      return;
    const weight = meshRanking(data);
    internal[g].push({
      source: localIndex[a],
      target: localIndex[b],
      weight: weight * weight * (data?.kind === "backbone" ? 0.18 : 1),
    });
  });
  members.forEach((list, g) => {
    if (!internal[g].length) return;
    const membership = detectMeshCommunities(list.length, internal[g], 1.15);
    const sizes = new Uint32Array(list.length);
    for (const id of membership) sizes[id]++;
    if (sizes.filter((size) => size >= 3).length < 2) return;
    const closest = new Int32Array(list.length).fill(-1);
    const best = new Float64Array(list.length);
    const offer = (i: number, j: number, weight: number) => {
      if (
        sizes[membership[i]] >= 3 ||
        sizes[membership[j]] < 3 ||
        weight <= best[i]
      )
        return;
      best[i] = weight;
      closest[i] = membership[j];
    };
    for (const { source, target, weight } of internal[g]) {
      offer(source, target, weight);
      offer(target, source, weight);
    }
    const ids = new Map<number, number>();
    list.forEach((i, k) => {
      const label = closest[k] >= 0 ? closest[k] : membership[k];
      let id = ids.get(label);
      if (id === undefined) {
        ids.set(label, (id = lists.length));
        lists.push([]);
      }
      lists[id].push(i);
      neighborhood[i] = id;
    });
  });

  const ranked = edges
    .flatMap(({ data }, k) => {
      const a = es[k],
        b = et[k];
      return a >= 0 &&
        b >= 0 &&
        a !== b &&
        group[a] >= 0 &&
        group[a] === group[b] &&
        !data?.learned
        ? [
            {
              k,
              a,
              b,
              weight: meshRanking(data),
              backbone: data?.kind === "backbone",
              pulls: meshPulls(data),
            },
          ]
        : [];
    })
    .sort(
      (a, b) =>
        Number(a.backbone) - Number(b.backbone) ||
        b.weight - a.weight ||
        a.k - b.k,
    );
  const priority = new Uint8Array(edges.length).fill(255);
  const localDegree = new Uint8Array(group.length);
  for (const { k, a, b, backbone, weight, pulls } of ranked) {
    priority[k] = 0;
    if (backbone || !weight || !pulls) continue;
    if (localDegree[a] < 3) {
      localDegree[a]++;
      priority[k]++;
    }
    if (localDegree[b] < 3) {
      localDegree[b]++;
      priority[k]++;
    }
  }
  return { neighborhood, lists, priority, ranked };
}

export function meshNeighborhoodLinks(
  { neighborhood, lists, ranked }: ReturnType<typeof meshNeighborhoods>,
  visible: (k: number) => boolean,
) {
  const shown = new Set<number>();
  const degree = new Uint8Array(neighborhood.length);
  const parents = Int32Array.from(neighborhood, (_, i) => i);
  const root = (i: number) => {
    while (parents[i] !== i) i = parents[i] = parents[parents[i]];
    return i;
  };
  const bridges = new Map<number, { a: number; b: number; edges: number[] }>();
  for (const { k, a, b, backbone } of ranked) {
    if (!visible(k)) continue;
    const na = neighborhood[a],
      nb = neighborhood[b];
    if (na !== nb) {
      const lo = Math.min(na, nb),
        hi = Math.max(na, nb);
      const key = lo * lists.length + hi;
      const bundle = bridges.get(key);
      if (bundle) bundle.edges.push(k);
      else bridges.set(key, { a: lo, b: hi, edges: [k] });
      continue;
    }
    const ra = root(a),
      rb = root(b);
    if (ra !== rb) parents[ra] = rb;
    if (ra !== rb || (!backbone && degree[a] < 2 && degree[b] < 2)) {
      shown.add(k);
      degree[a] = Math.min(2, degree[a] + 1);
      degree[b] = Math.min(2, degree[b] + 1);
    }
  }
  const connected = Int32Array.from(lists, (_, i) => i);
  const bridgeDegree = new Uint8Array(lists.length);
  const island = (i: number) => {
    while (connected[i] !== i) i = connected[i] = connected[connected[i]];
    return i;
  };
  const bundles = [...bridges.values()];
  // The strongest edge of a bundle stands for all of it up close.
  const representatives = new Map<number, number[]>();
  for (const { a, b, edges } of bundles) {
    const ra = island(a),
      rb = island(b);
    if (ra === rb && (bridgeDegree[a] >= 2 || bridgeDegree[b] >= 2)) continue;
    connected[ra] = rb;
    bridgeDegree[a] = Math.min(2, bridgeDegree[a] + 1);
    bridgeDegree[b] = Math.min(2, bridgeDegree[b] + 1);
    representatives.set(edges[0], edges);
  }
  return { shown, bundles, representatives };
}
