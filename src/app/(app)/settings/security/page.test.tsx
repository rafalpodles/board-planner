// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const hosted = vi.hoisted(() => ({ cloud: false }));
vi.mock("@/hooks/use-organisation", () => ({ useOrganisation: () => ({ organisation: { cloud: hosted.cloud } }) }));
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import SecurityPage from "./page";

const { api, toast } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() },
  toast: vi.fn(),
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast, dismiss: vi.fn() }) }));
vi.mock("@/components/auth/ProviderButtons", () => ({ ProviderButtons: () => <div>provider buttons</div> }));
const passwordSignIn = vi.hoisted(() => ({ value: true as boolean | null }));
vi.mock("@/hooks/use-password-sign-in", () => ({ usePasswordSignIn: () => passwordSignIn.value }));

const METHODS = { hasPassword: true, passwordSignIn: true, mailWorks: true, identities: [] };

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockResolvedValue(METHODS);
  passwordSignIn.value = true;
});
afterEach(cleanup);

// BP-844
describe("Settings → Security", () => {
  it("keeps the password form when the sign-in providers cannot be read", async () => {
    api.get.mockRejectedValue(new Error("down"));

    render(<SecurityPage />);

    expect(await screen.findByText("Could not load your sign-in providers. Reload the page to try again.")).toBeTruthy();
    expect(screen.getByLabelText("Current Password")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Change Password" })).toBeTruthy();
  });

  it("offers no password form from a failed read where passwords sign nobody in", async () => {
    api.get.mockRejectedValue(new Error("down"));
    passwordSignIn.value = false;

    render(<SecurityPage />);

    expect(await screen.findByText("Could not load your sign-in providers. Reload the page to try again.")).toBeTruthy();
    expect(screen.queryByLabelText("Current Password")).toBeNull();
  });

  it("sends an account with no password to Forgot your password while mail goes out", async () => {
    api.get.mockResolvedValue({ ...METHODS, hasPassword: false });

    render(<SecurityPage />);

    expect(await screen.findByRole("link", { name: "Forgot Your Password" })).toBeTruthy();
  });

  it("sends it to an administrator instead when this instance sends no mail", async () => {
    api.get.mockResolvedValue({ ...METHODS, hasPassword: false, mailWorks: false });

    render(<SecurityPage />);

    expect(await screen.findByText(/this instance sends no mail\. Ask an administrator to set one\./)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Forgot Your Password" })).toBeNull();
  });
});

// BP-1084
describe("Settings → Security, unlinking a provider", () => {
  const identity = (provider: string, label: string) => ({
    _id: `id-${provider}`,
    provider,
    label,
    email: "member@example.com",
    linkedAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: null,
  });
  const github = identity("github", "GitHub");
  const google = identity("google", "Google");

  async function confirmUnlinkingGithub() {
    render(<SecurityPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Unlink GitHub" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Unlink" }));
  }

  it("deletes the confirmed provider and lists what the server has left", async () => {
    api.get.mockResolvedValueOnce({ ...METHODS, identities: [github, google] });
    api.get.mockResolvedValue({ ...METHODS, identities: [google] });
    api.del.mockResolvedValue({ ok: true });

    await confirmUnlinkingGithub();

    await waitFor(() => expect(screen.queryByRole("button", { name: "Unlink GitHub" })).toBeNull());
    expect(api.del.mock.calls).toEqual([["/api/users/me/identities/id-github"]]);
    expect(screen.getByRole("button", { name: "Unlink Google" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(toast).toHaveBeenCalledWith("GitHub unlinked", "success");
  });

  it("keeps the row and says why when the server refuses", async () => {
    api.get.mockResolvedValue({ ...METHODS, identities: [github] });
    api.del.mockRejectedValue(new Error("This is your only way to sign in."));

    await confirmUnlinkingGithub();

    expect(await screen.findByText("This is your only way to sign in.")).toBeTruthy();
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
  });
});
