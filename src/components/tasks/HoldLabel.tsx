import { runLook } from "@/lib/run-state";
import type { ApiBoardHold } from "@/types";

const firstName = (hold: ApiBoardHold) => hold.user?.fullName.trim().split(/\s+/)[0] || hold.user?.username || "Somebody";

export const holdSummary = (hold: ApiBoardHold) =>
  [
    hold.quiet ? "Agent session gone quiet" : "Agent session working on this",
    hold.user?.fullName || hold.user?.username || "somebody",
    hold.client,
    ...(hold.session ? [`session ${hold.session}`] : []),
  ].join(" · ");

/** Who holds a task, on a card or a row. Wraps rather than cuts: the session, last, alone tells two of one person's apart */
export function HoldLabel({ hold, where }: { hold: ApiBoardHold; where: "card" | "row" }) {
  const look = runLook(hold.quiet ? "quiet" : "live");
  return (
    <div
      data-testid={`${where}-hold-${hold.quiet ? "quiet" : "live"}`}
      title={holdSummary(hold)}
      className={`flex min-w-0 flex-wrap items-center gap-x-1 text-caption font-medium ${look.text}`}
    >
      <span aria-hidden className={`mr-0.5 h-1.5 w-1.5 shrink-0 rounded-full ${look.dot}`} />
      <span className="sr-only">Agent session: </span>
      {hold.quiet && <span>Quiet ·</span>}
      <span className="max-w-full truncate">{firstName(hold)} ·</span>
      <span className="max-w-full truncate">{hold.client}</span>
      {hold.session && (
        <span className="whitespace-nowrap">
          · <span className="font-mono">{hold.session}</span>
        </span>
      )}
    </div>
  );
}
