import { COMMUNITY_PADDING } from "./regions.js";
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
  neighborhood: Int32Array;
  priority: Uint8Array;
  groupNames: string[];
  pinned: Uint8Array;
  ls: Int32Array;
  lt: Int32Array;
  lsim: Float64Array;
  lrank: Float64Array;
  lback: Uint8Array;
  layout: MeshLayout;
  communities: boolean;
  overview: boolean;
  preservePositions?: boolean;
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
  groupX: Float64Array = new Float64Array(0);
  groupY: Float64Array = new Float64Array(0);
  geometry = 0;
  private runtimeGeometry = -1;
  // False while freshly rearranged positions are pending.
  ready = false;
  // False while the layout is still moving.
  settled = true;
  onTick: (settled: boolean) => void = () => {};
  // `recovered` is true when the layout moved to the main thread and keeps running.
  onError: (error: Error, recovered: boolean) => void = () => {};

  private scope: MeshRuntimeScope | null = null;
  private worker: Worker | null = null;
  private watchdog = 0;
  private graph: Omit<MeshGraphInput, "ids"> | null = null;
  private frozen = false;
  private paused = false;
  private suspended = false;
  private held = new Map<number, boolean>();
  private revision = 0;
  private request = 0;
  private acknowledged = 0;
  private disposed = false;
  private failed = false;

  constructor() {
    let url: string | undefined;
    try {
      const source = `(${meshRuntime.toString()})(self, 12, ${COMMUNITY_PADDING})`;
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
      worker.onerror = (event) => {
        if (this.worker === worker)
          this.fail(new Error(event.message || "Layout worker failed"));
      };
      worker.onmessageerror = () => {
        if (this.worker === worker)
          this.fail(new Error("Could not read the layout worker response"));
      };
      this.worker = worker;
    } catch (error) {
      this.fail(error);
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  }

  private fail(cause: unknown) {
    if (this.disposed) return;
    const error = cause instanceof Error ? cause : new Error(String(cause));
    if (this.scope) {
      this.failed = true;
      this.settled = true;
    } else {
      this.fallback();
      if (this.failed) return;
    }
    // Notify outside the runtime and after the view has installed its handler.
    const recovered = !this.failed;
    queueMicrotask(() => {
      if (!this.disposed && (!recovered || !this.failed))
        this.onError(error, recovered);
    });
  }

  private fallback() {
    if (this.disposed || this.scope) return;
    this.worker?.terminate();
    this.worker = null;
    clearTimeout(this.watchdog);
    const scope: MeshRuntimeScope = {
      onmessage: null,
      postMessage: (message) => {
        if (message.type === "error") this.fail(new Error(message.message));
        else if (message.type === "tick")
          queueMicrotask(() => this.receive(message));
      },
    };
    meshRuntime(scope, 6, COMMUNITY_PADDING);
    this.runtimeGeometry = -1;
    this.scope = scope;
    if (!this.graph) return;
    this.send({ type: "pause", paused: this.paused || this.suspended });
    this.send({ type: "freeze", frozen: this.frozen });
    this.send({
      type: "graph",
      ...this.graph,
      x: this.x.slice(),
      y: this.y.slice(),
      rearrange: !this.ready,
      preservePositions: this.ready,
      groupX: this.groupX,
      groupY: this.groupY,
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
    if (data.type === "error") return this.fail(new Error(data.message));
    if (
      this.disposed ||
      data.type !== "tick" ||
      data.revision !== this.revision
    )
      return;
    this.x = data.x;
    this.y = data.y;
    this.groupX = data.groupX;
    this.groupY = data.groupY;
    if (data.geometry !== this.runtimeGeometry) {
      this.runtimeGeometry = data.geometry;
      this.geometry++;
    }
    this.ready = true;
    this.settled = data.settled;
    if (data.settled)
      for (const [index, released] of this.held)
        if (released) this.held.delete(index);
    this.onTick(data.settled);
  }

  private send(message: Record<string, unknown>) {
    if (this.disposed) return;
    if (message.type === "graph") this.failed = false;
    if (!this.failed && message.type !== "pause" && message.type !== "overview")
      this.settled = false;
    const data = { ...message, revision: this.revision };
    if (this.scope) return this.scope.onmessage?.({ data });
    try {
      this.worker!.postMessage({ ...data, request: ++this.request });
      this.watch();
    } catch (error) {
      this.fail(error);
    }
  }

  private watch() {
    // Track command progress, not ticks, and leave the timeout armed while work is pending.
    if (!this.watchdog && this.acknowledged < this.request)
      this.watchdog = window.setTimeout(
        () => this.fail(new Error("Layout worker stopped responding")),
        4000,
      );
  }

  setGraph({ ids, ...graph }: MeshGraphInput) {
    this.index = new Map(ids.map((id, i) => [id, i]));
    this.x = graph.x.slice();
    this.y = graph.y.slice();
    this.radius = graph.radius;
    this.graph = graph;
    this.groupX = new Float64Array(graph.groupNames.length);
    this.groupY = new Float64Array(graph.groupNames.length);
    this.runtimeGeometry = -1;
    this.geometry++;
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

  setLayout(layout: MeshLayout, reheat: number) {
    if (this.graph) Object.assign(this.graph, { layout, reheat });
    this.send({ type: "layout", layout, reheat });
  }

  setOverview(overview: boolean) {
    if (!this.graph || this.graph.overview === overview) return;
    this.graph.overview = overview;
    this.send({ type: "overview", overview });
  }

  setRadius(radius: Float64Array) {
    if (this.radius === radius) return;
    this.radius = radius;
    this.geometry++;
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
    this.geometry++;
    this.revision++;
    if (this.graph)
      Object.assign(this.graph, { local: local ?? undefined, reheat: 0.3 });
    this.send({ type: "positions", x, y, local, reheat: 0.3 });
  }

  drag(index: number, x: number, y: number, start = false) {
    if (!this.graph?.communities || this.graph.group[index] < 0) {
      this.x[index] = x;
      this.y[index] = y;
      this.geometry++;
    }
    this.held.set(index, false);
    this.revision++;
    this.send({ type: "drag", index, x, y, start });
  }

  dragGroup(group: number, x: number, y: number, still: boolean) {
    this.revision++;
    this.send({ type: "drag-group", group, x, y, still });
  }

  releaseGroup() {
    this.send({ type: "release-group" });
  }

  release(index: number) {
    this.held.set(index, true);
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
    if (!this.suspended) this.send({ type: "pause", paused });
  }

  // Holds the layout still, e.g. during a drag with reduced motion; separate from pause.
  suspend(suspended: boolean) {
    if (this.suspended === suspended) return;
    this.suspended = suspended;
    if (!this.paused) this.send({ type: "pause", paused: suspended });
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.watchdog);
    this.worker?.terminate();
    this.scope?.onmessage?.({ data: { type: "pause", paused: true } });
  }
}
