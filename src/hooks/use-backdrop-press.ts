"use client";

import { type MouseEvent, useRef } from "react";

/** A drag across the dialog's edge, either way, is somebody selecting text, not leaving: the browser still clicks the backdrop */
export function useBackdropPress(onPress: () => void) {
  const beside = useRef(false);
  return {
    onMouseDown: (e: MouseEvent) => {
      beside.current = e.target === e.currentTarget;
    },
    onMouseUp: (e: MouseEvent) => {
      if (e.target !== e.currentTarget) beside.current = false;
    },
    onClick: (e: MouseEvent) => {
      if (beside.current && e.target === e.currentTarget) onPress();
    },
  };
}
