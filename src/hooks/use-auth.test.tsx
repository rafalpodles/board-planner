// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, act } from "@testing-library/react";
import { AuthProvider } from "@/components/AuthProvider";
import { useAuth } from "@/hooks/use-auth";
import { recallBoard, rememberBoard, type RememberedBoard } from "@/lib/board-memory";

const USER = { _id: "u1", username: "owner", role: "admin" };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let attempt: { username: string; password: string } = { username: "owner", password: "pw" };

function Probe() {
  const { user, isLoading, outage, login, logout, refreshUser, onUnauthorized, noteApiStatus } =
    useAuth();
  return (
    <div>
      <span data-testid="user">{user?.username ?? "-"}</span>
      <span data-testid="loading">{String(isLoading)}</span>
      <span data-testid="outage">{String(outage)}</span>
      <span data-testid="reason" />
      <button
        onClick={async () => {
          const result = await login(attempt.username, attempt.password);
          const slot = document.querySelector('[data-testid="reason"]');
          if (slot) slot.textContent = result.ok ? "ok" : result.reason;
        }}
      >
        sign in
      </button>
      <span data-testid="destination" />
      <button
        onClick={async () => {
          const destination = await logout();
          const slot = document.querySelector('[data-testid="destination"]');
          if (slot) slot.textContent = destination === null ? "none" : String(destination);
        }}
      >
        sign out
      </button>
      <button onClick={() => void refreshUser()}>refresh</button>
      <button onClick={() => onUnauthorized()}>rejected</button>
      <button onClick={() => noteApiStatus(503)}>saw 503</button>
      <button onClick={() => noteApiStatus(200)}>saw 200</button>
      <button onClick={() => noteApiStatus(502, { relayed: true })}>saw a relayed 502</button>
    </div>
  );
}

async function renderSettled() {
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  );
  await waitFor(() => expect(screen.getByTestId("loading").textContent).toBe("false"));
}

describe("useAuthProvider — telling an outage from a signed-out session", () => {
  beforeEach(() => {
    attempt = { username: "owner", password: "pw" };
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("holds no user and no outage when the session is genuinely gone", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(401, { error: "Unauthorized" }));

    await renderSettled();

    expect(screen.getByTestId("user").textContent).toBe("-");
    expect(screen.getByTestId("outage").textContent).toBe("false");
  });

  // The pair the guard reads. `outage` is what stops it redirecting, so a 503 that only cleared the
  // user would still bounce somebody to a sign-in page that cannot sign them in (BP-362).
  it("reports an outage when the server could not answer", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(503, { error: "The database is unreachable." }));

    await renderSettled();

    expect(screen.getByTestId("user").textContent).toBe("-");
    expect(screen.getByTestId("outage").textContent).toBe("true");
  });

  it("treats a request that never completed the same way", async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError("Failed to fetch"));

    await renderSettled();

    expect(screen.getByTestId("outage").textContent).toBe("true");
  });

  it("treats a 500 as an outage too, not as a rejected session", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(500, { error: "Internal Server Error" }));

    await renderSettled();

    expect(screen.getByTestId("outage").textContent).toBe("true");
  });

  it("clears the outage as soon as the instance answers again", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(503, { error: "down" }))
      .mockResolvedValue(jsonResponse(200, USER));

    await renderSettled();
    expect(screen.getByTestId("outage").textContent).toBe("true");

    await act(async () => {
      screen.getByText("sign in").click();
    });

    await waitFor(() => expect(screen.getByTestId("outage").textContent).toBe("false"));
    expect(screen.getByTestId("user").textContent).toBe("owner");
  });
});

