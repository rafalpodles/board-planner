"use client";

import { useEffect, useState } from "react";
import { hasMoreBelow } from "@/lib/scroll-fade";

export function useMoreBelow(scroller: HTMLElement | null): boolean {
  const [moreBelow, setMoreBelow] = useState(false);

  useEffect(() => {
    if (!scroller) return;
    const measure = () => setMoreBelow(hasMoreBelow(scroller));
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    // Content grows inside a box of fixed height, so the children are watched too
    const observeBoxes = () => {
      if (!resize) return;
      resize.disconnect();
      resize.observe(scroller);
      for (const child of Array.from(scroller.children)) resize.observe(child);
    };
    const swapped = new MutationObserver(() => {
      observeBoxes();
      measure();
    });

    observeBoxes();
    swapped.observe(scroller, { childList: true });
    scroller.addEventListener("scroll", measure, { passive: true });
    measure();
    return () => {
      resize?.disconnect();
      swapped.disconnect();
      scroller.removeEventListener("scroll", measure);
    };
  }, [scroller]);

  return scroller ? moreBelow : false;
}
