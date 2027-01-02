"use client";

import { useAuth } from "./use-auth";
import { useCallback, useMemo } from "react";
import { ORGANISATION_LIMIT_HEADER, ORGANISATION_SUSPENDED_HEADER, type RequestLimitScope } from "@/lib/organisation-limit-header";
import { READ_AT_HEADER } from "@/lib/read-at-header";

/** Fired on window after any write that succeeded, so what is derived from the data can read it again */
export const API_WRITE_EVENT = "bp:api-write";

function announceWrite(method: string, url: string) {
  if (method === "GET" || typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(API_WRITE_EVENT, { detail: { url } }));
}

interface ApiOptions {
  body?: unknown;
  headers?: Record<string, string>;
  /** The tag of the answer already held. When it is still current the call resolves to null */
  ifNoneMatch?: string;
  onTag?: (tag: string | null) => void;
  /** Asks for the time of the read beside the answer. Null from a server that does not know how; told with a 304 too */
  onReadAt?: (at: string | null) => void;
  /** This endpoint answers 502 for "a third party refused", not for its own health (BP-607) */
  relayed?: boolean;
}

export function useApi() {
  const { onUnauthorized, noteApiStatus: noteStatus, noteRequestLimit, noteSuspended } = useAuth();

  const noteApiStatus = useCallback(
    (res: Response, opts?: { relayed?: boolean }) => {
      if (res.status === 503 && res.headers.get(ORGANISATION_SUSPENDED_HEADER) === "1") {
        noteSuspended();
        return;
      }
      noteStatus(res.status, opts);
      const scope = res.status === 429 ? res.headers.get(ORGANISATION_LIMIT_HEADER) : null;
      if (scope === "organisation" || scope === "principal") {
        noteRequestLimit(scope satisfies RequestLimitScope, Number(res.headers.get("retry-after")) || 60);
      }
    },
    [noteStatus, noteRequestLimit, noteSuspended]
  );

  const request = useCallback(
    async (method: string, url: string, opts?: ApiOptions) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...(opts?.ifNoneMatch ? { "If-None-Match": opts.ifNoneMatch } : {}),
        ...(opts?.onReadAt ? { [READ_AT_HEADER]: "1" } : {}),
        ...opts?.headers,
      };

      const res = await fetch(url, {
        method,
        headers,
        body: opts?.body ? JSON.stringify(opts.body) : undefined,
      });

      // 502 and no other status: that is the one this endpoint speaks for somebody else with. A
      // 503 from the same route is the middleware answering for this instance, database and all,
      // and the shell still has to hear it.
      noteApiStatus(res, { relayed: opts?.relayed === true && res.status === 502 });

      if (res.ok || res.status === 304) opts?.onReadAt?.(res.headers.get(READ_AT_HEADER));
      if (res.status === 304) return null;

      if (!res.ok) {
        // Only a 401. A 5xx means the server could not answer, and clearing the session on that is
        // what turned an outage into a logout (BP-362).
        if (res.status === 401) onUnauthorized();
        const error = await res.json().catch(() => ({ error: res.statusText }));
        // Message stays the whole error for every existing caller; status and body ride along
        // for the few that need to tell one refusal from another rather than just report it
        throw Object.assign(new Error(error.error || res.statusText), {
          status: res.status,
          body: error,
          retryAfter: Number(res.headers.get("retry-after")) || undefined,
        });
      }

      opts?.onTag?.(res.headers.get("etag"));
      announceWrite(method, url);
      return res.json();
    },
    [onUnauthorized, noteApiStatus]
  );

  const upload = useCallback(
    async (url: string, formData: FormData) => {
      const res = await fetch(url, {
        method: "POST",
        body: formData,
      });

      noteApiStatus(res);

      if (!res.ok) {
        // Only a 401. A 5xx means the server could not answer, and clearing the session on that is
        // what turned an outage into a logout (BP-362).
        if (res.status === 401) onUnauthorized();
        const error = await res.json().catch(() => ({ error: res.statusText }));
        // Message stays the whole error for every existing caller; status and body ride along
        // for the few that need to tell one refusal from another rather than just report it
        throw Object.assign(new Error(error.error || res.statusText), {
          status: res.status,
          body: error,
        });
      }

      return res.json();
    },
    [onUnauthorized, noteApiStatus]
  );

  // Raw streaming POST (SSE): returns the Response so callers can read the body
  const stream = useCallback(
    async (url: string, body: unknown): Promise<Response> => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      noteApiStatus(res);
      if (res.status === 401) onUnauthorized();
      return res;
    },
    [onUnauthorized, noteApiStatus]
  );

  const get = useCallback(
    (url: string, opts?: Pick<ApiOptions, "relayed" | "ifNoneMatch" | "onTag" | "onReadAt">) => request("GET", url, opts),
    [request]
  );
  const post = useCallback(
    (url: string, body: unknown, opts?: { relayed?: boolean }) =>
      request("POST", url, { body, relayed: opts?.relayed }),
    [request]
  );
  const put = useCallback((url: string, body: unknown) => request("PUT", url, { body }), [request]);
  const patch = useCallback((url: string, body: unknown) => request("PATCH", url, { body }), [request]);
  const del = useCallback((url: string, body?: unknown) => request("DELETE", url, { body }), [request]);

  return useMemo(
    () => ({ get, post, put, patch, del, upload, stream }),
    [get, post, put, patch, del, upload, stream]
  );
}
