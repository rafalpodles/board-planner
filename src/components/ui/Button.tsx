"use client";

import { ButtonHTMLAttributes, forwardRef } from "react";

const boxVariants = {
  primary: "bg-primary-solid hover:bg-primary-solid-hover text-on-solid",
  secondary: "bg-transparent hover:bg-bg-hover text-text border border-border",
  danger: "bg-danger-solid hover:bg-danger-solid-hover text-on-solid",
  // A destructive row action: the solid danger button belongs to the dialog it opens
  dangerSecondary: "bg-transparent hover:bg-bg-hover text-danger border border-border",
  ghost: "hover:bg-bg-hover text-text-muted hover:text-text",
  /** A toolbar or filter button that is on; the caller also sets aria-pressed or aria-expanded */
  selected: "bg-primary/10 hover:bg-primary/15 text-primary-on-tint border border-primary",
};

const linkVariants = {
  link: "text-primary",
  linkMuted: "text-text-muted hover:text-text",
  linkDanger: "text-danger",
};

const boxSizes = {
  // 36px is a mouse target — under the 44px iOS minimum, so below sm it grows (BP-365)
  sm: "px-3 py-1.5 text-body-strong min-h-11 sm:min-h-9",
  md: "px-4 py-2 text-body-strong min-h-11",
  lg: "px-6 py-3 text-base font-medium min-h-12",
};

const linkSizes = { sm: "text-meta", md: "text-body", lg: "text-body" };

// The text keeps its own height, so a link sits in a line of text or a tight row; below sm only the
// area a finger can hit grows, to 44px each way at least. Links closer than that need room of their own.
const LINK =
  "relative rounded-tag hover:underline underline-offset-2 " +
  "after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-full after:min-w-11 " +
  "after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] sm:after:hidden";

type ButtonVariant = keyof typeof boxVariants | keyof typeof linkVariants;
type ButtonSize = keyof typeof boxSizes;

const isLink = (variant: ButtonVariant): variant is keyof typeof linkVariants => variant in linkVariants;

export function buttonClasses(variant: ButtonVariant = "primary", size: ButtonSize = "md") {
  const look = isLink(variant)
    ? `${LINK} ${linkVariants[variant]} ${linkSizes[size]}`
    : `rounded-control ${boxVariants[variant]} ${boxSizes[size]}`;
  return `inline-flex items-center justify-center transition-colors ${look}`;
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ variant = "primary", size = "md", className = "", ...props }, ref) => {
    return (
      <button
        ref={ref}
        className={`${buttonClasses(variant, size)}
          focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary
          disabled:opacity-50 disabled:pointer-events-none
          ${className}`}
        {...props}
      />
    );
  }
);

Button.displayName = "Button";
