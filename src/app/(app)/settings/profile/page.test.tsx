// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import ProfilePage from "./page";
import { SettingsTestFrame } from "@/components/settings/settings-test-frame";

const { api, toast } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() },
  toast: vi.fn(),
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { _id: "u1", username: "ada" }, refreshUser: vi.fn() }) }));
vi.mock("@/hooks/use-password-sign-in", () => ({ usePasswordSignIn: () => true }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast, dismiss: vi.fn() }) }));

const answers = (hasPassword: boolean) =>
  api.get.mockImplementation((path: string) => {
    if (path === "/api/auth/me") return Promise.resolve({ email: "ada@example.com", fullName: "Ada" });
    if (path === "/api/users/me/identities") return Promise.resolve({ hasPassword, passwordSignIn: true, identities: [] });
    return Promise.resolve({ pending: null });
  });

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

// BP-844. Changing the address asks for a password, which an account made through a provider lacks
describe("changing the address on Profile", () => {
  it("asks an account with a password for it", async () => {
    answers(true);
    render(<SettingsTestFrame><ProfilePage /></SettingsTestFrame>);
    const email = (await screen.findByDisplayValue("ada@example.com")) as HTMLInputElement;

    fireEvent.change(email, { target: { value: "new@example.com" } });

    expect(screen.getByLabelText(/^Current Password/)).toBeTruthy();
  });

  it("tells an account with no password how to change it, rather than asking for one", async () => {
    answers(false);
    render(<SettingsTestFrame><ProfilePage /></SettingsTestFrame>);
    const email = (await screen.findByDisplayValue("ada@example.com")) as HTMLInputElement;
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/api/users/me/identities"));

    fireEvent.change(email, { target: { value: "new@example.com" } });

    expect(await screen.findByText(/this account has none/)).toBeTruthy();
    expect(screen.queryByLabelText(/^Current Password/)).toBeNull();
  });
});

// BP-1212. The profile saves through the settings save bar like every other settings page
describe("saving Profile", () => {
  const save = () => fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

  it("names each field by its row's label alone, not by the hint beside it", async () => {
    answers(true);
    render(<SettingsTestFrame><ProfilePage /></SettingsTestFrame>);

    expect(((await screen.findByLabelText("Full Name")) as HTMLInputElement).value).toBe("Ada");
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("ada@example.com");
  });

  it("saves a new name from the save bar", async () => {
    answers(true);
    api.put.mockResolvedValue({ email: "ada@example.com" });
    render(<SettingsTestFrame><ProfilePage /></SettingsTestFrame>);
    const name = await screen.findByDisplayValue("Ada");

    fireEvent.change(name, { target: { value: "Ada Lovelace" } });
    save();

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith("/api/users/me", { email: "ada@example.com", fullName: "Ada Lovelace" })
    );
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Profile updated", "success"));
  });

  it("refuses a blank name before asking the server, and says why beside the field", async () => {
    answers(true);
    render(<SettingsTestFrame><ProfilePage /></SettingsTestFrame>);
    const name = await screen.findByDisplayValue("Ada");

    fireEvent.change(name, { target: { value: "   " } });
    expect(screen.getByText("A name is required.")).toBeTruthy();
    save();

    await waitFor(() => expect(toast).toHaveBeenCalledWith("Your name cannot be empty", "error"));
    expect(api.put).not.toHaveBeenCalled();
  });

  it("asks for the password before sending a new address without one", async () => {
    answers(true);
    render(<SettingsTestFrame><ProfilePage /></SettingsTestFrame>);
    const email = await screen.findByDisplayValue("ada@example.com");

    fireEvent.change(email, { target: { value: "new@example.com" } });
    save();

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith("Enter your current password to change your address", "error")
    );
    expect(api.put).not.toHaveBeenCalled();
  });
});
