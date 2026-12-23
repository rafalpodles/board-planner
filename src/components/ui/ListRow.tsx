import Link from "next/link";

interface ListRowProps {
  href: string;
  title: React.ReactNode;
  itemKey?: React.ReactNode;
  status?: React.ReactNode;
  /** A second line under the title, muted */
  detail?: React.ReactNode;
  /** Right-aligned: a Badge, a time, a count */
  meta?: React.ReactNode;
  /** In a list that has unread rows: true draws the dot, false keeps its room so titles line up */
  unread?: boolean;
  onClick?: () => void;
}

// On a phone the title takes its own line under key, status and meta, so it is never squeezed
// to a few characters between two badges.
export function ListRow({ href, title, itemKey, status, detail, meta, unread, onClick }: ListRowProps) {
  return (
    <Link
      href={href}
      onClick={onClick}
      className="focus-ring flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-control border border-border bg-bg-card px-3 py-2.5 transition-colors hover:bg-bg-hover sm:flex-nowrap"
    >
      {unread === true && (
        <span className="h-2 w-2 shrink-0 rounded-full bg-primary">
          <span className="sr-only">Unread</span>
        </span>
      )}
      {unread === false && <span aria-hidden className="w-2 shrink-0" />}
      {itemKey !== undefined && (
        <span className="shrink-0 whitespace-nowrap font-mono text-key tabular-nums text-text-muted">
          {itemKey}
        </span>
      )}
      {status !== undefined && <span className="flex shrink-0 items-center">{status}</span>}
      <span className="order-last min-w-0 basis-full sm:order-none sm:flex-1 sm:basis-auto">
        <span className={`block truncate text-text ${unread ? "text-body-strong" : "text-body"}`}>
          {title}
        </span>
        {detail !== undefined && (
          <span className="block truncate text-meta text-text-muted">{detail}</span>
        )}
      </span>
      {meta !== undefined && (
        <span className="ml-auto flex shrink-0 items-center gap-2 text-meta text-text-muted">
          {meta}
        </span>
      )}
    </Link>
  );
}

export function ListRows({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-col gap-2">{children}</div>;
}
