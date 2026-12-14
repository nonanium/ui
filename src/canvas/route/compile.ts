import type { CanvasDocument, CanvasEdge, CanvasNode } from "../types.js";
import type {
  RouteDiagnostic,
  RouteFragment,
  RouteNodeData,
  RoutePart,
  RouteTarget,
} from "./types.js";

// Node ids of the canvas-edge rails used as graph input and output.
export const ROUTE_INPUT = "route:input";
export const ROUTE_OUTPUT = "route:output";

export const routeIdentifier = (value: string) =>
  value.replace(/[^A-Za-z0-9_]/g, "_");

export function routePortType(
  part: RoutePart | undefined,
  side: "inputs" | "outputs",
  port?: string,
) {
  const ports = part?.[side] ?? [];
  return (ports.find((p) => p.id === port) ?? ports[0])?.type ?? "any";
}

// Kahn's algorithm; nodes caught in a cycle are returned separately.
export function sortRoute(
  nodes: CanvasNode<RouteNodeData>[],
  edges: CanvasEdge<unknown>[],
) {
  const incoming = new Map(nodes.map((n) => [n.id, 0]));
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) {
    if (!incoming.has(edge.source) || !incoming.has(edge.target)) continue;
    incoming.set(edge.target, incoming.get(edge.target)! + 1);
    outgoing.set(edge.source, [
      ...(outgoing.get(edge.source) ?? []),
      edge.target,
    ]);
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const queue = nodes.filter((n) => incoming.get(n.id) === 0);
  const order: CanvasNode<RouteNodeData>[] = [];
  while (queue.length) {
    const node = queue.shift()!;
    order.push(node);
    for (const next of outgoing.get(node.id) ?? []) {
      incoming.set(next, incoming.get(next)! - 1);
      if (incoming.get(next) === 0) queue.push(byId.get(next)!);
    }
  }
  const placed = new Set(order.map((n) => n.id));
  return { order, cyclic: nodes.filter((n) => !placed.has(n.id)) };
}

export function compileRoute(
  document: CanvasDocument<RouteNodeData, unknown>,
  parts: RoutePart[],
  target: RouteTarget,
): { code: string; diagnostics: RouteDiagnostic[] } {
  const catalogue = new Map(parts.map((p) => [p.type, p]));
  const byId = new Map(document.nodes.map((n) => [n.id, n]));
  const diagnostics: RouteDiagnostic[] = [];
  const definitions: RouteFragment[] = [];
  const results: Omit<RouteFragment, "reference">[] = [];
  const { order, cyclic } = sortRoute(document.nodes, document.edges);
  for (const node of cyclic)
    diagnostics.push({ node: node.id, message: "Part of a cycle" });

  const sourceRef = (edge: CanvasEdge<unknown>) => {
    if (edge.source === ROUTE_INPUT) return target.input;
    const part = catalogue.get(byId.get(edge.source)?.data.part ?? "");
    return target.reference(
      edge.source,
      edge.sourcePort ?? part?.outputs?.[0]?.id ?? "out",
    );
  };

  for (const node of order) {
    const part = catalogue.get(node.data.part);
    const label = node.data.label ?? part?.label ?? node.id;
    if (!part) {
      diagnostics.push({
        node: node.id,
        message: `Unknown part "${node.data.part}"`,
      });
      continue;
    }
    const emit = part.compile?.[target.id];
    if (!emit) {
      diagnostics.push({
        node: node.id,
        message: `${label} can't compile to ${target.label}`,
      });
      continue;
    }

    const firstInput = part.inputs?.[0]?.id ?? "in";
    const firstOutput = part.outputs?.[0]?.id ?? "out";
    const inputs = (port = firstInput) =>
      document.edges
        .filter(
          (e) =>
            e.target === node.id &&
            (e.targetPort ?? firstInput) === port &&
            (byId.has(e.source) || e.source === ROUTE_INPUT),
        )
        .map(sourceRef);
    for (const port of part.inputs ?? []) {
      if (!port.optional && inputs(port.id).length === 0)
        diagnostics.push({
          node: node.id,
          message: `${label}: input "${port.label ?? port.id}" is not connected`,
        });
    }

    const params = Object.fromEntries(
      (part.params ?? []).map((p) => [
        p.key,
        node.data.params[p.key] ?? p.default,
      ]),
    );
    const output = (port = firstOutput) => target.reference(node.id, port);
    const emitted = emit({
      node,
      params,
      inputs,
      input: (port) => target.merge(inputs(port)),
      output,
      target,
    });

    if (part.sink) results.push({ node, code: String(emitted) });
    else if (typeof emitted === "string")
      definitions.push({ node, reference: output(), code: emitted });
    else
      for (const [port, code] of Object.entries(emitted))
        definitions.push({ node, reference: output(port), code });
  }

  if (
    document.edges.some(
      (e) => e.source === ROUTE_INPUT && e.target === ROUTE_OUTPUT,
    )
  )
    diagnostics.push({
      message: "Input and output rails cannot connect directly",
    });

  const reaching = document.edges
    .filter((e) => e.target === ROUTE_OUTPUT && byId.has(e.source))
    .map(sourceRef);
  if (reaching.length)
    results.push({ code: target.output(target.merge(reaching)) });

  return { code: target.assemble(definitions, results), diagnostics };
}
