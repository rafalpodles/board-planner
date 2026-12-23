"use client";

import { ButtonHTMLAttributes, forwardRef } from "react";

const variants = {
  primary: "bg-primary-solid hover:bg-primary-solid-hover text-white",
  secondary: "bg-transparent hover:bg-bg-hover text-text border border-border",
  danger: "bg-danger-solid hover:bg-danger-solid-hover text-white",
  // A destructive row action: the solid danger button belongs to the dialog it opens
  dangerSecondary: "bg-transparent hover:bg-bg-hover text-danger border border-border",
  ghost: "hover:bg-bg-hover text-text-muted hover:text-text",
};

const sizes = {
  // 36px is a mouse target — under the 44px iOS minimum, so below sm it grows (BP-365)
  sm: "px-3 py-1.5 text-sm min-h-11 sm:min-h-[36px]",
  md: "px-4 py-2 text-sm min-h-[44px]",
  lg: "px-6 py-3 text-base min-h-[48px]",
};

export function buttonClasses(variant: keyof typeof variants = "primary", size: keyof typeof sizes = "md") {
  return `inline-flex items-center justify-center rounded-lg font-medium transition-colors ${variants[variant]} ${sizes[size]}`;
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: keyof typeof variants;
  size?: keyof typeof sizes;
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
