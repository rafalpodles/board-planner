import { categoryAccent } from "@/components/ui/Badge";
import { categoryColor } from "@/lib/category-colors";
import type { ApiProjectCategory } from "@/types";

interface TaskTypeProps {
  category: string;
  categories?: ApiProjectCategory[];
  className?: string;
  nameClassName?: string;
  "data-testid"?: string;
}

export function TaskType({
  category,
  categories,
  className = "",
  nameClassName = "truncate",
  "data-testid": testId,
}: TaskTypeProps) {
  const color = categoryColor(categories, category) ?? categoryAccent(category) ?? "var(--color-text-muted)";
  return (
    <span className={`flex min-w-0 items-center gap-1.5 ${className}`} title={category} data-testid={testId}>
      <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
      <span className={nameClassName}>{category}</span>
    </span>
  );
}