describe("useAuthProvider — what a failed sign-in says", () => {
  beforeEach(() => {
    attempt = { username: "owner", password: "pw" };
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  async function signIn(response: Response | Error) {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(401, { error: "Unauthorized" }));
    await renderSettled();

    if (response instanceof Error) vi.mocked(fetch).mockRejectedValueOnce(response);
    else vi.mocked(fetch).mockResolvedValueOnce(response);

    await act(async () => {
      screen.getByText("sign in").click();
    });
    return screen.getByTestId("reason");
  }

  it("says the instance cannot be reached, not that the password is wrong", async () => {
    const reason = await signIn(
      jsonResponse(503, { error: "The database is unreachable. This is not a problem with your session." })
    );

    await waitFor(() => expect(reason.textContent).not.toBe(""));
    expect(reason.textContent).toMatch(/database is unreachable/i);
    expect(reason.textContent).not.toMatch(/invalid credentials/i);
    expect(screen.getByTestId("outage").textContent).toBe("true");
  });

  it("passes on the lockout message instead of blaming the password", async () => {
    const reason = await signIn(
      jsonResponse(429, { error: "Too many failed attempts. Try again later." })
    );

    await waitFor(() => expect(reason.textContent).not.toBe(""));
    expect(reason.textContent).toMatch(/too many failed attempts/i);
    expect(screen.getByTestId("outage").textContent).toBe("false");
  });

  it("still says invalid credentials when that is what happened", async () => {
    const reason = await signIn(jsonResponse(401, { error: "Invalid credentials" }));

    await waitFor(() => expect(reason.textContent).not.toBe(""));
    expect(reason.textContent).toMatch(/invalid credentials/i);
    expect(screen.getByTestId("outage").textContent).toBe("false");
  });

  it("has something to say when the request never left", async () => {
    const reason = await signIn(new TypeError("Failed to fetch"));

    await waitFor(() => expect(reason.textContent).not.toBe(""));
    expect(reason.textContent).toMatch(/cannot reach the server/i);
    expect(screen.getByTestId("outage").textContent).toBe("true");
  });

  it("signs in on success", async () => {
    const reason = await signIn(jsonResponse(200, USER));

    await waitFor(() => expect(reason.textContent).toBe("ok"));
    expect(screen.getByTestId("user").textContent).toBe("owner");
  });
});

describe("useAuthProvider — what the rest of the app reports back", () => {
  beforeEach(() => {
    attempt = { username: "owner", password: "pw" };
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  async function signedIn() {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(200, USER));
    await renderSettled();
    expect(screen.getByTestId("user").textContent).toBe("owner");
  }

  // The only way the shell learns about an outage for somebody already signed in: they are never
  // sent back through /api/auth/me, so each screen used to invent its own explanation
  it("takes an outage from any 5xx the app receives, and clears it on the next answer", async () => {
    await signedIn();

    await act(async () => {
      screen.getByText("saw 503").click();
    });
    expect(screen.getByTestId("outage").textContent).toBe("true");
    // Still signed in — an outage is not a logout, which is the whole point
    expect(screen.getByTestId("user").textContent).toBe("owner");

    await act(async () => {
      screen.getByText("saw 200").click();
    });
    expect(screen.getByTestId("outage").textContent).toBe("false");
  });

  // BP-607: /api/admin/email answers 502 to mean "a mail server was reached and said no". The
  // instance answered that question perfectly well, so the shell must not tell everybody it cannot
  // reach its database.
  it("takes no outage from a 5xx that reports somebody else's failure", async () => {
    // signedIn(), not a bare render: an unmocked /api/auth/me leaves the flag already set, and the
    // assertion would then be measuring the clearing this endpoint must not do (BP-607 review)
    await signedIn();
    expect(screen.getByTestId("outage").textContent).toBe("false");
    await act(async () => {
      screen.getByText("saw a relayed 502").click();
    });
    expect(screen.getByTestId("outage").textContent).toBe("false");
  });

  // BP-607 review: Railway answers 502 for an instance that is down, and that is the very status
  // the mail route uses for "the mail server said no": a relayed 502 is not evidence of health.
  it("leaves an outage somebody else measured alone, rather than clearing it on a relayed 502", async () => {
    await renderSettled();
    await act(async () => {
      screen.getByText("saw 503").click();
    });
    expect(screen.getByTestId("outage").textContent).toBe("true");

    await act(async () => {
      screen.getByText("saw a relayed 502").click();
    });
    expect(screen.getByTestId("outage").textContent).toBe("true");

    await act(async () => {
      screen.getByText("saw 200").click();
    });
    expect(screen.getByTestId("outage").textContent).toBe("false");
  });

  it("clears a stale outage when a request comes back genuinely unauthorized", async () => {
    await signedIn();
    await act(async () => {
      screen.getByText("saw 503").click();
    });
    expect(screen.getByTestId("outage").textContent).toBe("true");

    await act(async () => {
      screen.getByText("rejected").click();
    });

    // The server answered, so it is reachable: showing "having trouble" on the way to a sign-in
    // page that works would be the same lie in the other direction
    expect(screen.getByTestId("outage").textContent).toBe("false");
    expect(screen.getByTestId("user").textContent).toBe("-");
  });

  it("clears the outage on signing out", async () => {
    await signedIn();
    await act(async () => {
      screen.getByText("saw 503").click();
    });

    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    await act(async () => {
      screen.getByText("sign out").click();
    });

    expect(screen.getByTestId("outage").textContent).toBe("false");
    expect(screen.getByTestId("user").textContent).toBe("-");
  });

  async function signOutAnsweredWith(answer: () => Promise<Response>) {
    await signedIn();
    vi.mocked(fetch).mockImplementationOnce(answer);
    await act(async () => {
      screen.getByText("sign out").click();
    });
  }

  it("hands back the hosted sign-in's address from the logout answer (BP-1023)", async () => {
    await signOutAnsweredWith(async () => jsonResponse(200, { ok: true, signIn: "https://login.board-planner.com" }));

    expect(screen.getByTestId("destination").textContent).toBe("https://login.board-planner.com");
    expect(screen.getByTestId("user").textContent).toBe("-");
  });

  it("hands back nothing where the answer names no hosted sign-in (BP-1023)", async () => {
    await signOutAnsweredWith(async () => jsonResponse(200, { ok: true, signIn: null }));

    expect(screen.getByTestId("destination").textContent).toBe("none");
  });

  it("still signs out locally, and hands back nothing, when a proxy answers with a page instead of JSON (BP-1023)", async () => {
    await signOutAnsweredWith(async () => new Response("<html>Bad gateway</html>", { status: 502 }));

    expect(screen.getByTestId("destination").textContent).toBe("none");
    expect(screen.getByTestId("user").textContent).toBe("-");
  });

  it("still signs out locally, and hands back nothing, when the call fails (BP-1023)", async () => {
    await signOutAnsweredWith(async () => {
      throw new Error("offline");
    });

    expect(screen.getByTestId("destination").textContent).toBe("none");
    expect(screen.getByTestId("user").textContent).toBe("-");
  });

  it("drops the cached user when a refresh says the session is gone", async () => {
    await signedIn();

    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(401, { error: "Unauthorized" }));
    await act(async () => {
      screen.getByText("refresh").click();
    });

    // Before, a revoked session left the app rendering as signed in until a reload
    expect(screen.getByTestId("user").textContent).toBe("-");
    expect(screen.getByTestId("outage").textContent).toBe("false");
  });

  it("gives up on a request that never answers, rather than spinning on it", async () => {
    // mongoose waits on server selection, so /api/auth/me can hang for tens of seconds; the abort
    // is what turns that into a panel instead of an unlabelled spinner
    vi.mocked(fetch).mockImplementation((_url, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });

    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>
    );

    const signal = vi.mocked(fetch).mock.calls[0][1]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe("the boards kept in memory (BP-1234)", () => {
  const keepOne = async () => {
    await act(async () => {});
    rememberBoard("v", { tag: "v" } as RememberedBoard);
  };

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(200, { ...USER })));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each(["sign out", "rejected"])("are forgotten on %s", async (button) => {
    await renderSettled();
    await keepOne();

    act(() => screen.getByText(button).click());

    await waitFor(() => expect(screen.getByTestId("user").textContent).toBe("-"));
    await waitFor(() => expect(recallBoard("v")).toBeNull());
  });

  it("are forgotten when somebody else turns out to be signed in", async () => {
    await renderSettled();
    await keepOne();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(200, { ...USER, _id: "u2", username: "second" })));

    await act(async () => screen.getByText("refresh").click());

    await waitFor(() => expect(screen.getByTestId("user").textContent).toBe("second"));
    await waitFor(() => expect(recallBoard("v")).toBeNull());
  });

  it("stay while the same person's account is read again", async () => {
    await renderSettled();
    await keepOne();

    await act(async () => screen.getByText("refresh").click());

    expect(recallBoard("v")).not.toBeNull();
  });
});
