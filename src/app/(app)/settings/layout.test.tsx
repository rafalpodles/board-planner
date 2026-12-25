// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import SettingsLayout from "./layout";
import { useDirtyGroup } from "@/components/settings/settings-context";

function UnsavedEdit() {
  useDirtyGroup({ id: "edit", section: "profile", label: "Profile · Details", count: 1 }, { save: async () => {}, discard: () => {} });
  return <p>page</p>;
}

const { nav, auth, router } = vi.hoisted(() => ({
  nav: { pathname: "/settings/profile" },
  auth: { isAdmin: false },
  router: { push: vi.fn(), replace: vi.fn(), back: vi.fn() },
}));
vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => router,
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

function shown(pathname: string, isAdmin = false) {
  nav.pathname = pathname;
  auth.isAdmin = isAdmin;
  render(
    <SettingsLayout>
      <p>page</p>
    </SettingsLayout>
  );
}

const current = () =>
  screen.getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page");

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

// BP-761. A member's machines had no page of their own: the only list was the fleet console
describe("the settings nav", () => {
  it("offers every signed-in person their own machines", () => {
    shown("/settings/profile");

    const links = screen.getAllByRole("link", { name: "Machines" });
    expect(links.length).toBeGreaterThan(0);
    expect(links.every((link) => link.getAttribute("href") === "/settings/machines")).toBe(true);
    expect(screen.queryByRole("link", { name: "Workers" })).toBeNull();
  });

  it("marks Machines while a member is on one of their machine's projects", () => {
    shown("/settings/workers/6a7309535eb49af333b85a04/projects");

    expect(current().map((link) => link.textContent)).toEqual(
      current().map(() => "Machines")
    );
    expect(current().length).toBeGreaterThan(0);
  });

  it("keeps Workers marked for an admin, whose way in is the fleet console", () => {
    shown("/settings/workers/6a7309535eb49af333b85a04/projects", true);

    expect(current().length).toBeGreaterThan(0);
    expect(current().every((link) => link.textContent === "Workers")).toBe(true);
  });
});

// BP-1212. One shell for both settings surfaces: a search over the sections, the section's own
// heading above the page, and every section in the phone's pill row whatever the search says
describe("the account settings shell", () => {
  const sidebar = () => document.querySelector('[data-settings-nav="sidebar"]')!;
  const pills = () => document.querySelector('[data-settings-nav="pills"]')!;

  it("narrows the sidebar to the sections a search names, and leaves the pills whole", () => {
    shown("/settings/profile", true);
    fireEvent.change(screen.getByLabelText("Search settings"), { target: { value: "openrouter" } });

    expect(sidebar().textContent).toContain("AI Key");
    expect(sidebar().textContent).not.toContain("Profile");
    expect(pills().textContent).toContain("Profile");
  });

  // A PM hand-over runs only for the person who asked for it (task-service's claim filter)
  it("says which tasks a machine takes, above the machines page", () => {
    shown("/settings/machines");
    expect(
      screen.getByText(/tasks you assigned to yourself \(or asked the PM agent to assign to you\) that name an agent/)
    ).toBeTruthy();
  });

  it.each([
    ["/settings/profile", "max-w-content-default"],
    ["/settings/workers", "max-w-content-wide"],
    ["/settings/workers/runs", "max-w-content-default"],
  ])("caps %s at %s", (path, width) => {
    shown(path, true);
    expect(document.querySelector("[data-settings-frame]")!.classList).toContain(width);
  });

  it("titles the fleet for an admin, and names no section over it for anybody it sends away", () => {
    shown("/settings/workers", true);
    expect(screen.getByRole("heading", { level: 2, name: "Workers" })).toBeTruthy();
    cleanup();

    shown("/settings/workers");
    expect(screen.queryByRole("heading", { level: 2, name: "Machines" })).toBeNull();
  });

  it("says so when nothing matches", () => {
    shown("/settings/profile");
    fireEvent.change(screen.getByLabelText("Search settings"), { target: { value: "zzz" } });
    expect(sidebar().textContent).toContain("Nothing matches");
  });

  it("titles the open section, but not a page under it", () => {
    shown("/settings/tokens");
    expect(screen.getByRole("heading", { level: 2, name: "API Tokens" })).toBeTruthy();
    cleanup();

    shown("/settings/workers/6a7309535eb49af333b85a04/projects");
    expect(screen.queryByRole("heading", { level: 2, name: "Machines" })).toBeNull();
  });
});

// BP-1212: Enter in the search opens a section in code, which the leave guard's link handler never sees
describe("the settings search's Enter", () => {
  beforeEach(() => router.push.mockClear());
  afterEach(() => vi.restoreAllMocks());

  it("asks before leaving unsaved changes, and stays when told to", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    nav.pathname = "/settings/profile";
    auth.isAdmin = true;
    render(
      <SettingsLayout>
        <UnsavedEdit />
      </SettingsLayout>
    );
    const search = screen.getByLabelText("Search settings");
    fireEvent.change(search, { target: { value: "audit" } });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(confirm).toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("opens the first match when nothing is unsaved", () => {
    nav.pathname = "/settings/profile";
    auth.isAdmin = true;
    render(
      <SettingsLayout>
        <p>page</p>
      </SettingsLayout>
    );
    const search = screen.getByLabelText("Search settings");
    fireEvent.change(search, { target: { value: "audit" } });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(router.push).toHaveBeenCalledWith("/settings/audit");
  });
});
