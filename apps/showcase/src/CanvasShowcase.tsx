import { useState } from "react";
import { Badge, Input } from "@nonanium/ui";
import {
  Canvas,
  CanvasControls,
  CanvasMinimap,
  CanvasNodeCard,
  CanvasPort,
  useCanvas,
  type CanvasEdge,
  type CanvasNode,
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
        removes the selection, and Ctrl+Z / Ctrl+Shift+Z undo and redo.
      </p>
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
