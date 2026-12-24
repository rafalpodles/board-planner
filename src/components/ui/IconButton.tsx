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
  xs: { box: "size-11 sm:size-6", overlay: "size-6" },
  sm: { box: "size-11 sm:size-9", overlay: "size-9" },
  md: { box: "size-11", overlay: "size-11" },
};

const OVERLAY =
  "relative after:absolute after:left-1/2 after:top-1/2 after:size-11 after:-translate-x-1/2 " +
  "after:-translate-y-1/2 after:content-[''] sm:after:hidden";

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  "aria-label": string;
  variant?: keyof typeof variants;
  /** 24, 36 or 44px to a pointer */
  size?: keyof typeof sizes;
  /**
   * How it reaches 44px below sm. `box` grows the button itself, so neighbours make room. `overlay`
   * keeps its drawn size and widens only the area a finger hits: for one button alone in a dense
   * row or card, never for two side by side, whose areas would overlap.
   */
  touchTarget?: "box" | "overlay";
  round?: boolean;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  (
    { variant = "ghost", size = "sm", touchTarget = "box", round = false, type = "button", className = "", ...props },
    ref
  ) => (
    <button
      ref={ref}
      type={type}
      className={`focus-ring outline-primary inline-flex shrink-0 items-center justify-center transition-colors
        disabled:opacity-50 disabled:pointer-events-none aria-disabled:cursor-not-allowed aria-disabled:opacity-50
        ${round ? "rounded-full" : "rounded-control"} ${variants[variant]} ${sizes[size][touchTarget]}
        ${touchTarget === "overlay" ? OVERLAY : ""} ${className}`}
      {...props}
    />
  )
);

IconButton.displayName = "IconButton";
