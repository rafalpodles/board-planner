"use client";

import { type MouseEvent, useRef } from "react";

/** A drag that began inside the dialog and ended beside it is somebody selecting text, not leaving */
export function useBackdropPress(onPress: () => void) {
  const began = useRef(false);
  return {
    onMouseDown: (e: MouseEvent) => {
      began.current = e.target === e.currentTarget;
    },
    onClick: (e: MouseEvent) => {
      if (began.current && e.target === e.currentTarget) onPress();
    },
  };
}
