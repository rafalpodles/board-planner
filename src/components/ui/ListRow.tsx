import Link from "next/link";

interface ListRowProps {
  /** Without it the row is a button, for a list whose items open a dialog rather than a page */
  href?: string;
  title: React.ReactNode;
  itemKey?: React.ReactNode;
  status?: React.ReactNode;
  detail?: React.ReactNode;
  meta?: React.ReactNode;
  /** Drawn before everything else, such as a person's avatar */
  leading?: React.ReactNode;
  unread?: boolean;
  onClick?: () => void;
  testId?: string;
}

const ROW =
  "focus-ring flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-control border border-border bg-bg-card px-3 py-2.5 transition-colors hover:bg-bg-hover";

export function ListRow({
  href,
  title,
  itemKey,
  status,
  detail,
  meta,
  leading,
  unread,
  onClick,
  testId,
}: ListRowProps) {
  const row = leading !== undefined ? ROW : `${ROW} sm:flex-nowrap`;
  const parts = (
    <>
      {unread === true && (
        <span className="h-2 w-2 shrink-0 rounded-full bg-primary">
          <span className="sr-only">Unread</span>
        </span>
      )}
      {unread === false && <span aria-hidden className="w-2 shrink-0" />}
      {leading !== undefined && <span className="flex shrink-0 items-center">{leading}</span>}
      {itemKey !== undefined && (
        <span className="shrink-0 whitespace-nowrap font-mono text-key tabular-nums text-text-muted">
          {itemKey}
        </span>
      )}
      {status !== undefined && <span className="flex shrink-0 items-center">{status}</span>}
      <span
        className={`min-w-0 ${leading !== undefined ? "flex-1 basis-24" : "order-last basis-full sm:order-none sm:flex-1 sm:basis-auto"}`}
      >
        <span className={`block truncate text-text ${unread ? "text-body-strong" : "text-body"}`}>
          {title}
        </span>
        {detail !== undefined && (
          <span className="block truncate text-meta text-text-muted">{detail}</span>
        )}
      </span>
      {meta !== undefined && (
        <span className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-1 text-meta text-text-muted">
          {meta}
        </span>
      )}
    </>
  );

  return href ? (
    <Link href={href} onClick={onClick} data-testid={testId} className={row}>
      {parts}
    </Link>
  ) : (
    <button type="button" onClick={onClick} data-testid={testId} className={`${row} w-full cursor-pointer text-left`}>
      {parts}
    </button>
  );
}

export function ListRows({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-col gap-2">{children}</div>;
}
