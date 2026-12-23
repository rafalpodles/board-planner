import type { CSSProperties } from "react";
import { ApiProjectCategory, DEFAULT_PROJECT_CATEGORIES } from "@/types";

export function categoryColor(
  categories: ApiProjectCategory[] | undefined,
  category: string | undefined
): string | undefined {
  if (!category) return undefined;
  return categories?.find((c) => c.name === category)?.color || undefined;
}

export function defaultCategoryColor(category: string | undefined): string | undefined {
  if (!category) return undefined;
  return DEFAULT_PROJECT_CATEGORIES.find((c) => c.name === category)?.color;
}

export function categoryAccent(
  categories: ApiProjectCategory[] | undefined,
  category: string | undefined
): string {
  return (
    categoryColor(categories, category) ??
    defaultCategoryColor(category) ??
    "var(--color-text-muted)"
  );
}

export function categoryTint(color: string | undefined): CSSProperties | undefined {
  return color ? ({ "--cat": color } as CSSProperties) : undefined;
}
