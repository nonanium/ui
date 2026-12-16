import { useMemo, useState } from "react";
import {
  Button,
  Input,
  Markdown,
  NativeSelect,
  NativeSelectOption,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@nonanium/ui";
import {
  buildMeshTopology,
  CanvasControls,
  CanvasMinimap,
  compileRoute,
  dataflowParts,
  luaTarget,
  MeshGraph,
  MeshSettings,
  MeshToolbar,
  ROUTE_INPUT,
  ROUTE_OUTPUT,
  RouteGraph,
  sqlTarget,
  useCanvas,
  useCanvasSelector,
  useRouteCanvas,
  useRoutePresets,
  type CanvasEdge,
  type CanvasNode,
  type MeshCandidate,
  type MeshEdgeData,
  type MeshNodeData,
  type RouteBoundary,
  type RouteNodeData,
} from "@nonanium/ui/canvas";

const topics = {
  Physics: [
    "Gravity",
    "Springs",
    "Damping",
    "Momentum",
    "Friction",
    "Orbits",
    "Collisions",
    "Energy",
    "Waves",
    "Pendulums",
    "Inertia",
    "Torque",
  ],
  Graphs: [
    "Nodes",
    "Edges",
    "Degree",
    "Paths",
    "Cycles",
    "Trees",
    "Forests",
    "Spanning",
    "Cliques",
    "Bridges",
    "Hubs",
  ],
  Music: [
    "Tempo",
    "Harmony",
    "Rhythm",
    "Timbre",
    "Chords",
    "Scales",
    "Melody",
    "Mood",
    "Keys",
    "Dynamics",
  ],
  Design: [
    "Colour",
    "Contrast",
    "Spacing",
    "Grids",
    "Motion",
    "Type",
    "Hierarchy",
    "Balance",
    "Icons",
  ],
  Data: [
    "Tables",
    "Queries",
    "Filters",
    "Joins",
    "Indexes",
    "Schemas",
    "Pipelines",
    "Streams",
    "Caches",
    "Batches",
  ],
};

// Deterministic pseudo-random similarity, so the map looks the same on every load.
function noise(a: string, b: string) {
  let h = 2166136261;
  for (const c of a < b ? a + b : b + a)
    h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return ((h >>> 0) % 1000) / 1000;
}

// Generated cover art: a two-tone gradient with a ring, unique per id.
function cover(id: string) {
  const hue = Math.floor(noise(id, "hue") * 360);
  const turn = Math.floor(noise("turn", id) * 360);
  const ring = 18 + Math.floor(noise(id, "ring") * 22);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><defs><linearGradient id="g" gradientTransform="rotate(${turn} .5 .5)"><stop offset="0" stop-color="hsl(${hue} 70% 55%)"/><stop offset="1" stop-color="hsl(${(hue + 70) % 360} 65% 25%)"/></linearGradient></defs><rect width="96" height="96" fill="url(#g)"/><circle cx="48" cy="48" r="${ring}" fill="none" stroke="hsl(${(hue + 180) % 360} 80% 80%)" stroke-width="6" opacity=".8"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

// Five radar axes; members of a group share a profile with some spread.
function scores(id: string, group: string) {
  return [0, 1, 2, 3, 4].map((axis) =>
    Math.min(
      1,
      Math.max(
        0.05,
        noise(group, `axis${axis}`) * 0.8 +
          (noise(id, `axis${axis}`) - 0.5) * 0.45,
      ),
    ),
  );
}

const meshNodes: CanvasNode<MeshNodeData>[] = Object.entries(topics).flatMap(
  ([group, labels]) =>
    labels.map((label) => ({
      id: label,
      position: { x: 0, y: 0 },
      data: { label, group, image: cover(label), scores: scores(label, group) },
    })),
);
const candidates: MeshCandidate[] = meshNodes.flatMap((a, i) =>
  meshNodes.slice(i + 1).map((b) => {
    const same = a.data.group === b.data.group;
    return {
      source: a.id,
      target: b.id,
      similarity: same
        ? 0.45 + noise(a.id, b.id) * 0.5
        : noise(a.id, b.id) * 0.42,
      coverage: 0.4 + noise(b.id, a.id) * 0.6,
    };
  }),
);
const meshEdges = buildMeshTopology(
  meshNodes.map((n) => n.id),
  candidates,
  { localMin: 0.45, backboneMin: 0.2 },
).edges;

const words = [
  "Signal",
  "Vector",
  "Kernel",
  "Lattice",
  "Prism",
  "Orbit",
  "Cipher",
  "Delta",
  "Echo",
  "Flux",
  "Glyph",
  "Helix",
  "Ion",
  "Jet",
  "Karma",
  "Lumen",
];

// Synthetic map with `count` nodes in topic clusters, for trying the solver at scale.
function largeMesh(count: number) {
  const groups = Math.round(Math.sqrt(count) / 2);
  const nodes: CanvasNode<MeshNodeData>[] = Array.from(
    { length: count },
    (_, i) => {
      const group = `Topic ${(i % groups) + 1}`;
      const label = `${words[i % words.length]} ${Math.floor(i / words.length) + 1}`;
      const id = `n${i}`;
      return {
        id,
        position: { x: 0, y: 0 },
        data: { label, group, image: cover(id), scores: scores(id, group) },
      };
    },
  );
  const candidates: MeshCandidate[] = [];
  nodes.forEach((node, i) => {
    for (let k = 1; k <= 6; k++) {
      // Mostly neighbours in the same topic, sometimes a distant one.
      const far = noise(node.id, String(k)) < 0.02;
      const step = far
        ? 1 + Math.floor(noise(String(k), node.id) * (count - 1))
        : groups * (1 + Math.floor(noise(node.id, `s${k}`) * 40));
      const j = (i + step) % count;
      if (j === i) continue;
      candidates.push({
        source: node.id,
        target: nodes[j].id,
        similarity: far
          ? noise(node.id, nodes[j].id) * 0.4
          : 0.45 + noise(node.id, nodes[j].id) * 0.5,
        coverage: 0.4 + noise(nodes[j].id, node.id) * 0.6,
      });
    }
  });
  const edges = buildMeshTopology(
    nodes.map((n) => n.id),
    candidates,
    { localMin: 0.45, backboneMin: 0.2 },
  ).edges;
  return { nodes, edges };
}

const meshSizes = {
  topics: "52 topics",
  "2000": "2,000 nodes",
  "5000": "5,000 nodes",
} as const;
type MeshSize = keyof typeof meshSizes;

function MeshShowcase() {
  const [size, setSize] = useState<MeshSize>("topics");
  const [search, setSearch] = useState("");
  const [mode, setMode] = useState<"highlight" | "hide">("highlight");
  const [focus, setFocus] = useState<CanvasNode<MeshNodeData> | null>(null);

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-xl font-semibold">Mesh</h2>
      <p className="text-sm text-muted-foreground">
        A partial backbone mesh: reciprocal nearest neighbours inside each
        topic, joined by a spanning-forest backbone. Drag a node to move it on
        its own, hover to light up links, and double-click a node to explore its
        local graph. Similar nodes are grouped into detected communities
        (resolution and colour live in the settings panel). Zoom in to see
        artwork, glows and radar charts. Drag the open area inside a community
        outline to move it; nearby corners can yield on contact. The strongest
        links stay visible; hover or select a node to reveal its other
        connections. At intermediate zoom, thicker lines bundle links between
        neighborhoods. Zoom farther out to see whole communities, or click a
        community in the overview to zoom in.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          className="w-40"
          value={size}
          onChange={(e) => {
            setSize(e.target.value as MeshSize);
            setFocus(null);
          }}
        >
          {Object.entries(meshSizes).map(([value, label]) => (
            <NativeSelectOption key={value} value={value}>
              {label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <Input
          className="w-56"
          placeholder="Find a node"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <NativeSelect
          className="w-48"
          value={mode}
          onChange={(e) => setMode(e.target.value as "highlight" | "hide")}
        >
          <NativeSelectOption value="highlight">
            Highlight matches
          </NativeSelectOption>
          <NativeSelectOption value="hide">Hide other nodes</NativeSelectOption>
        </NativeSelect>
        {focus && (
          <Button variant="outline" onClick={() => setFocus(null)}>
            Leave local graph of {focus.data.label}
          </Button>
        )}
      </div>
      <MeshDemo
        key={size}
        size={size}
        search={search}
        mode={mode}
        focus={focus?.id ?? null}
        onFocus={setFocus}
      />
    </section>
  );
}

function MeshDemo({
  size,
  search,
  mode,
  focus,
  onFocus,
}: {
  size: MeshSize;
  search: string;
  mode: "highlight" | "hide";
  focus: string | null;
  onFocus: (node: CanvasNode<MeshNodeData>) => void;
}) {
  const [graph] = useState(() =>
    size === "topics"
      ? { nodes: meshNodes, edges: meshEdges }
      : largeMesh(Number(size)),
  );
  const store = useCanvas<MeshNodeData, MeshEdgeData>({
    ...graph,
    minZoom: 0.05,
  });
  return (
    <MeshGraph
      store={store}
      className="h-140 rounded-lg border"
      search={search}
      searchMode={mode}
      focus={focus}
      depth={2}
      persistKey={`showcase-mesh-${size}`}
      defaultCommunities
      onNodeActivate={onFocus}
    >
      <MeshToolbar />
      <MeshSettings />
      <CanvasControls history={false} />
      <CanvasMinimap />
    </MeshGraph>
  );
}

const routeNodes: CanvasNode<RouteNodeData>[] = [
  {
    id: "users",
    position: { x: 0, y: 0 },
    data: { part: "table", params: { table: "users" } },
  },
  {
    id: "admins",
    position: { x: 0, y: 150 },
    data: { part: "table", params: { table: "admins" } },
  },
  {
    id: "active",
    position: { x: 320, y: 40 },
    data: {
      part: "filter",
      params: { field: "status", operator: "=", value: "active" },
    },
  },
  {
    id: "adult",
    position: { x: 640, y: 0 },
    data: {
      part: "branch",
      params: { field: "age", operator: ">=", value: "18" },
    },
  },
  {
    id: "newest",
    position: { x: 980, y: -80 },
    data: { part: "sort", params: { field: "created_at", descending: true } },
  },
  {
    id: "top",
    position: { x: 1280, y: -80 },
    data: { part: "limit", params: { count: 10 } },
  },
  {
    id: "adults",
    position: { x: 1580, y: -60 },
    data: { part: "output", params: { name: "newest_adults" } },
  },
  {
    id: "minors",
    position: { x: 980, y: 160 },
    data: { part: "output", params: { name: "minors" } },
  },
  {
    id: "count",
    position: { x: 640, y: 260 },
    data: { part: "count", params: {} },
  },
  {
    id: "total",
    position: { x: 980, y: 300 },
    data: { part: "output", params: { name: "active_total" } },
  },
];
const routeEdges: CanvasEdge[] = [
  {
    id: "r1",
    source: "users",
    sourcePort: "out",
    target: "active",
    targetPort: "in",
  },
  {
    id: "r2",
    source: "admins",
    sourcePort: "out",
    target: "active",
    targetPort: "in",
  },
  {
    id: "r3",
    source: "active",
    sourcePort: "out",
    target: "adult",
    targetPort: "in",
  },
  {
    id: "r4",
    source: "adult",
    sourcePort: "true",
    target: "newest",
    targetPort: "in",
  },
  {
    id: "r5",
    source: "newest",
    sourcePort: "out",
    target: "top",
    targetPort: "in",
  },
  {
    id: "r6",
    source: "top",
    sourcePort: "out",
    target: "adults",
    targetPort: "in",
  },
  {
    id: "r7",
    source: "adult",
    sourcePort: "false",
    target: "minors",
    targetPort: "in",
  },
  {
    id: "r8",
    source: "active",
    sourcePort: "out",
    target: "count",
    targetPort: "in",
  },
  {
    id: "r9",
    source: "count",
    sourcePort: "out",
    target: "total",
    targetPort: "in",
  },
];

const edgeNodes: CanvasNode<RouteNodeData>[] = [
  {
    id: "active",
    position: { x: 0, y: 0 },
    data: {
      part: "filter",
      params: { field: "status", operator: "=", value: "active" },
    },
  },
  {
    id: "adult",
    position: { x: 320, y: 0 },
    data: {
      part: "filter",
      params: { field: "age", operator: ">=", value: "18" },
    },
  },
  {
    id: "newest",
    position: { x: 640, y: 0 },
    data: { part: "sort", params: { field: "created_at", descending: true } },
  },
  {
    id: "top",
    position: { x: 960, y: 0 },
    data: { part: "limit", params: { count: 10 } },
  },
];
const edgeEdges: CanvasEdge[] = [
  {
    id: "e1",
    source: ROUTE_INPUT,
    sourcePort: "rail",
    target: "active",
    targetPort: "in",
  },
  {
    id: "e2",
    source: "active",
    sourcePort: "out",
    target: "adult",
    targetPort: "in",
  },
  {
    id: "e3",
    source: "adult",
    sourcePort: "out",
    target: "newest",
    targetPort: "in",
  },
  {
    id: "e4",
    source: "newest",
    sourcePort: "out",
    target: "top",
    targetPort: "in",
  },
  {
    id: "e5",
    source: "top",
    sourcePort: "out",
    target: ROUTE_OUTPUT,
    targetPort: "rail",
  },
];
const rows = { id: "rail", type: "rows" };

function RouteShowcase() {
  const [io, setIo] = useState<"edges" | "nodes">("edges");
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <h2 className="text-xl font-semibold">Route</h2>
      <p className="text-sm text-muted-foreground">
        Drag parts from the picker onto the graph, then drag from an output dot
        to an input dot to connect them. Connections are typed (rows or numbers)
        and can't form cycles. With canvas-edge I/O, rows enter from the left
        edge and only what reaches the right edge is returned. Save the
        selection, or the whole graph, as a preset that keeps node positions.
      </p>
      <NativeSelect
        className="w-72"
        value={io}
        onChange={(e) => setIo(e.target.value as "edges" | "nodes")}
      >
        <NativeSelectOption value="edges">
          Input and output on canvas edges
        </NativeSelectOption>
        <NativeSelectOption value="nodes">
          Input and output nodes
        </NativeSelectOption>
      </NativeSelect>
      {io === "edges" ? (
        <RouteDemo
          key="edges"
          nodes={edgeNodes}
          edges={edgeEdges}
          boundary={{ input: rows, output: rows }}
        />
      ) : (
        <RouteDemo key="nodes" nodes={routeNodes} edges={routeEdges} />
      )}
    </section>
  );
}

function RouteDemo({
  nodes: initialNodes,
  edges: initialEdges,
  boundary,
}: {
  nodes: CanvasNode<RouteNodeData>[];
  edges: CanvasEdge[];
  boundary?: RouteBoundary;
}) {
  const store = useRouteCanvas(dataflowParts, {
    nodes: initialNodes,
    edges: initialEdges,
    boundary,
  });
  const presets = useRoutePresets("showcase-route-presets");
  const nodes = useCanvasSelector((s) => s.nodes, store);
  const edges = useCanvasSelector((s) => s.edges, store);
  const compiled = useMemo(
    () =>
      [luaTarget, sqlTarget].map((target) => ({
        target,
        ...compileRoute({ nodes, edges }, dataflowParts, target),
      })),
    [nodes, edges],
  );

  return (
    <>
      <RouteGraph
        store={store}
        parts={dataflowParts}
        presets={presets}
        className="h-140 rounded-lg border"
        fitViewOnMount
      >
        <CanvasControls />
        <CanvasMinimap />
      </RouteGraph>
      <Tabs defaultValue="lua">
        <TabsList>
          {compiled.map(({ target }) => (
            <TabsTrigger key={target.id} value={target.id}>
              {target.label}
            </TabsTrigger>
          ))}
        </TabsList>
        {compiled.map(({ target, code, diagnostics }) => (
          <TabsContent
            key={target.id}
            value={target.id}
            className="flex min-w-0 flex-col gap-2"
          >
            {diagnostics.map((d, i) => (
              <p key={i} className="text-sm text-destructive">
                {d.message}
              </p>
            ))}
            <div className="overflow-x-auto [contain:inline-size]">
              <Markdown content={"```" + target.id + "\n" + code + "```"} />
            </div>
          </TabsContent>
        ))}
      </Tabs>
    </>
  );
}

export { MeshShowcase, RouteShowcase };
