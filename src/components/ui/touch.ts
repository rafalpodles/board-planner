/** A control drawn smaller than a finger keeps its size and, below sm, takes a tap 44px each way */
export const TOUCH_OVERLAY =
  "relative after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-full after:min-w-11 " +
  "after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] sm:after:hidden";
