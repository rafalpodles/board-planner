// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import EmailSettingsPage from "./page";
import { SettingsTestFrame } from "@/components/settings/settings-test-frame";

/**
 * BP-469. What the screen says after a test message failed, and why the two wordings are not
 * interchangeable. The route spends 502 on whatever `sendEmailOrThrow` threw once a transport was
 * built — a refusal at DATA, but a connection timeout or a failed STARTTLS upgrade too
 * (`route.test.ts` pins that last one) — and answers 409, 400 or 403 for the refusals it made
 * itself, before anything was contacted. The screen reads 502 as "ask the mail server" and
 * everything else as "ask us", and sending an admin to read a mail log that has nothing in it is
 * what the distinction exists to prevent.
 *
 * The e2e (`e2e/mail-test-send.spec.ts`) drives the two states a run can arrange for real. The
 * states in between are here, where a status is a number rather than something to provoke.
 */

const { api, toast, router } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
  toast: vi.fn(),
  // One object for the whole file. `useRouter()`'s result is in the load effect's dependency list,
  // so a mock minting a fresh one per render re-reads after every state change. That settles
  // wherever the read lands on the state already held — and does not in the failed-read case
  // below, where `load()` opens with `setFailed(false)` against the `setFailed(true)` in its own
  // catch, flipping a value every round.
  router: { replace: vi.fn(), push: vi.fn() },
}));

const auth = {
  user: { _id: "u1", username: "admin", email: "admin@example.test" } as {
    _id: string;
    username: string;
    email: string;
  } | null,
  isAdmin: true,
  isLoading: false,
};

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const CONFIGURED = {
  configured: true,
  host: "smtp.example.test",
  port: 2525,
  user: "mailer",
  from: "Board Planner <noreply@example.test>",
};

function refusalWith(status: number | undefined, message: string) {
  return Object.assign(new Error(message), status === undefined ? {} : { status });
}

/** `findBy` rather than a bare render: the card appears only once the load effect has answered. */
async function openTheScreen() {
  render(<SettingsTestFrame><EmailSettingsPage /></SettingsTestFrame>);
  await screen.findByRole("heading", { name: "Mail Server" });
}

async function pressSend() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /Send a Test Message/ }));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.user = { _id: "u1", username: "admin", email: "admin@example.test" };
  api.get.mockResolvedValue(CONFIGURED);
});
afterEach(cleanup);

describe("the mail screen, once it has a mail server", () => {
  it("prints the server as one address, not two fields", async () => {
    await openTheScreen();

    expect(screen.getByText("smtp.example.test:2525")).toBeTruthy();
    expect(screen.getByText("mailer")).toBeTruthy();
    expect(screen.queryByText("No mail server is configured.")).toBeNull();
  });

  it("offers no button to an admin with no address of their own", async () => {
    auth.user = { _id: "u1", username: "admin", email: "" };

    await openTheScreen();

    expect(screen.getByRole("button", { name: /Send a Test Message/ })).toHaveProperty(
      "disabled",
      true
    );
    expect(screen.getByText(/Add an address to/)).toBeTruthy();
  });

  it("names the address a message was accepted for", async () => {
    api.post.mockResolvedValue({ to: "admin@example.test" });

    await openTheScreen();
    await pressSend();

    expect(screen.getByText("Accepted for delivery to admin@example.test")).toBeTruthy();
    expect(screen.getByRole("status")).toBeTruthy();
  });

  // The one status that means a mail server was reached and said no
  it("blames the mail server on a 502, and quotes it", async () => {
    api.post.mockRejectedValue(
      refusalWith(502, "550 5.7.1 Rejected: sender not permitted to relay")
    );

    await openTheScreen();
    await pressSend();

    const panel = screen.getByRole("alert");
    expect(panel.textContent).toContain("The mail server refused it");
    expect(panel.textContent).toContain("550 5.7.1 Rejected");
  });

  /**
   * Everything that is not a 502, on the one branch they share. Listed rather than written out
   * once, because each of the four is a real answer with a different reason to be here — and
   * because only the 503 separates `status === 502` from a `status >= 500` reading of it. A
   * failure names the case, so the list costs nothing a single test would have saved.
   */
  const notTheMailServer = [
    // The route's own answer for "no mail server configured". "The mail server refused it" above
    // "No mail server is configured" is nonsense, and this status exists to prevent it.
    [409, "No mail server is configured"],
    // The route's own refusal: the caller has no address to send to
    [400, "Add an address to your own profile first"],
    // A proxy or a restarting instance, with no mail server anywhere near it
    [503, "Service Unavailable"],
    // A request that never arrived carries no status at all
    [undefined, "Failed to fetch"],
  ] as const;

  for (const [status, message] of notTheMailServer) {
    it(`does not blame a mail server for ${status ?? "a failure with no status"}`, async () => {
      api.post.mockRejectedValue(refusalWith(status, message));

      await openTheScreen();
      await pressSend();

      const panel = screen.getByRole("alert");
      expect(panel.textContent).toContain("Nothing was sent");
      expect(panel.textContent).not.toContain("The mail server refused it");
      // The reason travels too, or the panel says only that something went wrong
      expect(panel.textContent).toContain(message);
    });
  }

  /**
   * Measured while the second attempt is still in flight, which is the only window in which the
   * two versions differ: the answer that lands afterwards overwrites the panel either way, so an
   * assertion made after it passes with `setResult(null)` deleted. What a reader must not be shown
   * is last attempt's refusal sitting under a button that says "Sending…".
   */
  it("takes the previous answer down before the next attempt, not after it", async () => {
    api.post.mockRejectedValueOnce(refusalWith(502, "550 5.7.1 Rejected"));

    await openTheScreen();
    await pressSend();
    expect(screen.getByRole("alert")).toBeTruthy();

    let accept!: (answer: { to: string }) => void;
    api.post.mockReturnValueOnce(
      new Promise<{ to: string }>((resolve) => {
        accept = resolve;
      })
    );
    await pressSend();

    expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    await act(async () => {
      accept({ to: "admin@example.test" });
    });

    expect(screen.getByText("Accepted for delivery to admin@example.test")).toBeTruthy();
  });
});

