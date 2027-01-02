"use client";

import { useEffect, useState } from "react";

/** How long something has to have been on the screen as it is: a press sooner was aimed at what was there before */
export const SEEN_AFTER_MS = 500;

/** The look of a button that waits for that. Not `disabled`, which would drop the focus to the top of the page. */
export const HELD_LOOK = "aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

/** Whether what is shown has been there long enough. Of a whole list, since a change in one row moves the others. */
export function useSeen(shown: string): boolean {
  const [seen, setSeen] = useState(shown);
  useEffect(() => {
    if (seen === shown) return;
    const timer = setTimeout(() => setSeen(shown), SEEN_AFTER_MS);
    return () => clearTimeout(timer);
  }, [seen, shown]);
  return seen === shown;
}
