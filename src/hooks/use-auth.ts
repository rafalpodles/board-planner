"use client";

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useMemo,
} from "react";
import { ApiUser } from "@/types";
import { forgetBoards } from "@/lib/board-memory";
import { ORGANISATION_SUSPENDED_HEADER, type RequestLimitScope } from "@/lib/organisation-limit-header";

export type RequestLimit = { scope: RequestLimitScope; until: Date };

export type LoginResult = { ok: true } | { ok: false; reason: string };

const UNREACHABLE =
  "Cannot reach the server right now. Your account is fine; try again in a moment.";

// mongoose connects with the driver's default server-selection timeout of 30 s, so an outage would
// otherwise leave the first load spinning that long with nothing said — the very "it looks broken"
// experience this is here to remove. Give up sooner and call it what it is.
const WHO_AM_I_TIMEOUT_MS = 8_000;

export interface AuthState {
  user: ApiUser | null;
  isAdmin: boolean;
  isLoading: boolean;
  /**
   * The server could not answer, which is not the same as nobody being signed in.
   *
   * Kept apart from `user` because the guard redirects on `!user`, and the sign-in page it
   * redirects to is served by the same instance that just failed — so folding the two together
   * turned a database outage into a logout nobody could undo (BP-362).
   */
  outage: boolean;
  /** The organisation this host serves is suspended: no session can be read or used (BP-893) */
  suspended: boolean;
  login: (username: string, password: string) => Promise<LoginResult>;
  logout: () => Promise<string | null>;
  refreshUser: () => Promise<void>;
  onUnauthorized: () => void;
  /**
   * Every API answer the app receives. Somebody already signed in is not sent back through
   * /api/auth/me, so without this the shell had no idea an outage was under way and each screen
   * reported its own generic failure instead (BP-362 review).
   *
   * `relayed` is for the endpoints whose 5xx is a report about somebody else — a mail server that
   * refused, and any proxy the product grows (BP-607). Such an answer leaves the outage state where
   * it was rather than clearing it: an edge 502 over a dead instance looks exactly the same
   * (BP-607 review).
   */
  noteApiStatus: (status: number, opts?: { relayed?: boolean }) => void;
  /** Whose requests for the minute are spent, and until when, while they are (BP-894) */
  requestLimit: RequestLimit | null;
  noteRequestLimit: (scope: RequestLimitScope, retryAfterSeconds: number) => void;
  noteSuspended: () => void;
}

const AuthContext = createContext<AuthState | null>(null);

export { AuthContext };

function dropStoredCredentials() {
  if (typeof window === "undefined") return;
  sessionStorage.removeItem("auth_credentials");
  localStorage.removeItem("auth_credentials");
}

export function useAuthProvider(): AuthState {
  const [user, setUser] = useState<ApiUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [outage, setOutage] = useState(false);
  const [suspended, setSuspended] = useState(false);
  const [requestLimit, setRequestLimit] = useState<RequestLimit | null>(null);

  const fetchUser = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch("/api/auth/me", {
        signal: AbortSignal.timeout(WHO_AM_I_TIMEOUT_MS),
      });
      if (res.ok) {
        setUser(await res.json());
        setOutage(false);
        setSuspended(false);
        return;
      }
      // Only a 401 is evidence about the session. A 5xx says the answer never arrived.
      if (res.status === 401) setUser(null);
      const refusedAsSuspended = res.status === 503 && res.headers.get(ORGANISATION_SUSPENDED_HEADER) === "1";
      setSuspended(refusedAsSuspended);
      setOutage(res.status >= 500 && !refusedAsSuspended);
    } catch {
      // The request did not complete at all — timed out, or never left. The same class of thing as
      // a 503, and equally not a signed-out state.
      setOutage(true);
    }
  }, []);

  useEffect(() => {
    dropStoredCredentials();
    fetchUser().finally(() => setIsLoading(false));
  }, [fetchUser]);

  // Signed out, or somebody else signed in: nothing the last person saw is drawn again
  const userId = user?._id;
  useEffect(() => forgetBoards, [userId]);

  const login = useCallback(
    async (username: string, password: string): Promise<LoginResult> => {
      let res: Response;
      try {
        res = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username, password }),
        });
      } catch {
        setOutage(true);
        return { ok: false, reason: UNREACHABLE };
      }

      if (res.ok) {
        setUser(await res.json());
        setOutage(false);
        return { ok: true };
      }

      const body = await res.json().catch(() => null);
      const reason = typeof body?.error === "string" ? body.error : null;

      // The server's own words, so a locked-out account and an unreachable database each say what
      // they are. Flattening every failure to "Invalid credentials" is what made an outage look
      // like a bad password.
      if (res.status >= 500) {
        setOutage(true);
        return { ok: false, reason: reason ?? UNREACHABLE };
      }

      setOutage(false);
      return { ok: false, reason: reason ?? "Invalid credentials" };
    },
    []
  );

  const logout = useCallback(async () => {
    const res = await fetch("/api/auth/logout", { method: "POST" }).catch(() => null);
    const body = await res?.json().catch(() => null);
    setUser(null);
    setOutage(false);
    return typeof body?.signIn === "string" ? body.signIn : null;
  }, []);

  const onUnauthorized = useCallback(() => {
    setUser(null);
    // The server answered, so it is reachable; leaving a stale outage set would show somebody the
    // "having trouble" panel on their way to a sign-in screen that works
    setOutage(false);
  }, []);

  const noteApiStatus = useCallback((status: number, opts?: { relayed?: boolean }) => {
    // A relayed 5xx is unreadable in either direction: the edge in front of a dead instance answers
    // 502 too, and the browser cannot tell that apart from the route deciding a mail server refused.
    // So it neither raises the banner nor clears one another answer raised (BP-607 review).
    if (opts?.relayed) return;
    // Any answer below 500 proves the instance is answering, whatever it thinks of the request
    setOutage(status >= 500);
  }, []);

  const noteSuspended = useCallback(() => setSuspended(true), []);

  const noteRequestLimit = useCallback((scope: RequestLimitScope, retryAfterSeconds: number) => {
    const until = Date.now() + Math.max(1, retryAfterSeconds) * 1000;
    // Every refused poll reports the same minute; only a later end is news
    setRequestLimit((current) =>
      current && current.scope === scope && Math.abs(current.until.getTime() - until) < 1000
        ? current
        : { scope, until: new Date(until) }
    );
  }, []);

  useEffect(() => {
    if (!requestLimit) return;
    const timer = setTimeout(() => setRequestLimit(null), requestLimit.until.getTime() - Date.now());
    return () => clearTimeout(timer);
  }, [requestLimit]);

  // Preferences saved elsewhere in the app have to reach the cached user, or a
  // client-side navigation keeps rendering the value from page load
  const refreshUser = useCallback(async () => {
    await fetchUser();
  }, [fetchUser]);

  const isAdmin = user?.role === "admin";

  return useMemo(
    () => ({
      user,
      isAdmin,
      isLoading,
      outage,
      suspended,
      login,
      logout,
      refreshUser,
      onUnauthorized,
      noteApiStatus,
      requestLimit,
      noteRequestLimit,
      noteSuspended,
    }),
    [user, isAdmin, isLoading, outage, suspended, login, logout, refreshUser, onUnauthorized, noteApiStatus, requestLimit, noteRequestLimit, noteSuspended]
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return ctx;
}
