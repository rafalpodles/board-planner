"use client";

import Link from "next/link";
import { Search } from "lucide-react";

const TRIGGER_CLASS =
  "focus-ring flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-text-muted transition-colors hover:bg-bg-hover hover:text-text";

/**
 * The phone's way into search. A page rather than the palette: the overlay covers the whole
 * screen at this width anyway, so it reads as a page that lost its back button — Notifications
 * and My Tasks are the shape a person expects here.
 */
export function SearchPageLink() {
  return (
    <Link href="/search" aria-label="Search tasks and projects" className={TRIGGER_CLASS}>
      <Search aria-hidden className="h-5 w-5" />
    </Link>
  );
}
