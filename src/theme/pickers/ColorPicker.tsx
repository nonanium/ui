import { useState, type PointerEvent, type ReactNode } from "react";
import { RotateCcw } from "../../icons/index.js";

import { Button } from "../../cmp/button.js";
import { Input } from "../../cmp/input.js";
import { Popover, PopoverContent, PopoverTrigger } from "../../cmp/popover.js";
import { cn } from "../../lib/utils.js";
import {
  COLOR_PICKER_FALLBACK,
  hsvaToRgba,
  resolveCssColor,
  rgbaToHex,
  rgbaToHsva,
  type HsvaColor,
} from "../utils.js";

const CHECKERBOARD =
  "repeating-conic-gradient(color-mix(in srgb,var(--foreground) 18%,transparent) 0 25%,transparent 0 50%) 0 0/8px 8px";

const clampFraction = (value: number) => Math.min(Math.max(value, 0), 1);

function pointerFraction(event: PointerEvent<HTMLDivElement>) {
  const rect = event.currentTarget.getBoundingClientRect();
  return {
    x: clampFraction((event.clientX - rect.left) / rect.width),
    y: clampFraction((event.clientY - rect.top) / rect.height),
  };
}

const ARROW_STEPS: Record<string, { x: number; y: number }> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

function DragSurface({
  className,
  style,
  position,
  onDrag,
  children,
}: {
  className: string;
  style: React.CSSProperties;
  position: { x: number; y: number };
  onDrag: (position: { x: number; y: number }) => void;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "relative touch-none outline-none select-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      style={style}
      tabIndex={0}
      onKeyDown={(event) => {
        const step = ARROW_STEPS[event.key];
        if (!step) return;
        event.preventDefault();
        const size = event.shiftKey ? 0.1 : 0.01;
        onDrag({
          x: clampFraction(position.x + step.x * size),
          y: clampFraction(position.y + step.y * size),
        });
      }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        onDrag(pointerFraction(event));
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          onDrag(pointerFraction(event));
      }}
    >
      {children}
    </div>
  );
}

function Thumb({ x, y, color }: { x: number; y: number; color: string }) {
  return (
    <span
      className="pointer-events-none absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/.35),0_2px_4px_rgb(0_0_0/.3)]"
      style={{ left: `${x * 100}%`, top: `${y * 100}%`, background: color }}
    />
  );
}

