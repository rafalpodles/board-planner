import { categoryAccent } from "@/lib/category-colors";
import type { ApiProjectCategory } from "@/types";

interface TaskTypeProps {
  category: string;
  categories?: ApiProjectCategory[];
  className?: string;
  "data-testid"?: string;
}

export function TaskType({ category, categories, className = "", "data-testid": testId }: TaskTypeProps) {
  const color = categoryAccent(categories, category);
  return (
    <span className={`flex min-w-0 items-center gap-1.5 ${className}`} data-testid={testId}>
      <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
      <span className="truncate">{category}</span>
    </span>
  );
}
