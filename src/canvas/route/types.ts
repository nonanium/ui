import type { ReactNode } from "react";

import type { CanvasNode } from "../types.js";

export type RoutePortDef = {
  id: string;
  label?: string;
  // Value type for typed connections; "any" (the default) connects to everything.
  type?: string;
  optional?: boolean;
};

export type RouteParamDef = {
  key: string;
  label: string;
  kind: "text" | "number" | "select" | "code" | "boolean";
  default?: string | number | boolean;
  options?: { value: string; label?: string }[];
  placeholder?: string;
};

export type RouteNodeData = {
  part: string;
  label?: string;
  params: Record<string, unknown>;
};

export type RouteEmitContext = {
  node: CanvasNode<RouteNodeData>;
  params: Record<string, unknown>;
  // Upstream reference for a port; several connections are merged by the target.
  input: (port?: string) => string;
  inputs: (port?: string) => string[];
  // Reference this node's output is known by downstream.
  output: (port?: string) => string;
  target: RouteTarget;
};

// A string defines the first output; a record defines outputs by port id.
// Sink parts return the result statement instead.
export type RouteEmitter = (
  context: RouteEmitContext,
) => string | Record<string, string>;

export type RoutePart = {
  type: string;
  label: string;
  description?: string;
  category?: string;
  icon?: ReactNode;
  // Each side is split evenly between its ports; one port covers the whole side.
  inputs?: RoutePortDef[];
  outputs?: RoutePortDef[];
  params?: RouteParamDef[];
  sink?: boolean;
  // Emitters keyed by target id.
  compile?: Record<string, RouteEmitter>;
};

export type RouteFragment = {
  // Absent for the graph output rail.
  node?: CanvasNode<RouteNodeData>;
  reference: string;
  code: string;
};

export type RouteTarget = {
  id: string;
  label: string;
  reference: (node: string, port: string) => string;
  merge: (references: string[]) => string;
  // Reference for data entering from the input rail.
  input: string;
  // Result statement for data reaching the output rail.
  output: (reference: string) => string;
  assemble: (
    definitions: RouteFragment[],
    results: Omit<RouteFragment, "reference">[],
  ) => string;
};

export type RouteDiagnostic = { node?: string; message: string };
