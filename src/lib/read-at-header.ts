/**
 * When the server read a board's list, beside the list and not in it, so that a run in progress does not
 * make every answer another one. A page that can read it says so by sending the header itself.
 */
export const READ_AT_HEADER = "x-read-at";
