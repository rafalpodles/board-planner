export interface ScrollMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

const BOTTOM_FADE = "linear-gradient(to bottom, black calc(100% - 28px), transparent)";

// A pixel of slack: a zoomed page reports fractional scrollTop against whole scrollHeight
export function hasMoreBelow({ scrollHeight, scrollTop, clientHeight }: ScrollMetrics): boolean {
  return scrollHeight - scrollTop - clientHeight > 1;
}

// Scrollbars are hidden app-wide, so the fade is what says a box continues
export function bottomFade(moreBelow: boolean): { maskImage?: string; WebkitMaskImage?: string } {
  return moreBelow ? { maskImage: BOTTOM_FADE, WebkitMaskImage: BOTTOM_FADE } : {};
}
