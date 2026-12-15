import * as React from "react";

import { useIsMobile } from "../hooks/use-mobile.js";
import { OverlayContext } from "../hooks/use-overlay-back.js";

// Set by overlay roots so their content renders as a bottom sheet below the mobile breakpoint.
export const MobileDrawerContext = React.createContext(false);

export function useMobileDrawer(mobileDrawer: boolean | undefined) {
  const isMobile = useIsMobile();
  return mobileDrawer !== false && isMobile;
}

export const mobileDrawerRecipes = {
  backdrop:
    "fixed inset-0 z-50 bg-black/50 duration-200 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
  positioner:
    "fixed! inset-x-0! top-auto! bottom-0! transform-none! pr-[var(--ui-safe-area-right)] pl-[var(--ui-safe-area-left)]",
  popup:
    "w-full! max-w-none! max-h-[80dvh] min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain rounded-t-xl rounded-b-none border-0! bg-popover bg-none! text-popover-foreground shadow-none outline-none duration-200 data-open:animate-in data-open:slide-in-from-bottom data-closed:animate-out data-closed:slide-out-to-bottom",
};

// Drag handle that dismisses the closest drawer popup through the overlay's own close action.
export function MobileDrawerHandle() {
  const overlay = React.useContext(OverlayContext);
  const drag = React.useRef<{ y: number; popup: HTMLElement } | null>(null);

  function release(event: React.PointerEvent, dismiss: boolean) {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    const { popup } = current;
    popup.style.transition = "";
    if (!dismiss || !overlay) {
      popup.style.translate = "";
      return;
    }
    const distance = event.clientY - current.y;
    if (distance < Math.min(120, popup.offsetHeight / 4)) {
      popup.style.translate = "";
      return;
    }
    overlay.close();
    requestAnimationFrame(() => {
      void Promise.allSettled(
        popup.getAnimations().map((animation) => animation.finished),
      ).then(() => {
        popup.style.translate = "";
      });
    });
  }

  return (
    <div
      aria-hidden
      data-slot="mobile-drawer-handle"
      className="sticky top-0 z-10 -mb-1 flex shrink-0 cursor-grab touch-none justify-center bg-popover py-3 active:cursor-grabbing"
      onPointerDown={(event) => {
        const popup = event.currentTarget.closest<HTMLElement>("[data-drawer]");
        if (!popup || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { y: event.clientY, popup };
        popup.style.transition = "none";
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        if (!current) return;
        current.popup.style.translate = `0 ${Math.max(0, event.clientY - current.y)}px`;
      }}
      onPointerUp={(event) => release(event, true)}
      onPointerCancel={(event) => release(event, false)}
    >
      <div className="h-1 w-[100px] rounded-full bg-muted" />
    </div>
  );
}

// Keeps the last row above the home indicator regardless of the consumer's padding.
export function MobileDrawerInset() {
  return (
    <div
      aria-hidden
      className="h-(--ui-safe-area-bottom) shrink-0"
      data-slot="mobile-drawer-inset"
    />
  );
}
