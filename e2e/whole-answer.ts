import type { APIResponse, Route } from "@playwright/test";

/** The board names the list it holds and is answered 304; a test that alters or withholds a list needs the list */
export function fetchWhole(route: Route): Promise<APIResponse> {
  const headers = { ...route.request().headers() };
  delete headers["if-none-match"];
  return route.fetch({ headers });
}
