import type { LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { useNonaniumSettings } from "../settings.js";

export type IconProps = ComponentProps<"svg"> & { size?: number | string };
export type Icon = (props: IconProps) => ReactNode;

/** Pair a Lucide icon with its Pierre glyph. `filled` replaces the glyph when `fill` is set. */
export function createIcon(
  Lucide: LucideIcon,
  glyph: () => ReactNode,
  filled = glyph,
): Icon {
  return function Icon({ size = 16, ...props }) {
    const { settings } = useNonaniumSettings();
    if (settings.iconSet !== "pierre") return <Lucide size={size} {...props} />;

    const { fill, ...rest } = props;
    const labelled =
      "role" in rest || "aria-label" in rest || "aria-labelledby" in rest;
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden={labelled ? undefined : true}
        {...rest}
        fill="currentColor"
      >
        {fill && fill !== "none" ? filled() : glyph()}
      </svg>
    );
  };
}
