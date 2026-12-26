import { useState } from "react";
import { Badge, Button, Input } from "@nonanium/ui";
import {
  Canvas,
  CanvasControls,
  CanvasMinimap,
  CanvasNodeCard,
  CanvasPort,
  traverseCanvas,
  useCanvas,
  useCanvasDetail,
  useCanvasSelector,
  type CanvasDocument,
  type CanvasEdge,
  type CanvasNode,
  type CanvasStore,
} from "@nonanium/ui/canvas";

type Step = {
  label: string;
  kind: "trigger" | "action" | "branch";
  inputs?: string[];
  outputs?: string[];
  url?: string;
};

const workflowNodes: CanvasNode<Step>[] = [
  {
    id: "webhook",
    position: { x: 0, y: 120 },
    data: { label: "Webhook", kind: "trigger", outputs: ["out"] },
  },
  {
    id: "fetch",
    position: { x: 260, y: 90 },
    data: {
      label: "HTTP request",
      kind: "action",
      inputs: ["in"],
      outputs: ["out"],
      url: "https://api.example.com",
    },
  },
  {
    id: "check",
    position: { x: 580, y: 110 },
    data: {
      label: "If status = 200",
      kind: "branch",
      inputs: ["in"],
      outputs: ["true", "false"],
    },
  },
  {
    id: "save",
    position: { x: 860, y: 20 },
    data: { label: "Save to database", kind: "action", inputs: ["in"] },
  },
  {
    id: "alert",
    position: { x: 860, y: 220 },
    data: { label: "Send alert", kind: "action", inputs: ["in"] },
  },
];

const workflowEdges: CanvasEdge[] = [
  {
    id: "e1",
    source: "webhook",
    sourcePort: "out",
    target: "fetch",
    targetPort: "in",
  },
  {
    id: "e2",
    source: "fetch",
    sourcePort: "out",
    target: "check",
    targetPort: "in",
  },
  {
    id: "e3",
    source: "check",
    sourcePort: "true",
    target: "save",
    targetPort: "in",
  },
  {
    id: "e4",
    source: "check",
    sourcePort: "false",
    target: "alert",
    targetPort: "in",
  },
];

const notes = [
  "Index",
  "Canvas",
  "Graphs",
  "Layouts",
  "Ports",
  "Zoom",
  "Themes",
  "Undo",
];
const noteNodes: CanvasNode<{ label: string }>[] = notes.map((label, i) => {
  const angle = (i / (notes.length - 1)) * Math.PI * 2;
  return {
    id: label,
    data: { label },
    position:
      i === 0
        ? { x: 0, y: 0 }
        : { x: Math.cos(angle) * 220, y: Math.sin(angle) * 160 },
  };
});
const noteEdges: CanvasEdge[] = [
  ...notes
    .slice(1)
    .map((label) => ({ id: `Index-${label}`, source: "Index", target: label })),
  { id: "Canvas-Zoom", source: "Canvas", target: "Zoom" },
  { id: "Graphs-Layouts", source: "Graphs", target: "Layouts" },
];

function StepNode({ id, step }: { id: string; step: Step }) {
  const [url, setUrl] = useState(step.url);
  const outputs = step.outputs ?? [];

  return (
    <CanvasNodeCard className="flex w-52 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{step.label}</span>
        <Badge variant="secondary">{step.kind}</Badge>
      </div>
      {url !== undefined && (
        <Input value={url} onChange={(event) => setUrl(event.target.value)} />
      )}
      {step.inputs?.map((port) => (
        <CanvasPort key={port} id={port} type="target" />
      ))}
      {outputs.map((port, i) => (
        <CanvasPort
          key={port}
          id={port}
          type="source"
          style={
            outputs.length > 1
              ? { top: `${((i + 1) / (outputs.length + 1)) * 100}%` }
              : undefined
          }
          title={`${id}.${port}`}
        />
      ))}
    </CanvasNodeCard>
  );
}

export function CanvasShowcase() {
  const workflow = useCanvas<Step>({
    nodes: workflowNodes,
    edges: workflowEdges,
  });
  const graph = useCanvas<{ label: string }>({
    nodes: noteNodes,
    edges: noteEdges,
  });

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-xl font-semibold">Canvas</h2>
      <p className="text-sm text-muted-foreground">
        Drag or scroll to pan, Ctrl+scroll or pinch to zoom, and Shift-drag to
        box-select. Drag from an output port to an input to connect. Delete
        removes the selection, and Ctrl+Z / Ctrl+Shift+Z undo and redo. In the
        free-form graph, drag a line onto a port, onto a card or off the canvas.
      </p>
      <FreeformGraph />
      <Canvas
        store={workflow}
        className="h-120 rounded-lg border"
        fitViewOnMount
        edgeArrows
        renderNode={(node) => <StepNode id={node.id} step={node.data} />}
      >
        <CanvasControls />
        <CanvasMinimap />
      </Canvas>
      <Canvas
        store={graph}
        className="h-96 rounded-lg border"
        fitViewOnMount
        edgePath="straight"
        renderNode={(node, { selected }) => (
          <div
            className={`relative size-4 cursor-grab rounded-full ${selected ? "bg-primary" : "bg-muted-foreground"}`}
          >
            <span className="absolute top-5 left-1/2 -translate-x-1/2 text-xs whitespace-nowrap text-muted-foreground">
              {node.data.label}
            </span>
          </div>
        )}
      >
        <CanvasControls history={false} />
      </Canvas>
    </section>
  );
}

