import type { HTMLAttributes, ReactNode } from "react";
import { Maximize, Redo2, Undo2, ZoomIn, ZoomOut } from "../icons/index.js";

import { Button } from "../cmp/button.js";
import { Separator } from "../cmp/separator.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../cmp/tooltip.js";
import { cn } from "../lib/utils.js";
import { useCanvasSelector, useCanvasStore } from "./store.js";

export type CanvasControlsProps = {
  history?: boolean;
} & HTMLAttributes<HTMLDivElement>;

export function CanvasControls({
  history = true,
  className,
  ...props
}: CanvasControlsProps) {
  const store = useCanvasStore();
  const canUndo = useCanvasSelector((s) => s.canUndo);
  const canRedo = useCanvasSelector((s) => s.canRedo);

  return (
    <div
      data-canvas-overlay=""
      data-slot="canvas-controls"
      className={cn(
        "absolute bottom-3 left-3 flex flex-col items-center gap-0.5 rounded-lg border bg-card/90 p-1 shadow-sm backdrop-blur-sm",
        className,
      )}
      {...props}
    >
      <Control
        label="Zoom in"
        onClick={() => store.zoomBy(1.25, undefined, { animate: true })}
      >
        <ZoomIn />
      </Control>
      <Control
        label="Zoom out"
        onClick={() => store.zoomBy(0.8, undefined, { animate: true })}
      >
        <ZoomOut />
      </Control>
      <Control
        label="Fit view"
        onClick={() => store.fitView({ animate: true })}
      >
        <Maximize />
      </Control>
      {history && (
        <>
          <Separator className="my-0.5 w-5" />
          <Control
            label="Undo"
            disabled={!canUndo}
            onClick={() => store.undo()}
          >
            <Undo2 />
          </Control>
          <Control
            label="Redo"
            disabled={!canRedo}
            onClick={() => store.redo()}
          >
            <Redo2 />
          </Control>
        </>
      )}
    </div>
  );
}

function Control({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
          >
            {children}
          </Button>
        }
      />
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}
