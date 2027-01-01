import { COMMUNITY_PADDING } from "./regions.js";
import {
  meshRuntime,
  type MeshRelations,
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
  relations?: MeshRelations;
  preservePositions?: boolean;
  reheat?: number;
  keepAlpha?: boolean;
  rearrange?: boolean;
  // Indices to repair locally instead of reheating the whole map.
  local?: number[];
  // Where every node travels from `x` and `y`, and the nodes that settle once they arrive.
  transition?: {
    x: Float64Array;
    y: Float64Array;
    hanging?: Uint8Array;
    wake: number[];
  };
  // Placed updates repair locally; a restore may also need to reattach saved strays.
  update?: { moved: number[]; restore: boolean };
};

const MAX_HELPERS = 3;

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
  // True while a rearrange streams groups in; they can be drawn but not yet touched.
  placing = false;
  get travelling() {
    return !!this.graph?.transition;
  }
  // Changes with every rearrange; `revealed` lists its placed nodes in appearance order.
  placement = 0;
  revealed: number[] = [];
  // False while the layout is still moving.
  settled = true;
  onTick: (settled: boolean) => void = () => {};
  // `recovered` is true when the layout moved to the main thread and keeps running.
  onError: (error: Error, recovered: boolean) => void = () => {};

  private scope: MeshRuntimeScope | null = null;
  private worker: Worker | null = null;
  private helpers: Worker[] = [];
  private watchdog = 0;
  private paintFrame = 0;
  private blend?: {
    sample: Extract<MeshRuntimeMessage, { type: "tick" }>;
    start?: number;
    duration: number;
  };
  private lastSample = 0;
  private graph: Omit<MeshGraphInput, "ids"> | null = null;
  private frozen = false;
  private paused = false;
  private skeleton = false;
  private held = new Map<number, { released: boolean; still: boolean }>();
  private groupDrag?: {
    group: number;
    x: number;
    y: number;
    grabX: number;
    grabY: number;
    still: boolean;
    originX: Float64Array;
    originY: Float64Array;
  };
  private revision = 0;
  private request = 0;
  private acknowledged = 0;
  private disposed = false;
  private failed = false;

  constructor() {
    let url: string | undefined;
    try {
      const source = `(${meshRuntime.toString()})(self, 12, ${COMMUNITY_PADDING}, true)`;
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
        if (
          !this.disposed &&
          this.worker === worker &&
          data.type === "tick" &&
          !data.settled &&
          !this.paintFrame
        ) {
          this.paintFrame = requestAnimationFrame(() => {
            this.paintFrame = 0;
            if (this.worker !== worker) return;
            try {
              worker.postMessage({ type: "painted" });
            } catch (error) {
              this.fail(error);
            }
          });
        }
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
      this.startHelpers(url, worker);
    } catch (error) {
      this.fail(error);
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  }

  // Spare cores solve groups during a rearrange; the layout worker talks to them directly.
  private startHelpers(url: string, worker: Worker) {
    const cores =
      typeof navigator === "undefined" ? 1 : navigator.hardwareConcurrency || 1;
    const ports: MessagePort[] = [];
    try {
      for (let k = 0; k < Math.min(MAX_HELPERS, cores - 2); k++) {
        const helper = new Worker(url);
        const channel = new MessageChannel();
        helper.postMessage({ type: "helper", port: channel.port2 }, [
          channel.port2,
        ]);
        this.helpers.push(helper);
        ports.push(channel.port1);
      }
    } catch {
      // The layout worker solves every group itself.
    }
    if (ports.length) worker.postMessage({ type: "helpers", ports }, ports);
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
    this.interpolate(Infinity);
    this.worker?.terminate();
    this.worker = null;
    for (const helper of this.helpers) helper.terminate();
    this.helpers = [];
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
    if (!this.ready) this.restartReveal();
    this.send({ type: "pause", paused: this.paused });
    this.send({ type: "freeze", frozen: this.frozen });
    this.send({ type: "skeleton", on: this.skeleton });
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
    for (const [index, { released, still }] of this.held) {
      this.send({
        type: "drag",
        index,
        x: this.x[index],
        y: this.y[index],
        start: true,
        still,
      });
      if (released) this.send({ type: "release", index });
    }
    if (this.groupDrag) this.send({ type: "drag-group", ...this.groupDrag });
  }

  private receive(data: MeshRuntimeMessage) {
    if (data.type === "error") return this.fail(new Error(data.message));
    if (
      this.disposed ||
      data.type !== "tick" ||
      data.revision !== this.revision
    )
      return;
    // Keep the latest pointer position while earlier worker frames arrive.
    for (const [i, held] of this.held) {
      if (held.released) continue;
      const k = data.indices ? data.indices.indexOf(i) : i;
      if (k >= 0) {
        data.x[k] = this.x[i];
        data.y[k] = this.y[i];
      }
    }
    const now = performance.now();
    const interval = now - this.lastSample;
    this.lastSample = data.interpolate ? now : 0;
    this.interpolate(Infinity);
    if (
      data.interpolate &&
      interval > 18 &&
      interval < 100 &&
      !this.frozen &&
      !this.paused
    ) {
      // Draw a partial step now and finish on the next paint without extrapolating.
      this.blend = {
        sample: data,
        duration: Math.min(interval / 2, 20),
      };
    } else this.applySample(data, 1);
    this.groupX = data.groupX;
    this.groupY = data.groupY;
    if (data.geometry !== this.runtimeGeometry) {
      this.runtimeGeometry = data.geometry;
      this.geometry++;
    }
    if (data.revealed) for (const i of data.revealed) this.revealed.push(i);
    this.placing = data.placing;
    this.ready = !data.placing;
    if (!data.travelling && this.graph) this.graph.transition = undefined;
    this.settled = data.settled;
    if (data.settled)
      for (const [index, { released }] of this.held)
        if (released) this.held.delete(index);
    this.onTick(data.settled);
  }

  private applySample(
    data: Extract<MeshRuntimeMessage, { type: "tick" }>,
    fraction: number,
  ) {
    if (!data.indices && fraction === 1) {
      this.x = data.x;
      this.y = data.y;
      return;
    }
    for (let k = 0; k < data.x.length; k++) {
      const i = data.indices?.[k] ?? k;
      if (fraction === 1) {
        this.x[i] = data.x[k];
        this.y[i] = data.y[k];
      } else {
        this.x[i] += (data.x[k] - this.x[i]) * fraction;
        this.y[i] += (data.y[k] - this.y[i]) * fraction;
      }
    }
  }

  interpolate(now: number) {
    const blend = this.blend;
    if (!blend) return false;
    blend.start ??= now;
    const fraction =
      now === Infinity
        ? 1
        : Math.min(
            1,
            0.65 + (0.35 * Math.max(0, now - blend.start)) / blend.duration,
          );
    this.applySample(blend.sample, fraction);
    this.geometry++;
    if (fraction === 1) this.blend = undefined;
    return fraction < 1;
  }

  private send(message: Record<string, unknown>) {
    if (this.disposed) return;
    if (message.type === "graph") this.failed = false;
    if (!this.failed && message.type !== "pause") this.settled = false;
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
    this.blend = undefined;
    this.lastSample = 0;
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
    this.groupDrag = undefined;
    this.revision++;
    this.ready = !graph.rearrange;
    this.placing = false;
    if (graph.rearrange) this.restartReveal();
    this.send({
      type: "graph",
      ...graph,
      x: graph.x.slice(),
      y: graph.y.slice(),
    });
  }

  // Snapshots pair the new topology with the destination, not a frame halfway there.
  resting() {
    const transition = this.graph?.transition;
    if (!transition) return { x: this.x, y: this.y };
    const { x, y, hanging } = transition;
    const pick = (to: Float64Array, live: Float64Array) =>
      to.map((value, i) => (hanging?.[i] ? live[i] : value));
    return { x: pick(x, this.x), y: pick(y, this.y) };
  }

  private finishTransition(pins?: Uint8Array) {
    if (!this.graph?.transition) return;
    const { x, y } = this.resting();
    for (let i = 0; pins && i < pins.length; i++) {
      if (!pins[i]) continue;
      x[i] = this.x[i];
      y[i] = this.y[i];
    }
    this.x = x;
    this.y = y;
    this.graph.transition = undefined;
    this.revision++;
    this.geometry++;
    return { x, y };
  }

  setLayout(layout: MeshLayout, reheat: number) {
    this.finishTransition();
    if (this.graph) Object.assign(this.graph, { layout, reheat });
    this.send({ type: "layout", layout, reheat });
  }

  // Takes effect with the next placement, so nothing moves until then.
  setRelations(relations?: MeshRelations) {
    if (this.graph) this.graph.relations = relations;
    const { settled } = this;
    this.send({ type: "relations", relations });
    this.settled = settled;
  }

  setRadius(radius: Float64Array) {
    if (this.radius === radius) return;
    this.radius = radius;
    this.geometry++;
    if (this.graph) this.graph.radius = radius;
    this.send({ type: "radius", radius });
  }

  setPins(pinned: Uint8Array) {
    const position = this.finishTransition(pinned);
    if (this.graph) this.graph.pinned = pinned;
    this.send({ type: "pins", pinned, position });
  }

  setPositions(x: Float64Array, y: Float64Array, local: number[] | null) {
    this.blend = undefined;
    this.lastSample = 0;
    this.x = x.slice();
    this.y = y.slice();
    this.geometry++;
    this.revision++;
    if (this.graph)
      Object.assign(this.graph, {
        local: local ?? undefined,
        reheat: 0.3,
        transition: undefined,
        update: undefined,
      });
    this.send({
      type: "positions",
      x: x.slice(),
      y: y.slice(),
      local,
      reheat: 0.3,
    });
  }

  drag(index: number, x: number, y: number, start: boolean, still: boolean) {
    this.interpolate(Infinity);
    this.finishTransition();
    this.x[index] = x;
    this.y[index] = y;
    this.geometry++;
    this.held.set(index, { released: false, still });
    if (start) this.revision++;
    this.send({ type: "drag", index, x, y, start, still });
  }

  dragGroup(
    group: number,
    x: number,
    y: number,
    grab: { x: number; y: number },
    still: boolean,
    start: boolean,
  ) {
    if (start) {
      this.interpolate(Infinity);
      this.finishTransition();
      this.lastSample = 0;
      this.revision++;
    }
    const target = { group, x, y, grabX: grab.x, grabY: grab.y, still };
    if (this.worker) {
      // Restart springs from the original grip, not the already displaced frame.
      if (start || !this.groupDrag)
        this.groupDrag = {
          ...target,
          originX: this.x.slice(),
          originY: this.y.slice(),
        };
      else Object.assign(this.groupDrag, target);
    }
    this.send({ type: "drag-group", ...target });
  }

  releaseGroup() {
    this.groupDrag = undefined;
    this.revision++;
    this.send({ type: "release-group" });
  }

  release(index: number) {
    const held = this.held.get(index);
    if (held) held.released = true;
    this.revision++;
    this.send({ type: "release", index });
  }

  private restartReveal() {
    this.placement++;
    this.revealed = [];
  }

  rearrange() {
    this.finishTransition();
    this.blend = undefined;
    this.ready = false;
    this.placing = false;
    this.restartReveal();
    this.revision++;
    this.send({ type: "rearrange" });
  }

  // Zoomed out, simulate each community as a rough skeleton.
  simplify(skeleton: boolean) {
    if (skeleton === this.skeleton) return;
    this.skeleton = skeleton;
    this.send({ type: "skeleton", on: skeleton });
  }

  freeze(frozen: boolean) {
    if (frozen) {
      this.interpolate(Infinity);
      this.finishTransition();
    }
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
    cancelAnimationFrame(this.paintFrame);
    clearTimeout(this.watchdog);
    this.worker?.terminate();
    for (const helper of this.helpers) helper.terminate();
    this.scope?.onmessage?.({ data: { type: "pause", paused: true } });
  }
}
