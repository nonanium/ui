export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
export type Rect = Point & Size;
export type Viewport = { x: number; y: number; zoom: number };

export type PortType = "source" | "target";
export type PortSide = "left" | "right" | "top" | "bottom";
export type CanvasEdgePath = "bezier" | "straight" | "step";

export type CanvasNode<N = unknown> = {
  id: string;
  position: Point;
  data: N;
  // Fixed size; nodes without one size to their content.
  width?: number;
  height?: number;
};

export type CanvasEdge<E = unknown> = {
  id: string;
  source: string;
  target: string;
  sourcePort?: string;
  targetPort?: string;
  path?: CanvasEdgePath;
  data?: E;
};

export type CanvasConnection = {
  source: string;
  target: string;
  sourcePort?: string;
  targetPort?: string;
};

export type CanvasDocument<N = unknown, E = unknown> = {
  nodes: CanvasNode<N>[];
  edges: CanvasEdge<E>[];
};

// `length` is the port's extent along its side, used to spread edges on wide ports.
export type MeasuredPort = Point & {
  type: PortType;
  side: PortSide;
  length: number;
};
export type MeasuredNode = Size & { ports: Record<string, MeasuredPort> };

export type CanvasSelection = {
  nodes: ReadonlySet<string>;
  edges: ReadonlySet<string>;
};

export type PendingConnection = {
  node: string;
  port: string;
  type: PortType;
  side: PortSide;
  point: Point;
  pointer: Point;
};

// What releasing a dragged edge would do: move one end to a port, put a node between both ends or remove the edge.
export type CanvasEdgeDrop =
  | { type: "reconnect"; end: PortType; node: string; port: string }
  | { type: "insert"; node: string }
  | { type: "remove" };

export type DraggedEdge = {
  id: string;
  pointer: Point;
  // Null snaps back.
  drop: CanvasEdgeDrop | null;
};

export type CanvasState<N = unknown, E = unknown> = CanvasDocument<N, E> & {
  viewport: Viewport;
  size: Size;
  selection: CanvasSelection;
  measured: Readonly<Record<string, MeasuredNode>>;
  marquee: Rect | null;
  connection: PendingConnection | null;
  edgeDrag: DraggedEdge | null;
  // Nodes currently held by a pointer drag.
  dragging: ReadonlySet<string>;
  canUndo: boolean;
  canRedo: boolean;
};

// A whole canvas edge acting as one port: the left rail feeds edges in, the right rail takes them out.
export type CanvasRail = { id: string; label?: string };
export type CanvasRails = { left?: CanvasRail; right?: CanvasRail };
