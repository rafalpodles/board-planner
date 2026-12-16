// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, act, fireEvent } from "@testing-library/react";

const { auth, fetchMock, passwordSignIn, legalTerms, push } = vi.hoisted(() => ({
  push: vi.fn(),
  passwordSignIn: { value: true as boolean | null },
  legalTerms: { value: null as null | Record<string, string> },
  auth: { user: null, isLoading: false, logout: vi.fn(), refreshUser: vi.fn() },
  fetchMock: vi.fn(),
}));

vi.mock("@/hooks/use-password-sign-in", () => ({ usePasswordSignIn: () => passwordSignIn.value }));
vi.mock("@/hooks/use-legal-terms", () => ({ useLegalTerms: () => legalTerms.value }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams("token=cpi_held"),
}));

const { default: InvitePage } = await import("./page");

function answer(status: number, body?: unknown) {
  return Promise.resolve(
    new Response(body === undefined ? "not json" : JSON.stringify(body), { status })
  );
}

const OPEN = { email: "ada@example.com", role: "member", boards: [], invitedBy: "Grace" };

beforeEach(() => {
  vi.clearAllMocks();
  passwordSignIn.value = true;
  legalTerms.value = null;
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the invitation page", () => {
  it("shows the form for an open invitation", async () => {
    fetchMock.mockReturnValue(answer(200, OPEN));

    render(<InvitePage />);

    expect(await screen.findByText(/Grace invited ada@example.com/)).toBeTruthy();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ token: "cpi_held" });
  });

  // BP-922. In the cloud an invitation is to somebody's organisation, at an address of its own
  it("names the organisation and where the invitee will sign in, when the server does", async () => {
    fetchMock.mockReturnValue(answer(200, { ...OPEN, organisation: "Acme", address: "acme.board-planner.com" }));

    render(<InvitePage />);

    expect(await screen.findByRole("heading", { name: "Join Acme on Board Planner" })).toBeTruthy();
    expect(screen.getByText(/You'll sign in at acme\.board-planner\.com\./)).toBeTruthy();
  });

  it("keeps the product's own name, and says nothing of an address, when the server names none — the control", async () => {
    fetchMock.mockReturnValue(answer(200, { ...OPEN, organisation: null, address: null }));

    render(<InvitePage />);

    expect(await screen.findByRole("heading", { name: "Join Board Planner" })).toBeTruthy();
    expect(screen.queryByText(/sign in at/)).toBeNull();
  });

  it("says why a refused link cannot be used", async () => {
    fetchMock.mockReturnValue(
      answer(400, { error: "This invitation has expired. Ask whoever invited you for a new one.", reason: "expired" })
    );

    render(<InvitePage />);

    expect(await screen.findByText("This invitation cannot be used")).toBeTruthy();
    expect(
      screen.getByText("This invitation has expired. Ask whoever invited you for a new one.")
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  // The token has already left the address bar, so a reload cannot recover it: an outage must not
  // be told to the invitee as a dead link, and has to be retryable from the token held in memory
  it("offers to try again when the server failed, and the retry uses the held token", async () => {
    fetchMock.mockReturnValueOnce(answer(500)).mockReturnValueOnce(answer(200, OPEN));

    render(<InvitePage />);

    expect(await screen.findByText("The invitation could not be loaded")).toBeTruthy();
    expect(screen.queryByText("This invitation cannot be used")).toBeNull();

    await act(async () => screen.getByRole("button", { name: "Try again" }).click());

    expect(await screen.findByText(/Grace invited ada@example.com/)).toBeTruthy();
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ token: "cpi_held" });
  });

  it("treats being throttled as retryable, not as a dead link", async () => {
    fetchMock.mockReturnValue(answer(429, { error: "Too many attempts. Try again in 15 minutes." }));

    render(<InvitePage />);

    expect(await screen.findByText("Too many attempts. Try again in 15 minutes.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("This invitation cannot be used")).toBeNull();
  });
});

describe("the invitation page with password sign-in off (BP-830)", () => {
  it("offers no password form, only the providers", async () => {
    passwordSignIn.value = false;
    fetchMock.mockImplementation((url: string) =>
      url === "/api/auth/oidc/providers" ? answer(200, [{ id: "oidc", label: "Acme" }]) : answer(200, OPEN)
    );

    render(<InvitePage />);

    expect(await screen.findByRole("button", { name: "Accept with Acme" })).toBeTruthy();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.queryByRole("button", { name: "Create my account" })).toBeNull();
  });
});

describe("the invitation page with the cloud terms published (BP-939)", () => {
  const TERMS = {
    version: "2026-10-15",
    terms: "https://board-planner.com/legal/terms",
    privacy: "https://board-planner.com/legal/privacy",
  };

  it("offers an unticked box linking both documents, and sends what it says", async () => {
    legalTerms.value = TERMS;
    fetchMock.mockReturnValue(answer(200, OPEN));

    render(<InvitePage />);

    const box = (await screen.findByRole("checkbox")) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(box.required).toBe(true);
    expect(screen.getByRole("link", { name: "Terms of Service" }).getAttribute("href")).toBe(TERMS.terms);
    expect(screen.getByRole("link", { name: "Privacy Policy" }).getAttribute("href")).toBe(TERMS.privacy);
    expect(screen.queryByRole("link", { name: "Polski" })).toBeNull();

    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "ada" } });
    fireEvent.change(screen.getByLabelText("Full name"), { target: { value: "Ada" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "a-long-password" } });
    fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "a-long-password" } });
    fireEvent.click(box);
    fetchMock.mockReturnValue(answer(201, { username: "ada", landing: null }));
    await act(async () => fireEvent.submit(box.form!));

    const sent = fetchMock.mock.calls.find(([url]) => url === "/api/invitations/accept");
    expect(JSON.parse(sent![1].body)).toMatchObject({ acceptTerms: true });
  });

  it("shows no box where no terms are published", async () => {
    fetchMock.mockReturnValue(answer(200, OPEN));

    render(<InvitePage />);

    expect(await screen.findByText(/Grace invited ada@example.com/)).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});

describe("after the invitation is accepted (BP-1155)", () => {
  async function accept(landing: string | null) {
    fetchMock.mockReturnValue(answer(200, OPEN));
    render(<InvitePage />);
    const name = await screen.findByLabelText("Username");
    fireEvent.change(name, { target: { value: "ada" } });
    fireEvent.change(screen.getByLabelText("Full name"), { target: { value: "Ada" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "a-long-password" } });
    fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "a-long-password" } });
    fetchMock.mockReturnValue(answer(201, { username: "ada", landing }));
    await act(async () => fireEvent.submit((name as HTMLInputElement).form!));
  }

  it("opens the coding-agent setup for the board it gave, as a first visit", async () => {
    await accept("64b0000000000000000000a1");
    expect(push).toHaveBeenCalledWith("/setup/agent?project=64b0000000000000000000a1&first=1");
  });

  it("goes to the board list when it gave no board", async () => {
    await accept(null);
    expect(push).toHaveBeenCalledWith("/projects");
  });
});
