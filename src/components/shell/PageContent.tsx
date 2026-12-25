const WIDTHS = {
  narrow: "max-w-content-narrow",
  default: "max-w-content-default",
  wide: "max-w-content-wide",
  full: "",
} as const;

export type PageWidth = keyof typeof WIDTHS;

export function PageContent({
  width,
  fill = false,
  children,
}: {
  width: PageWidth;
  /** Takes the height left under the header, for a page that scrolls inside itself (the PM chat) */
  fill?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`w-full px-2 md:px-6 ${fill ? "flex min-h-0 flex-1 flex-col" : ""}`}>
      <div className={`${WIDTHS[width]} ${fill ? "flex min-h-0 w-full flex-1 flex-col" : ""}`}>{children}</div>
    </div>
  );
}
