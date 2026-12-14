import type { CanvasEdge } from "../types.js";
import type { MeshEdgeData } from "./simulation.js";

export type MeshCandidate = {
  source: string;
  target: string;
  // 0..1
  similarity: number;
  // 0..1 evidence coverage; defaults to 1.
  coverage?: number;
};

export type MeshTopologyOptions = {
  // Reciprocal neighbours kept per node.
  k?: number;
  // Minimum similarity for a mutual (local) edge.
  localMin?: number;
  // Minimum similarity for a backbone edge; defaults to localMin.
  backboneMin?: number;
  backbone?: boolean;
  // Extra connectors per mutual group, without making any group a hub.
  connectors?: number;
  minCoverage?: number;
  coverageExponent?: number;
};

class Components {
  private parent: number[];
  count: number;
  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
    this.count = size;
  }
  root(i: number): number {
    while (this.parent[i] !== i) {
      this.parent[i] = this.parent[this.parent[i]];
      i = this.parent[i];
    }
    return i;
  }
  join(a: number, b: number) {
    const ra = this.root(a);
    const rb = this.root(b);
    if (ra === rb) return false;
    this.parent[rb] = ra;
    this.count--;
    return true;
  }
}

// Partial backbone mesh: reciprocal kNN edges, a spanning-forest backbone that links the
// resulting islands, then a few extra connectors per group (as in Gamma's similarity graph).
export function buildMeshTopology(
  nodes: string[],
  candidates: MeshCandidate[],
  {
    k = 4,
    localMin = 0.45,
    backboneMin,
    backbone = true,
    connectors = 3,
    minCoverage = 0.25,
    coverageExponent = 1,
  }: MeshTopologyOptions = {},
): {
  edges: CanvasEdge<MeshEdgeData>[];
  mutualComponents: number;
  components: number;
} {
  const index = new Map(nodes.map((id, i) => [id, i]));
  const floor = backbone
    ? Math.min(backboneMin ?? localMin, localMin)
    : localMin;
  const pairs = candidates
    .filter(
      (c) =>
        c.similarity > 0 &&
        c.similarity >= floor &&
        (c.coverage ?? 1) >= minCoverage &&
        index.has(c.source) &&
        index.has(c.target) &&
        c.source !== c.target,
    )
    .map((c) => {
      const coverage = c.coverage ?? 1;
      return {
        ...c,
        coverage,
        a: index.get(c.source)!,
        b: index.get(c.target)!,
        ranking: c.similarity * coverage ** coverageExponent,
        mutual: false,
      };
    })
    .sort(
      (p, q) =>
        q.ranking - p.ranking ||
        q.similarity - p.similarity ||
        q.coverage - p.coverage ||
        `${p.source}${p.target}`.localeCompare(`${q.source}${q.target}`),
    );

  const selected = new Array<number>(nodes.length).fill(0);
  const components = new Components(nodes.length);
  for (const pair of pairs) {
    if (pair.similarity < localMin) continue;
    const left = selected[pair.a] < k;
    const right = selected[pair.b] < k;
    selected[pair.a] += Number(left);
    selected[pair.b] += Number(right);
    pair.mutual = left && right;
    if (pair.mutual) components.join(pair.a, pair.b);
  }
  const mutualComponents = components.count;
  const groups = nodes.map((_, i) => components.root(i));

  const linkMin = backboneMin ?? localMin;
  const kinds = pairs.map((pair): MeshEdgeData["kind"] | null =>
    pair.mutual
      ? "mutual"
      : backbone &&
          pair.similarity >= linkMin &&
          components.join(pair.a, pair.b)
        ? "backbone"
        : null,
  );

  if (backbone && connectors > 0) {
    const degree = new Array<number>(nodes.length).fill(0);
    const linked = new Set<string>();
    const key = (a: number, b: number) => `${Math.min(a, b)}:${Math.max(a, b)}`;
    pairs.forEach((pair, i) => {
      const [a, b] = [groups[pair.a], groups[pair.b]];
      if (a !== b && kinds[i] && !linked.has(key(a, b))) {
        linked.add(key(a, b));
        degree[a]++;
        degree[b]++;
      }
    });
    pairs.forEach((pair, i) => {
      const [a, b] = [groups[pair.a], groups[pair.b]];
      if (
        a === b ||
        kinds[i] ||
        pair.similarity < linkMin ||
        linked.has(key(a, b))
      )
        return;
      const [low, high] = [
        Math.min(degree[a], degree[b]),
        Math.max(degree[a], degree[b]),
      ];
      // Either group may still need connectors, but neither may become a hub.
      if (low >= connectors || high >= 2 * connectors) return;
      kinds[i] = "backbone";
      linked.add(key(a, b));
      degree[a]++;
      degree[b]++;
    });
  }

  const edges = pairs.flatMap((pair, i) => {
    const kind = kinds[i];
    if (!kind) return [];
    return [
      {
        id: `${pair.source}~${pair.target}`,
        source: pair.source,
        target: pair.target,
        data: {
          similarity: pair.similarity,
          coverage: pair.coverage,
          ranking: pair.ranking,
          kind,
        },
      },
    ];
  });
  return { edges, mutualComponents, components: components.count };
}
