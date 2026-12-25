"use client";

import { ButtonHTMLAttributes, forwardRef } from "react";

const variants = {
  ghost: "text-text-muted not-aria-disabled:hover:bg-bg-hover not-aria-disabled:hover:text-text",
  /** Quiet until pointed at: Remove or Delete beside other row actions */
  dangerGhost: "text-text-muted not-aria-disabled:hover:bg-danger/10 not-aria-disabled:hover:text-danger",
  secondary:
    "border border-border text-text-muted not-aria-disabled:hover:bg-bg-hover not-aria-disabled:hover:text-text",
  primary: "bg-primary-solid text-on-solid not-aria-disabled:hover:bg-primary-solid-hover",
};

const sizes = {
  xs: { box: { sm: "size-11 sm:size-6", md: "size-11 md:size-6" }, overlay: "size-6" },
  sm: { box: { sm: "size-11 sm:size-9", md: "size-11 md:size-9" }, overlay: "size-9" },
  md: { box: { sm: "size-11", md: "size-11" }, overlay: "size-11" },
  lg: { box: { sm: "size-14", md: "size-14" }, overlay: "size-14" },
};

const OVERLAY =
  "relative after:absolute after:left-1/2 after:top-1/2 after:size-11 after:-translate-x-1/2 " +
  "after:-translate-y-1/2 after:content-['']";
const overlayEnds = { sm: "sm:after:hidden", md: "md:after:hidden" };

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  "aria-label": string;
  variant?: keyof typeof variants;
  /** 24, 36 or 44px to a pointer; `lg` is 56px everywhere, for the one action that floats over a page */
  size?: keyof typeof sizes;
  /**
   * How it reaches 44px on a phone. `box` grows the button itself, so neighbours make room. `overlay`
   * keeps its drawn size and widens only the area a finger hits: for a dense row or card with no
   * other control inside those 44px, and with room for them inside any scroller or clipping parent.
   */
  touchTarget?: "box" | "overlay";
  /** The breakpoint from which 44px gives way to its own size; `md` beside a toolbar that turns there */
  compactFrom?: "sm" | "md";
  round?: boolean;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  (
    {
      variant = "ghost",
      size = "sm",
      touchTarget = "box",
      compactFrom = "sm",
      round = false,
      type = "button",
      className = "",
      ...props
    },
    ref
  ) => (
    <button
      ref={ref}
      type={type}
      className={`focus-ring outline-primary inline-flex shrink-0 items-center justify-center transition-colors
        disabled:opacity-50 disabled:pointer-events-none aria-disabled:cursor-not-allowed aria-disabled:opacity-50
        ${round ? "rounded-full" : "rounded-control"} ${variants[variant]}
        ${touchTarget === "overlay" ? `${sizes[size].overlay} ${OVERLAY} ${overlayEnds[compactFrom]}` : sizes[size].box[compactFrom]}
        ${className}`}
      {...props}
    />
  )
);

IconButton.displayName = "IconButton";
