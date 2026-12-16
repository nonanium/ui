// Run after pnpm build:js. Use an alternate compiled mesh directory to compare releases.
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const n = Number(process.argv[3] ?? 10000);
if (!Number.isSafeInteger(n) || n < 1)
  throw new RangeError("Expected a positive integer node count");
const dir = resolve(process.argv[2] ?? "dist/canvas/mesh");
const { meshRuntime } = await import(pathToFileURL(resolve(dir, "runtime.js")));
const { CommunityRegions } = await import(
  pathToFileURL(resolve(dir, "regions.js"))
);
const { defaultMeshLayout: layout } = await import(
  pathToFileURL(resolve(dir, "simulation.js"))
);
const groups = Math.ceil(n / 50);
const members = Array.from({ length: groups }, () => []);
const group = Int32Array.from({ length: n }, (_, i) => Math.floor(i / 50));
const nodes = Array.from(group, (g, i) => {
  members[g].push(i);
  return { id: String(i), data: {} };
});
const radius = new Float64Array(n).fill(7);
const x = Float64Array.from(group, (g, i) => (g % 20) * 240 + (i % 10) * 24);
const y = Float64Array.from(
  group,
  (g, i) => Math.floor(g / 20) * 180 + Math.floor((i % 50) / 10) * 24,
);
const ls = Int32Array.from({ length: n * 3 }, (_, k) => k % n);
const lt = ls.map((i, k) => (i + 1 + Math.floor(k / n)) % n);
const graph = {
  type: "graph",
  layout,
  communities: true,
  preservePositions: true,
  group,
  groupNames: members.map((_, g) => String(g)),
  radius,
  ls,
  lt,
  neighborhood: new Int32Array(n).fill(-1),
  priority: new Uint8Array(),
  pinned: new Uint8Array(n),
  lsim: new Float64Array(ls.length).fill(0.8),
  lrank: new Float64Array(ls.length).fill(0.7),
  lback: new Uint8Array(ls.length),
};
function measure(label, step) {
  const times = [];
  const hash = createHash("sha256");
  for (let i = 0; i < 80; i++) {
    const start = performance.now();
    const result = step(i);
    if (i >= 20) times.push(performance.now() - start);
    if (result.x) {
      hash.update(result.x);
      hash.update(result.y);
    } else
      hash.update(
        JSON.stringify(result.map(({ region }) => region.shape.contours)),
      );
  }
  times.sort((a, b) => a - b);
  console.log(
    label,
    "median",
    ((times[29] + times[30]) / 2).toFixed(3),
    "p95",
    times[56].toFixed(3),
    "ms",
    hash.digest("hex").slice(0, 16),
  );
}
// Advance exactly one worker tick per pointer sample, excluding the scheduling delay.
const timer = globalThis.setTimeout;
let step;
globalThis.setTimeout = (fn) => {
  step = fn;
  return 1;
};
for (const type of ["drag", "drag-group"]) {
  let frame;
  const scope = {
    postMessage(data) {
      if (data.type === "error") throw Error(data.message);
      if (data.type === "tick") frame = data;
    },
  };
  meshRuntime(scope, 8, 12);
  const send = (data) => scope.onmessage({ data });
  send({ ...graph, x: x.slice(), y: y.slice() });
  step();
  measure(type, (i) => {
    send({
      type,
      start: i === 0,
      index: 0,
      group: 0,
      x: 3 * i,
      y: 25 * Math.sin(i / 8),
      grabX: 0,
      grabY: 0,
      still: false,
    });
    step();
    return frame;
  });
}
globalThis.setTimeout = timer;
// Measure hull/clip computation, not browser painting.
globalThis.Path2D = class {
  arc() {}
  moveTo() {}
  lineTo() {}
  closePath() {}
};
const regions = new CommunityRegions();
const engine = {
  geometry: 0,
  x: x.slice(),
  y: y.slice(),
  groupX: [],
  groupY: [],
};
const input = {
  nodes,
  group,
  members,
  radius,
  hidden: new Uint8Array(n),
  es: [],
  et: [],
  edges: [],
};
measure("contact outlines", (i) => {
  for (const j of members[0]) engine.x[j] = x[j] + i * 2;
  engine.geometry++;
  regions.prepare(1, false, engine, input, false, false);
  return regions.displayed;
});