describe("the mail screen when it cannot read its settings", () => {
  // Telling an admin whose SMTP works to set three environment variables and restart is an
  // instruction given on no evidence
  it("does not fall back to saying there is no mail server", async () => {
    api.get.mockRejectedValue(new Error("boom"));

    await openTheScreen();

    expect(screen.queryByText("No mail server is configured.")).toBeNull();
    expect(screen.getByTestId("email-settings-error")).toBeTruthy();
    expect(toast).toHaveBeenCalledWith("Failed to read the mail settings", "error");
    // The read happened once. `load()` opens with `setFailed(false)` and its catch sets it back,
    // so the day any dependency of that effect stops being stable this is a screen re-reading
    // itself forever — and this line is where that breaks, rather than in somebody's network tab.
    expect(api.get).toHaveBeenCalledTimes(1);
  });
});

describe("an organisation's own mail server, in the cloud (BP-899)", () => {
  const PLATFORM = { managedByPlatform: true, configured: true, from: "Board Planner <noreply@board.example>" };
  const OWN = {
    hosted: true,
    plan: "pro",
    trial: false,
    trialEndsAt: null,
    available: true,
    set: true,
    host: "smtp.acme.example",
    port: 587,
    user: "mailer@acme.example",
    fromAddress: "boards@acme.example",
    fromName: "Acme boards",
    unreadable: false,
    active: true,
  };
  const answer = (own: Record<string, unknown>) =>
    api.get.mockImplementation(async (path: string) => (path === "/api/settings/smtp" ? own : PLATFORM));

  it("says mail leaves through it, from its address, while it is active", async () => {
    answer(OWN);

    await openTheScreen();

    expect(screen.getByText("Sent through your own mail server. This screen shows whether it works.")).toBeTruthy();
    expect(screen.getByTestId("email-own-server").textContent).toContain("smtp.acme.example:587");
    expect(screen.getByTestId("email-own-server").textContent).toContain("Acme boards <boards@acme.example>");
    expect(screen.queryByText("Provided by the service")).toBeNull();
    expect(screen.getByRole("heading", { name: "Your Own Mail Server" })).toBeTruthy();
  });

  it("goes back to the service's server, and offers Pro, once the plan no longer includes it", async () => {
    answer({ ...OWN, plan: "free", available: false, active: false });

    await openTheScreen();

    expect(screen.getByText("Provided by the service")).toBeTruthy();
    expect(screen.queryByTestId("email-own-server")).toBeNull();
    expect(screen.getByTestId("smtp-upgrade").textContent).toContain("included in Pro");
    expect(screen.queryByTestId("smtp-form")).toBeNull();
  });

  it("does not ask for the password again on a plan that shows no form to enter it in", async () => {
    answer({ ...OWN, plan: "free", available: false, active: false, unreadable: true });

    await openTheScreen();

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("cannot be read");
    expect(alert.textContent).not.toContain("Enter it again below");
  });

  it("says why saving waits once the stored password no longer applies", async () => {
    answer(OWN);
    await openTheScreen();
    expect(screen.queryByTestId("smtp-password-needed")).toBeNull();

    await act(async () => {
      fireEvent.change(screen.getByLabelText("Username"), { target: { value: "someone-else" } });
    });

    expect(screen.getByTestId("smtp-password-needed")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    });
    expect(api.put).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("Enter the password");
  });

  it("gives no change of server as the reason when the stored password simply cannot be read", async () => {
    answer({ ...OWN, unreadable: true, active: false });

    await openTheScreen();

    expect(screen.getByRole("alert").textContent).toContain("Enter it again below");
    expect(screen.queryByTestId("smtp-password-needed")).toBeNull();
  });

  // BP-1212: the server stores the address lowercased, so a change of case alone saves nothing
  it("counts no change for a from address that differs only in case, or a port written another way", async () => {
    answer(OWN);
    await openTheScreen();

    await act(async () => {
      fireEvent.change(screen.getByLabelText("From Address"), { target: { value: "Boards@Acme.example" } });
      fireEvent.change(screen.getByLabelText("Port"), { target: { value: "0587" } });
    });
    expect(screen.queryByRole("button", { name: "Save Changes" })).toBeNull();
  });

  it("clears a delivery result once the server it went through is saved over", async () => {
    answer(OWN);
    api.post.mockResolvedValue({ to: "admin@example.test" });
    api.put.mockResolvedValue({ ...OWN, fromName: "Acme" });
    await openTheScreen();

    await pressSend();
    expect(screen.getByText("Accepted for delivery to admin@example.test")).toBeTruthy();

    await act(async () => {
      fireEvent.change(screen.getByLabelText("Sender Name (Optional)"), { target: { value: "Acme" } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    });

    expect(api.put).toHaveBeenCalledWith("/api/settings/smtp", expect.objectContaining({ fromName: "Acme" }));
    expect(screen.queryByText("Accepted for delivery to admin@example.test")).toBeNull();
  });

  it("is not asked about on a self-hosted instance, whose server is the environment's", async () => {
    await openTheScreen();

    expect(api.get).not.toHaveBeenCalledWith("/api/settings/smtp");
    expect(screen.queryByRole("heading", { name: "Your Own Mail Server" })).toBeNull();
  });
});
