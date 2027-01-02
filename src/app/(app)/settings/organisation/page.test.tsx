// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SettingsProvider, type DirtyGroup } from "@/components/settings/settings-context";
import OrganisationSettingsPage from "./page";

const { api, auth, state, toast } = vi.hoisted(() => ({
  api: { get: vi.fn(() => new Promise(() => {})) },
  auth: { isAdmin: true, isLoading: false },
  state: { organisation: null as null | { name: string; plan: string }, failed: false, reload: vi.fn(), rename: vi.fn() },
  toast: vi.fn(),
}));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("@/hooks/use-organisation", () => ({ useOrganisation: () => state }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const registered: DirtyGroup[] = [];
const page = () => (
  <SettingsProvider register={(group) => void registered.push(group)} unregister={() => {}}>
    <OrganisationSettingsPage />
  </SettingsProvider>
);
const counts = () => registered.map(({ count }) => count);
const field = () => screen.getByLabelText<HTMLInputElement>("Name");
const latest = () => registered.at(-1)!;

describe("the organisation's name in Settings (BP-1338)", () => {
  beforeEach(() => {
    registered.length = 0;
    state.organisation = null;
    state.rename.mockReset();
  });
  afterEach(cleanup);

  function loaded() {
    const view = render(page());
    state.organisation = { name: "Acme", plan: "free" };
    view.rerender(page());
    return view;
  }

  it("is nothing to save at any moment while it loads", () => {
    loaded();
    expect(field().value).toBe("Acme");
    expect(counts().filter((count) => count > 0)).toEqual([]);
  });

  it("is one change once edited, and none again once discarded", () => {
    loaded();
    fireEvent.change(field(), { target: { value: "Acme Two" } });
    expect(latest().count).toBe(1);

    act(() => latest().discard());

    expect(field().value).toBe("Acme");
    expect(latest().count).toBe(0);
  });

  it("keeps an edit when the summary is read again, and follows the saved name after a save", async () => {
    const view = loaded();
    fireEvent.change(field(), { target: { value: " Acme Two " } });
    state.organisation = { name: "Acme", plan: "pro" };
    view.rerender(page());
    expect(field().value).toBe(" Acme Two ");

    state.rename.mockImplementation(async (name: string) => void (state.organisation = { name, plan: "pro" }));
    await act(() => latest().save());

    expect(state.rename).toHaveBeenCalledWith("Acme Two");
    expect(field().value).toBe("Acme Two");
    expect(latest().count).toBe(0);
  });

  it("follows a name changed elsewhere once the edit was taken back by hand", () => {
    const view = loaded();
    fireEvent.change(field(), { target: { value: "Acmes" } });
    fireEvent.change(field(), { target: { value: "Acme" } });
    state.organisation = { name: "Acme Two", plan: "free" };
    view.rerender(page());

    expect(field().value).toBe("Acme Two");
    expect(latest().count).toBe(0);
  });

  it("keeps the edit when it could not be saved", async () => {
    loaded();
    fireEvent.change(field(), { target: { value: "Acme Two" } });
    state.rename.mockRejectedValue(new Error("no"));
    await act(() => latest().save());
    expect(field().value).toBe("Acme Two");
    expect(latest().count).toBe(1);
  });
});
