import type { CanvasDocument } from "./types.js";

// Breadth-first, including the roots at depth zero. Ports distinguish edges, not visits.
export function traverseCanvas(
  { nodes, edges }: CanvasDocument,
  roots: Iterable<string>,
  {
    direction = "upstream",
    maxDepth = Infinity,
  }: {
    direction?: "upstream" | "downstream";
    maxDepth?: number;
  } = {},
): ReadonlySet<string> {
  const neighbors = new Map(nodes.map(({ id }) => [id, new Set<string>()]));
  const upstream = direction === "upstream";
  for (const { source, target } of edges) {
    const from = upstream ? target : source;
    const to = upstream ? source : target;
    if (neighbors.has(to)) neighbors.get(from)?.add(to);
  }

  const visited = new Set<string>();
  let frontier = [...new Set(roots)].filter((id) => neighbors.has(id));
  for (const id of frontier) visited.add(id);
  for (let depth = 1; frontier.length && depth <= maxDepth; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const neighbor of neighbors.get(id)!) {
        if (visited.has(neighbor)) continue;
        visited.add(neighbor);
        next.push(neighbor);
      }
    }
    frontier = next;
  }
  return visited;
}
