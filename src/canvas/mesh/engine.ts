import {
  meshRuntime,
  type MeshRuntimeMessage,
  type MeshRuntimeScope,
} from "./runtime.js";
import type { MeshLayout } from "./simulation.js";

export type MeshGraphInput = {
  ids: string[];
  x: Float64Array;
  y: Float64Array;
  radius: Float64Array;
  group: Int32Array;
  groupNames: string[];
  pinned: Uint8Array;
  ls: Int32Array;
  lt: Int32Array;
  lsim: Float64Array;
  lrank: Float64Array;
  lback: Uint8Array;
  layout: MeshLayout;
  communities: boolean;
  reheat?: number;
  keepAlpha?: boolean;
  rearrange?: boolean;
  // Indices to repair locally instead of reheating the whole map.
  local?: number[];
};

// Runs the layout in a Web Worker, or on the main thread in short slices when workers are unavailable.
export class MeshEngine {
  index = new Map<string, number>();
  x: Float64Array = new Float64Array(0);
  y: Float64Array = new Float64Array(0);
  radius: Float64Array = new Float64Array(0);
  // False while freshly rearranged positions are pending.
  ready = false;
  onTick: (settled: boolean) => void = () => {};

  private scope: MeshRuntimeScope | null = null;
  private worker: Worker | null = null;
  private watchdog = 0;
  private graph: Omit<MeshGraphInput, "ids"> | null = null;
  private frozen = false;
  private paused = false;
  private held = new Map<number, boolean>();
  private revision = 0;
  private request = 0;
  private acknowledged = 0;
  private disposed = false;

  constructor() {
    let url: string | undefined;
    try {
      const source = `(${meshRuntime.toString()})(self, 12)`;
      url = URL.createObjectURL(
        new Blob([source], { type: "text/javascript" }),
      );
      const worker = new Worker(url);
      worker.onmessage = ({ data }: MessageEvent<MeshRuntimeMessage>) => {
        if (this.disposed || this.worker !== worker) return;
        if (data.type === "ack" && data.request > this.acknowledged) {
          this.acknowledged = data.request;
          clearTimeout(this.watchdog);
          this.watchdog = 0;
          this.watch();
        }
        this.receive(data);
      };
      worker.onerror = () => this.fallback();
      this.worker = worker;
    } catch {
      this.fallback();
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  }

  private fallback() {
    if (this.disposed || this.scope) return;
    this.worker?.terminate();
    this.worker = null;
    clearTimeout(this.watchdog);
    const scope: MeshRuntimeScope = {
      onmessage: null,
      postMessage: (message) => this.receive(message),
    };
    meshRuntime(scope, 6);
    this.scope = scope;
    if (!this.graph) return;
    this.send({ type: "pause", paused: this.paused });
    this.send({ type: "freeze", frozen: this.frozen });
    this.send({
      type: "graph",
      ...this.graph,
      x: this.x.slice(),
      y: this.y.slice(),
      rearrange: !this.ready,
    });
    for (const [index, released] of this.held) {
      this.send({
        type: "drag",
        index,
        x: this.x[index],
        y: this.y[index],
        start: true,
      });
      if (released) this.send({ type: "release", index });
    }
  }

  private receive(data: MeshRuntimeMessage) {
    if (
      this.disposed ||
      data.type !== "tick" ||
      data.revision !== this.revision
    )
      return;
    this.x = data.x;
    this.y = data.y;
    this.ready = true;
    if (data.settled)
      for (const [index, released] of this.held)
        if (released) this.held.delete(index);
    this.onTick(data.settled);
  }

  private send(message: Record<string, unknown>) {
    if (this.disposed) return;
    const data = { ...message, revision: this.revision };
    if (this.scope) return this.scope.onmessage?.({ data });
    this.worker!.postMessage({ ...data, request: ++this.request });
    this.watch();
  }

  private watch() {
    // Track command progress, not ticks, and leave the timeout armed while work is pending.
    if (!this.watchdog && this.acknowledged < this.request)
      this.watchdog = window.setTimeout(() => this.fallback(), 4000);
  }

  setGraph({ ids, ...graph }: MeshGraphInput) {
    this.index = new Map(ids.map((id, i) => [id, i]));
    this.x = graph.x.slice();
    this.y = graph.y.slice();
    this.radius = graph.radius;
    this.graph = graph;
    this.held.clear();
    this.revision++;
    this.ready = !graph.rearrange;
    this.send({
      type: "graph",
      ...graph,
      x: graph.x.slice(),
      y: graph.y.slice(),
    });
  }

  setLayout(
    layout: MeshLayout,
    communities: boolean,
    reheat: number,
    replace = false,
  ) {
    if (this.graph) Object.assign(this.graph, { layout, communities, reheat });
    this.send({ type: "layout", layout, communities, reheat, replace });
  }

  setRadius(radius: Float64Array) {
    if (this.radius === radius) return;
    this.radius = radius;
    if (this.graph) this.graph.radius = radius;
    this.send({ type: "radius", radius });
  }

  setPins(pinned: Uint8Array) {
    if (this.graph) this.graph.pinned = pinned;
    this.send({ type: "pins", pinned });
  }

  setPositions(x: Float64Array, y: Float64Array, local: number[] | null) {
    this.x = x.slice();
    this.y = y.slice();
    this.revision++;
    if (this.graph)
      Object.assign(this.graph, { local: local ?? undefined, reheat: 0.3 });
    this.send({ type: "positions", x, y, local, reheat: 0.3 });
  }

  drag(index: number, x: number, y: number, start = false) {
    this.x[index] = x;
    this.y[index] = y;
    this.held.set(index, false);
    this.revision++;
    this.send({ type: "drag", index, x, y, start });
  }

  release(index: number) {
    this.held.set(index, true);
    this.revision++;
    this.send({ type: "release", index });
  }

  rearrange() {
    this.ready = false;
    this.revision++;
    this.send({ type: "rearrange" });
  }

  freeze(frozen: boolean) {
    this.frozen = frozen;
    this.send({ type: "freeze", frozen });
  }

  pause(paused: boolean) {
    if (this.paused === paused) return;
    this.paused = paused;
    this.send({ type: "pause", paused });
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.watchdog);
    this.worker?.terminate();
    this.scope?.onmessage?.({ data: { type: "pause", paused: true } });
  }
}
