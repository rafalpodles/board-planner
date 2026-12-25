export function DialogActions({
  start,
  className = "",
  children,
}: {
  /** Kept apart on the left: an action on the thing itself, such as Delete, beside Cancel and Save */
  start?: React.ReactNode;
  className?: string;
  /** Secondary actions first, the primary last */
  children: React.ReactNode;
}) {
  return (
    <div data-dialog-actions className={`flex flex-wrap items-center justify-end gap-3 ${className}`}>
      {start && <div className="mr-auto">{start}</div>}
      {children}
    </div>
  );
}