type Station = { label: string; outputs: { id: string; label: string }[] };
const stations: CanvasDocument<Station> = {
  nodes: [
    {
      id: "A",
      position: { x: 0, y: 0 },
      data: {
        label: "Export",
        outputs: [
          { id: "proof", label: "Proof" },
          { id: "original", label: "Original" },
        ],
      },
    },
    {
      id: "B",
      position: { x: 340, y: 0 },
      data: {
        label: "Review",
        outputs: [{ id: "return", label: "Return for edits" }],
      },
    },
  ],
  edges: [
    {
      id: "proof",
      source: "A",
      sourcePort: "proof",
      target: "B",
      targetPort: "in",
    },
    {
      id: "original",
      source: "A",
      sourcePort: "original",
      target: "B",
      targetPort: "in",
    },
    {
      id: "return",
      source: "B",
      sourcePort: "return",
      target: "A",
      targetPort: "in",
    },
  ],
};

function StationCard({ node }: { node: CanvasNode<Station> }) {
  const detailed = useCanvasDetail(0.75);
  const exporting = node.id === "A";
  return (
    <CanvasNodeCard className="w-48 p-0">
      <div className="flex items-center gap-2 px-3 py-2 font-medium">
        <Badge variant="secondary">{node.id}</Badge>
        {node.data.label}
        <CanvasPort id="in" type="target" side={exporting ? "top" : "left"} />
      </div>
      {node.data.outputs.map(({ id, label }, i) => (
        <div
          key={id}
          className={`border-t px-4 py-1.5 text-sm text-muted-foreground ${exporting ? "relative text-right" : ""}`}
        >
          {detailed ? label : `Output ${i + 1}`}
          <CanvasPort
            id={id}
            type="source"
            side={exporting ? "right" : "top"}
            title={label}
          />
        </div>
      ))}
    </CanvasNodeCard>
  );
}

function FreeformGraph() {
  const store: CanvasStore<Station> = useCanvas<Station>({
    ...stations,
    onEdgeDrop: (edge, drop) => {
      const { nodes, edges } = store.getState();
      const rest = edges.filter((e) => e.id !== edge.id);
      const next =
        drop.type === "remove"
          ? rest
          : drop.type === "reconnect"
            ? [
                ...rest,
                {
                  ...edge,
                  [drop.end]: drop.node,
                  [`${drop.end}Port`]: drop.port,
                },
              ]
            : [
                ...rest,
                { ...edge, target: drop.node, targetPort: "in" },
                {
                  ...edge,
                  id: crypto.randomUUID(),
                  source: drop.node,
                  sourcePort: nodes.find((n) => n.id === drop.node)!.data
                    .outputs[0].id,
                },
              ];
      store.setDocument({ nodes, edges: next });
    },
    isValidEdgeDrop: (_, drop) =>
      drop.type !== "insert" ||
      !!store.getState().nodes.find((n) => n.id === drop.node)?.data.outputs
        .length,
  });
  const selection = useCanvasSelector((s) => s.selection, store);
  const nodes = useCanvasSelector((s) => s.nodes, store);
  const edges = useCanvasSelector((s) => s.edges, store);
  const a = nodes.find((n) => n.id === "A");
  const upstream = traverseCanvas({ nodes, edges }, selection.nodes, {
    maxDepth: 4,
  });
  const wrapped = a?.data.outputs[0].label !== "Proof";
  function edit(outputs: Station["outputs"]) {
    if (a) store.updateNode(a.id, { ...a, data: { ...a.data, outputs } });
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto font-medium">Free-form graph</h3>
        <Button
          size="sm"
          variant="outline"
          disabled={!a}
          onClick={() => {
            if (!a) return;
            const n = a.data.outputs.length + 1;
            edit([
              ...a.data.outputs,
              { id: `copy-${n}`, label: `Copy ${n - 2}` },
            ]);
          }}
        >
          Add output
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!a}
          onClick={() => {
            if (a)
              edit(
                a.data.outputs.map((output) =>
                  output.id !== "proof"
                    ? output
                    : {
                        ...output,
                        label: wrapped
                          ? "Proof"
                          : "Proof with crop marks and color calibration bars",
                      },
                ),
              );
          }}
        >
          {wrapped && a ? "Shorten label" : "Wrap label"}
        </Button>
      </div>
      <Canvas
        store={store}
        className="h-112 rounded-lg border"
        fitViewOnMount
        edgeArrows
        renderNode={(node) => <StationCard node={node} />}
        edgeDropLabel={(_, drop) =>
          drop.type === "remove"
            ? "Remove connection"
            : drop.type === "insert"
              ? `Put ${drop.node} in between`
              : `${drop.end === "target" ? "Lead to" : "Start from"} ${drop.node}`
        }
        edgeStyle={(edge) =>
          edge.source === "B" ? { dash: "5 4" } : undefined
        }
      >
        <CanvasControls />
        <div
          data-canvas-overlay=""
          className="absolute right-4 bottom-4 text-xs text-muted-foreground"
        >
          {selection.nodes.size
            ? `Upstream of ${[...selection.nodes].join(", ")}: ${[...upstream].filter((id) => !selection.nodes.has(id)).join(", ") || "none"}`
            : "Select a card to see upstream nodes"}
        </div>
      </Canvas>
    </div>
  );
}
