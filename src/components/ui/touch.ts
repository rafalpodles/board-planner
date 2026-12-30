const OVERLAY =
  "relative after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-full after:min-w-11 " +
  "after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']";

/** A control drawn smaller than a finger keeps its size and, below sm, takes a tap 44px each way */
export const TOUCH_OVERLAY = `${OVERLAY} sm:after:hidden`;

/** The same for a control that is a line of text, 16px tall: from sm up it takes a click 24px each way */
export const TEXT_OVERLAY = `${OVERLAY} sm:after:h-6 sm:after:min-w-6`;
