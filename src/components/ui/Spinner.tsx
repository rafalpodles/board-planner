const SIZES = {
  sm: "h-3.5 w-3.5",
  md: "h-4 w-4",
  lg: "h-6 w-6",
  xl: "h-8 w-8",
} as const;

export function Spinner({
  size = "xl",
  className = "",
}: {
  size?: keyof typeof SIZES;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      data-testid="spinner"
      className={`inline-block shrink-0 animate-spin motion-reduce:animate-none rounded-full border-2 border-current border-t-transparent ${SIZES[size]} ${className}`}
    />
  );
}

export function Loading({
  label = "Loading…",
  size = "xl",
  className = "py-12",
}: {
  label?: string;
  size?: keyof typeof SIZES;
  className?: string;
}) {
  return (
    <div role="status" aria-label={label} className={`flex justify-center ${className}`}>
      <Spinner size={size} className="text-primary" />
      <span className="sr-only">{label}</span>
    </div>
  );
}
