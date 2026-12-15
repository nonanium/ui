import * as React from "react";
import { Popover as PopoverPrimitive } from "@base-ui/react/popover";

import { cn } from "../lib/utils.js";
import { anchoredOverlayRecipes } from "./control-variants.js";
import { OverlayContext, useOverlayRoot } from "../hooks/use-overlay-back.js";
import { useSafeAreaCollisionPadding } from "../hooks/use-safe-area.js";
import {
  MobileDrawerContext,
  MobileDrawerHandle,
  MobileDrawerInset,
  mobileDrawerRecipes,
  useMobileDrawer,
} from "./mobile-drawer.js";

function Popover({
  mobileDrawer,
  ...props
}: PopoverPrimitive.Root.Props & { mobileDrawer?: boolean }) {
  const drawer = useMobileDrawer(mobileDrawer);
  const { overlay, ...backProps } = useOverlayRoot(props);
  return (
    <OverlayContext value={overlay}>
      <MobileDrawerContext value={drawer}>
        <PopoverPrimitive.Root
          data-slot="popover"
          {...props}
          modal={drawer || props.modal}
          {...backProps}
        />
      </MobileDrawerContext>
    </OverlayContext>
  );
}

function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

function PopoverContent({
  className,
  children,
  align = "center",
  alignOffset = 0,
  side = "bottom",
  sideOffset = 4,
  collisionPadding,
  anchor,
  disableAnchorTracking,
  portalProps,
  ...props
}: PopoverPrimitive.Popup.Props &
  Pick<
    PopoverPrimitive.Positioner.Props,
    | "align"
    | "alignOffset"
    | "side"
    | "sideOffset"
    | "collisionPadding"
    | "anchor"
    | "disableAnchorTracking"
  > & {
    portalProps?: PopoverPrimitive.Portal.Props;
  }) {
  const safeAreaCollisionPadding = useSafeAreaCollisionPadding();
  const drawer = React.useContext(MobileDrawerContext);

  return (
    <PopoverPrimitive.Portal {...portalProps}>
      {drawer && (
        <PopoverPrimitive.Backdrop className={mobileDrawerRecipes.backdrop} />
      )}
      <PopoverPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding ?? safeAreaCollisionPadding}
        anchor={anchor}
        disableAnchorTracking={disableAnchorTracking}
        className={cn("isolate z-50", drawer && mobileDrawerRecipes.positioner)}
      >
        <PopoverPrimitive.Popup
          data-slot="popover-content"
          data-drawer={drawer || undefined}
          className={cn(
            drawer
              ? cn(
                  mobileDrawerRecipes.popup,
                  "z-50 flex flex-col gap-2.5 px-4 pb-4 text-sm",
                )
              : cn(
                  anchoredOverlayRecipes.popover,
                  "z-50 flex w-72 flex-col gap-2.5 border-0! bg-popover bg-none! p-2.5 text-sm shadow-md outline-hidden duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:fill-mode-forwards",
                ),
            className,
          )}
          {...props}
        >
          {drawer && <MobileDrawerHandle />}
          {children}
          {drawer && (
            // Base UI only traps focus in a modal popover that has a close part.
            <PopoverPrimitive.Close className="sr-only focus-visible:not-sr-only">
              Close
            </PopoverPrimitive.Close>
          )}
          {drawer && <MobileDrawerInset />}
        </PopoverPrimitive.Popup>
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  );
}

function PopoverHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="popover-header"
      className={cn("flex flex-col gap-0.5 text-sm", className)}
      {...props}
    />
  );
}

function PopoverTitle({ className, ...props }: PopoverPrimitive.Title.Props) {
  return (
    <PopoverPrimitive.Title
      data-slot="popover-title"
      className={cn("font-heading font-medium", className)}
      {...props}
    />
  );
}

function PopoverDescription({
  className,
  ...props
}: PopoverPrimitive.Description.Props) {
  return (
    <PopoverPrimitive.Description
      data-slot="popover-description"
      className={cn("text-muted-foreground", className)}
      {...props}
    />
  );
}

export {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
};
