const WIDTHS = {
  narrow: "max-w-content-narrow",
  default: "max-w-content-default",
  wide: "max-w-content-wide",
} as const;

export type PageWidth = keyof typeof WIDTHS;

export function PageContent({ width, children }: { width: PageWidth; children: React.ReactNode }) {
  return (
    <div className="w-full px-6">
      <div className={WIDTHS[width]}>{children}</div>
    </div>
  );
}
