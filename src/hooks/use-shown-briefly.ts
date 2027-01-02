"use client";

import { useCallback, useEffect, useState } from "react";

/** A label that takes itself down, such as "Copied!". Showing it again starts the time over. */
export function useShownBriefly(ms = 2000) {
  const [times, setTimes] = useState(0);

  useEffect(() => {
    if (!times) return;
    const timer = setTimeout(() => setTimes(0), ms);
    return () => clearTimeout(timer);
  }, [times, ms]);

  const show = useCallback(() => setTimes((n) => n + 1), []);
  const hide = useCallback(() => setTimes(0), []);
  return { shown: times > 0, show, hide };
}
