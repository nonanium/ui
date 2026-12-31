# Nonanium UI

```sh
pnpm install https://github.com/nonanium/ui/releases/latest/download/nonanium-ui.tgz
```

To use `@nonanium/ui/excalidraw`, also install its optional peer dependency `@excalidraw/excalidraw`.

## Icons

Import icons from `@nonanium/ui/icons`. They use Lucide's names and draw either Lucide or Pierre, whichever `settings.iconSet` says. `ThemeCustomizer` has the switch, or call `updateSettings({ iconSet: "pierre" })`. Pass `defaults={{ iconSet: "pierre" }}` to `NonaniumSettingsProvider` to start with Pierre. Lucide is the default. Icons Pierre doesn't have are drawn to match in `src/icons/drawn.tsx`.

## Free-form graphs

Use `Canvas` from `@nonanium/ui/canvas` for graphs that don't compile. See the [interactive example](apps/showcase/src/CanvasShowcase.tsx). Route keeps its own typed connections and cycle checks.

- Initialize `useCanvas({ nodes, edges, onBeforeChange, onChange, onSelectionChange })` once. Use `store.setDocument` for later replacements and `store.updateNode` for individual edits. Return `false` from `onBeforeChange` to veto a proposed document, including undo or redo. `onChange` receives accepted documents. Treat snapshots as immutable.
- Supply `renderNode(node, { selected })`. Omit fixed dimensions and place `CanvasPort` inside each labelled row. Keep port IDs unique within the node and stable across renames. The default connector compares both node and port IDs at each end. It allows return paths but rejects exact duplicates and self-loops.
- Pass `onEdgeDrop(edge, drop)` to let people drag edges. `drop` says what they mean: `reconnect` one end to a port, `insert` a node between both ends, or `remove` when it lands off the canvas. The app applies it. Reject drops with `isValidEdgeDrop`, lock edges with `isEdgeDraggable` and name the drop with the `edgeDropLabel` prop of `Canvas`. Give content that lies on an edge `data-canvas-edge={edge.id}`, so dragging it drags the edge.
- Call `useCanvasDetail(0.75)` inside a card component to switch detail at 75% zoom. Keep ports mounted in both views. Add `CanvasControls`, `CanvasMinimap`, or custom `data-canvas-overlay` children as needed.
- `traverseCanvas(store.getState(), selection.nodes, { maxDepth: 3 })` returns the roots and upstream node IDs within three hops, visiting each node once. Use `direction: "downstream"` to follow outgoing links. Pass the result to `store.fitView({ nodes })` to frame it without changing the document.