/** Inline picker for hosts that supply their own trigger and popover. */
export function ColorPicker({
  initial,
  palette = [],
  allowAlpha = true,
  onColorChange,
}: {
  initial: HsvaColor;
  allowAlpha?: boolean;
  palette?: { color: string; label: string }[];
  onColorChange: (color: string) => void;
}) {
  const [selected, setSelected] = useState(() =>
    allowAlpha ? initial : { ...initial, a: 1 },
  );
  const hsva = allowAlpha ? selected : { ...selected, a: 1 };
  const hex = rgbaToHex(hsvaToRgba(hsva));
  const [draft, setDraft] = useState<string | null>(null);
  const opaque = rgbaToHex(hsvaToRgba({ ...hsva, a: 1 }));

  const change = (next: HsvaColor) => {
    setSelected(next);
    setDraft(null);
    onColorChange(rgbaToHex(hsvaToRgba(next)));
  };

  const applyHex = (value: string) => {
    const digits = value.slice(1);
    const full =
      digits.length <= 4
        ? digits.replace(/./g, (digit) => digit + digit)
        : digits;
    const [r, g, b, a = 255] = (full.match(/../g) ?? []).map((pair) =>
      Number.parseInt(pair, 16),
    );
    change(rgbaToHsva({ r, g, b, a: allowAlpha ? a / 255 : 1 }));
  };

  return (
    <div className="flex flex-col gap-3">
      <DragSurface
        className="aspect-[3/2] w-full rounded-md"
        style={{
          background: `linear-gradient(to top,#000,transparent),linear-gradient(to right,#fff,hsl(${hsva.h} 100% 50%))`,
        }}
        position={{ x: hsva.s, y: 1 - hsva.v }}
        onDrag={({ x, y }) => change({ ...hsva, s: x, v: 1 - y })}
      >
        <Thumb x={hsva.s} y={1 - hsva.v} color={opaque} />
      </DragSurface>
      <DragSurface
        className="h-3 w-full rounded-full"
        style={{
          background:
            "linear-gradient(to right,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00)",
        }}
        position={{ x: hsva.h / 360, y: 0.5 }}
        onDrag={({ x }) => change({ ...hsva, h: Math.min(x * 360, 359.9) })}
      >
        <Thumb x={hsva.h / 360} y={0.5} color={`hsl(${hsva.h} 100% 50%)`} />
      </DragSurface>
      {allowAlpha && (
        <DragSurface
          className="h-3 w-full rounded-full"
          style={{
            background: `linear-gradient(to right,transparent,${opaque}),${CHECKERBOARD}`,
          }}
          position={{ x: hsva.a, y: 0.5 }}
          onDrag={({ x }) => change({ ...hsva, a: Math.round(x * 100) / 100 })}
        >
          <Thumb x={hsva.a} y={0.5} color={hex} />
        </DragSurface>
      )}
      <Input
        aria-label="Hex color"
        value={draft ?? hex}
        spellCheck={false}
        className="font-mono text-xs"
        onChange={(event) => {
          const value = event.currentTarget.value;
          // Hosts can save on dismissal before the input blurs.
          if (!allowAlpha && /^#[0-9a-f]{3,4}$/i.test(value)) {
            applyHex(value);
            setDraft(value);
          } else if (/^#([0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) {
            applyHex(value);
          } else {
            setDraft(value);
          }
        }}
        onBlur={() => {
          if (allowAlpha && draft && /^#[0-9a-f]{3,4}$/i.test(draft))
            applyHex(draft);
          setDraft(null);
        }}
      />
      {palette.length > 0 && (
        <div className="flex min-h-5 flex-wrap gap-1.5">
          {palette.map(({ color, label }) => (
            <button
              key={color}
              type="button"
              title={label}
              aria-label={label}
              className="size-5 rounded-full border border-foreground/20"
              style={{ background: color }}
              onClick={() => applyHex(color)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** Accepts CSS colors, including var() references, and emits hex. */
export function ColorSwatch({
  label,
  color,
  onColorChange,
  onReset,
  canReset,
  palette,
}: {
  label: string;
  color: string;
  onColorChange: (color: string) => void;
  onReset?: () => void;
  canReset?: boolean;
  palette: { color: string; label: string }[];
}) {
  const [initial, setInitial] = useState<HsvaColor | null>(null);

  return (
    <Popover
      open={initial !== null}
      onOpenChange={(open) => {
        if (!open) {
          setInitial(null);
          return;
        }
        const rgba =
          resolveCssColor(color) ?? resolveCssColor(COLOR_PICKER_FALLBACK);
        setInitial(rgba ? rgbaToHsva(rgba) : null);
      }}
    >
      <PopoverTrigger
        render={
          <button
            aria-label={`Edit ${label.toLowerCase()}`}
            title={label}
            className="flex shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
            type="button"
          >
            <span
              className="size-8 shrink-0 rounded-full border border-foreground/20"
              style={{
                background: `linear-gradient(${color},${color}),${CHECKERBOARD}`,
              }}
            />
          </button>
        }
      />
      <PopoverContent className="w-56" disableAnchorTracking>
        {initial && (
          <ColorPicker
            initial={initial}
            palette={palette}
            onColorChange={onColorChange}
          />
        )}
        {onReset && (
          <Button
            variant="ghost"
            size="sm"
            className="w-fit"
            disabled={!canReset}
            onClick={() => {
              onReset();
              setInitial(null);
            }}
          >
            <RotateCcw data-icon="inline-start" />
            Reset
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
}
