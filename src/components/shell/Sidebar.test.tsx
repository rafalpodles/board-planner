// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, act, fireEvent } from "@testing-library/react";
import { Sidebar } from "./Sidebar";
import { useLeaveGuard } from "@/hooks/use-leave-guard";

const { api, auth, nav, theme, projectsState, replace } = vi.hoisted(() => ({
  replace: vi.fn(),
  api: { get: vi.fn() },
  auth: {
    user: null as { fullName: string; role: string } | null,
    isAdmin: true,
    logout: vi.fn(),
  },
  nav: { pathname: "/projects" },
  theme: { theme: "dark", preference: "system", setPreference: vi.fn() },
  projectsState: { projects: [] as unknown[], isLoading: false, reload: vi.fn() },
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("./FleetPanel", () => ({ FleetPanel: () => <div data-testid="fleet-panel" /> }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("@/hooks/use-projects", () => ({ useProjects: () => projectsState }));
const guideState = vi.hoisted(() => ({ guide: null as unknown }));
vi.mock("@/hooks/use-setup-guide", () => ({ useSetupGuide: () => ({ guide: guideState.guide, hide: vi.fn() }) }));
vi.mock("@/components/ThemeProvider", () => ({ useTheme: () => theme }));
vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ replace }),
}));
vi.mock("next/image", () => ({
  default: (props: { alt?: string }) => <span data-testid="logo" aria-label={props.alt} />,
}));

function renderSidebar(
  props: {
    mobileOpen?: boolean;
    onCloseMobile?: () => void;
    menuButtonRef?: React.RefObject<HTMLElement | null>;
    onOpenSearch?: () => void;
  } = {}
) {
  return render(
    <Sidebar
      mobileOpen={props.mobileOpen ?? false}
      onNavigate={() => {}}
      onCloseMobile={props.onCloseMobile ?? (() => {})}
      menuButtonRef={props.menuButtonRef}
      onOpenSearch={props.onOpenSearch ?? (() => {})}
    />
  );
}

// jsdom/happy-dom answer every media query with false, so the drawer branch only
// runs when matchMedia is told the viewport is narrow
function setViewport(mobile: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: mobile && query.includes("max-width"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  api.get.mockReset();
  api.get.mockImplementation((url: string) =>
    Promise.resolve(url.startsWith("/api/search") ? [] : { count: 0 })
  );
  auth.user = { fullName: "Admin User", role: "admin" };
  auth.isAdmin = true;
  nav.pathname = "/projects";
  projectsState.projects = [];
  guideState.guide = null;
  localStorage.clear();
});

afterEach(cleanup);

describe("Sidebar", () => {
  it("renders nothing until a user is known", () => {
    auth.user = null;
    const { container } = renderSidebar();
    expect(container.querySelector("aside")).toBeNull();
  });

  it("shows no unread badge at zero", async () => {
    api.get.mockResolvedValue({ count: 0 });
    renderSidebar();
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(screen.queryByText("0")).toBeNull();
  });

  it("shows the unread count", async () => {
    api.get.mockResolvedValue({ count: 3 });
    renderSidebar();
    expect(await screen.findByText("3")).toBeTruthy();
  });

  it("caps the unread count at 99+", async () => {
    api.get.mockResolvedValue({ count: 150 });
    renderSidebar();
    expect(await screen.findByText("99+")).toBeTruthy();
    expect(screen.queryByText("150")).toBeNull();
  });

  it("keeps the logo, as a link home, on the collapsed rail", async () => {
    localStorage.setItem("sidebar-collapsed", "1");
    renderSidebar({ mobileOpen: false });
    await waitFor(() => expect(screen.queryByText("My Tasks")).toBeNull());
    expect(screen.getByLabelText("Board Planner").getAttribute("href")).toBe("/projects");
    expect(screen.getByTestId("logo")).toBeTruthy();
  });

  it("hides labels when collapsed on desktop", async () => {
    localStorage.setItem("sidebar-collapsed", "1");
    renderSidebar({ mobileOpen: false });
    await waitFor(() => expect(screen.queryByText("My Tasks")).toBeNull());
    // The icon still has to name itself for anyone hovering the rail
    expect(screen.getByTitle("My Tasks")).toBeTruthy();
  });

  // The drawer is always 260px wide, so a stored collapse must not strip its labels
  it("keeps labels when the drawer is open, even if collapse is stored", async () => {
    localStorage.setItem("sidebar-collapsed", "1");
    renderSidebar({ mobileOpen: true });
    expect(await screen.findByText("My Tasks")).toBeTruthy();
    expect(screen.getByText("Notifications")).toBeTruthy();
  });

  it("shows the machines in the open sidebar and hides them on the collapsed rail", async () => {
    renderSidebar();
    expect((await screen.findByTestId("fleet-panel")).parentElement!.hidden).toBe(false);
    cleanup();
    localStorage.setItem("sidebar-collapsed", "1");
    renderSidebar({ mobileOpen: false });
    await waitFor(() => expect(screen.queryByText("My Tasks")).toBeNull());
    // Kept mounted and hidden, so a hover over the rail neither refetches nor forgets the fold
    expect(screen.getByTestId("fleet-panel").parentElement!.hidden).toBe(true);
  });

  it("shows labels when not collapsed", async () => {
    renderSidebar();
    expect(await screen.findByText("My Tasks")).toBeTruthy();
  });

  it("round-trips the collapse choice through localStorage", async () => {
    renderSidebar();
    await screen.findByText("My Tasks");

    await act(async () => {
      screen.getByLabelText("Collapse sidebar").click();
    });

    expect(localStorage.getItem("sidebar-mode")).toBe("collapsed");
    expect(screen.queryByText("My Tasks")).toBeNull();

    await act(async () => {
      screen.getByLabelText("Expand sidebar").click();
    });

    expect(localStorage.getItem("sidebar-mode")).toBe("expanded");
    expect(screen.getByText("My Tasks")).toBeTruthy();
  });

  // The choice used to be one boolean; a browser that stored it must keep its rail
  it("reads the old collapsed flag when no mode was stored", async () => {
    localStorage.setItem("sidebar-collapsed", "1");
    renderSidebar();
    await waitFor(() => expect(screen.queryByText("My Tasks")).toBeNull());
    expect(screen.getByLabelText("Expand sidebar")).toBeTruthy();
  });

  describe("expand on hover", () => {
    async function renderHoverSidebar() {
      localStorage.setItem("sidebar-mode", "hover");
      const { container } = renderSidebar();
      await waitFor(() => expect(screen.queryByText("My Tasks")).toBeNull());
      return container.querySelector("aside")!;
    }

    it("rests as the narrow rail and leaves its width in the layout", async () => {
      const aside = await renderHoverSidebar();
      expect(aside.className).toContain("md:w-14");
      expect(aside.className).toContain("md:fixed");
      expect(aside.previousElementSibling?.className).toContain("w-14");
    });

    it("opens over the page once the pointer rests on it, and closes when it leaves", async () => {
      const aside = await renderHoverSidebar();

      fireEvent.pointerEnter(aside, { pointerType: "mouse" });
      expect(await screen.findByText("My Tasks")).toBeTruthy();
      expect(aside.className).toContain("md:w-[260px]");
      expect(aside.previousElementSibling?.className).toContain("w-14");

      fireEvent.pointerLeave(aside, { pointerType: "mouse" });
      await waitFor(() => expect(screen.queryByText("My Tasks")).toBeNull());
    });

    it("does not open for a pointer that only passes over the edge", async () => {
      const aside = await renderHoverSidebar();
      fireEvent.pointerEnter(aside, { pointerType: "mouse" });
      fireEvent.pointerLeave(aside, { pointerType: "mouse" });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(screen.queryByText("My Tasks")).toBeNull();
    });

    it("opens for a keyboard user who tabs into the rail", async () => {
      const aside = await renderHoverSidebar();
      fireEvent.keyDown(document.body, { key: "Tab" });
      fireEvent.focus(screen.getByTitle("My Tasks"));
      expect(await screen.findByText("My Tasks")).toBeTruthy();
      fireEvent.blur(screen.getByText("My Tasks").closest("a")!, { relatedTarget: document.body });
      await waitFor(() => expect(screen.queryByText("My Tasks")).toBeNull());
      expect(aside.className).toContain("md:w-14");
    });

    it("does not open for focus handed back by script, such as when the search palette closes", async () => {
      const aside = await renderHoverSidebar();
      fireEvent.keyDown(document.body, { key: "Escape" });
      fireEvent.focus(screen.getByTitle("My Tasks"));
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(aside.className).toContain("md:w-14");
    });

    it("does not open for a finger tapping the rail", async () => {
      const aside = await renderHoverSidebar();
      fireEvent.pointerEnter(aside, { pointerType: "touch" });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(aside.className).toContain("md:w-14");
    });

    it("does not open for the focus a click leaves behind", async () => {
      const aside = await renderHoverSidebar();
      const link = screen.getByTitle("My Tasks");
      fireEvent.pointerDown(link);
      fireEvent.focus(link);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(screen.queryByText("My Tasks")).toBeNull();
      expect(aside.className).toContain("md:w-14");
    });

    it("pins open from the header button", async () => {
      await renderHoverSidebar();
      await act(async () => {
        screen.getByLabelText("Pin sidebar open").click();
      });
      expect(localStorage.getItem("sidebar-mode")).toBe("expanded");
      expect(screen.getByText("My Tasks")).toBeTruthy();
    });

    it("is one of the three choices in the account menu", async () => {
      await renderHoverSidebar();
      await act(async () => {
        screen.getByText("A").closest("button")!.click();
      });
      const group = screen.getByRole("group", { name: "Sidebar" });
      const pressed = Array.from(group.querySelectorAll("button")).filter(
        (b) => b.getAttribute("aria-pressed") === "true",
      );
      expect(pressed.map((b) => b.textContent)).toEqual(["Expand on Hover"]);

      await act(async () => {
        screen.getByText("Collapsed").click();
      });
      expect(localStorage.getItem("sidebar-mode")).toBe("collapsed");
    });
  });

  // The Settings row this used to assert on left with the Instance group (CP-216);
  // the rule itself is covered by nav-active.test.ts and the collapsed-rail case
  it("marks only the nav item the route belongs to", async () => {
    nav.pathname = "/my-tasks";
    renderSidebar();
    const myTasks = await screen.findByText("My Tasks");
    expect(myTasks.closest("a")?.getAttribute("aria-current")).toBe("page");
    expect(screen.getByText("Notifications").closest("a")?.getAttribute("aria-current")).toBeNull();
  });

  // The expanded sidebar hands the Projects group to ProjectTree, the collapsed
  // rail to ProjectRail; either way a project's own screens stay one click away
  it("keeps the project's Board and Sprints reachable on the collapsed rail", async () => {
    localStorage.setItem("sidebar-collapsed", "1");
    nav.pathname = "/projects/TP/tasks/1";
    projectsState.projects = [
      { _id: "1", key: "TP", name: "Test Project", icon: "🚀", taskCount: 2, hasActiveSprint: false },
      { _id: "2", key: "MOB", name: "Mobile App", icon: "📱", taskCount: 0, hasActiveSprint: false },
    ];
    renderSidebar({ mobileOpen: false });
    expect((await screen.findByLabelText("Sprints")).getAttribute("href")).toBe(
      "/projects/TP/sprints",
    );
    expect(screen.getByLabelText("Board").getAttribute("href")).toBe("/projects/TP");
    expect(screen.getByLabelText("Mobile App").getAttribute("href")).toBe("/projects/MOB");
    expect(screen.getByLabelText("All Projects").getAttribute("href")).toBe("/projects");
  });
});

// The drawer painted a scrim and blocked the page visually, but owed it none of
// a modal's actual contract: Escape did nothing and Tab walked straight past it
describe("Sidebar as a mobile drawer", () => {
  afterEach(() => setViewport(false));

  it("presents itself as a dialog only while it is a drawer", async () => {
    setViewport(true);
    const { container } = renderSidebar({ mobileOpen: true });
    await waitFor(() => {
      const aside = container.querySelector("aside")!;
      expect(aside.getAttribute("role")).toBe("dialog");
      expect(aside.getAttribute("aria-modal")).toBe("true");
      expect(aside.getAttribute("aria-label")).toBe("Navigation");
    });
  });

  it("is plain layout above the breakpoint, even when mobileOpen is set", async () => {
    setViewport(false);
    const { container } = renderSidebar({ mobileOpen: true });
    await waitFor(() => expect(screen.getByText("My Tasks")).toBeTruthy());
    const aside = container.querySelector("aside")!;
    expect(aside.getAttribute("role")).toBeNull();
    expect(aside.getAttribute("aria-modal")).toBeNull();
  });

  it("closes on Escape", async () => {
    setViewport(true);
    const onCloseMobile = vi.fn();
    renderSidebar({ mobileOpen: true, onCloseMobile });
    await waitFor(() => expect(screen.getByLabelText("Close navigation")).toBeTruthy());

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onCloseMobile).toHaveBeenCalledTimes(1);
  });

  it("does not answer Escape when it is not a drawer", async () => {
    setViewport(false);
    const onCloseMobile = vi.fn();
    renderSidebar({ mobileOpen: false, onCloseMobile });
    await waitFor(() => expect(screen.getByText("My Tasks")).toBeTruthy());

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onCloseMobile).not.toHaveBeenCalled();
  });

  it("keeps Tab inside itself", async () => {
    setViewport(true);
    const { container } = renderSidebar({ mobileOpen: true });
    const aside = await waitFor(() => container.querySelector("aside")!);
    const stops = [...aside.querySelectorAll<HTMLElement>("a[href], button")];
    const last = stops[stops.length - 1];

    last.focus();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });
    expect(aside.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(stops[0]);
  });

  it("labels its close control for the drawer, not the desktop rail", async () => {
    setViewport(true);
    renderSidebar({ mobileOpen: true });
    await waitFor(() => expect(screen.getByLabelText("Close navigation")).toBeTruthy());
    expect(screen.queryByLabelText("Collapse sidebar")).toBeNull();
  });

  it("closes when that control is used", async () => {
    setViewport(true);
    const onCloseMobile = vi.fn();
    renderSidebar({ mobileOpen: true, onCloseMobile });
    const close = await screen.findByLabelText("Close navigation");
    await act(async () => close.click());
    expect(onCloseMobile).toHaveBeenCalledTimes(1);
  });

  it("still says Collapse sidebar on the desktop layout", async () => {
    setViewport(false);
    renderSidebar({ mobileOpen: false });
    await waitFor(() => expect(screen.getByLabelText("Collapse sidebar")).toBeTruthy());
  });

  it("returns focus to whatever opened it", async () => {
    setViewport(true);
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    const menuButtonRef = { current: trigger };

    const { unmount } = renderSidebar({ mobileOpen: true, menuButtonRef });
    await waitFor(() => expect(screen.getByLabelText("Close navigation")).toBeTruthy());
    await act(async () => unmount());

    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});

// CP-197 moved search out of the sidebar into a single centered layer; what is
// left here is a trigger, and the nav must never be replaced by results again
describe("Sidebar search row", () => {
  it("opens the search layer instead of searching in place", async () => {
    const onOpenSearch = vi.fn();
    renderSidebar({ onOpenSearch });
    const row = await screen.findByRole("button", { name: "Search" });

    await act(async () => row.click());
    expect(onOpenSearch).toHaveBeenCalled();
  });

  // It stopped being a field when it stopped searching; looking like one was the lie
  it("looks like the other nav rows, not like an input", async () => {
    renderSidebar();
    const row = await screen.findByRole("button", { name: "Search" });
    const myTasks = screen.getByText("My Tasks").closest("a")!;

    expect(row.className).toBe(myTasks.className);
    expect(row.querySelector("kbd")).toBeNull();
  });

  // BP-494: the phone's magnifier opens /search, so a drawer row that opened the palette
  // instead put two different searches on one screen.
  it("is a link to the search page in the drawer, and a palette trigger otherwise", async () => {
    setViewport(true);
    renderSidebar({ mobileOpen: true });
    const inDrawer = await screen.findByRole("link", { name: "Search" });
    expect(inDrawer.getAttribute("href")).toBe("/search");
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();

    cleanup();
    setViewport(false);
    renderSidebar({ mobileOpen: false });
    expect(await screen.findByRole("button", { name: "Search" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Search" })).toBeNull();
  });

  it("still announces the shortcut that reaches it", async () => {
    renderSidebar();
    const row = await screen.findByRole("button", { name: "Search" });
    expect(row.getAttribute("aria-keyshortcuts")).toBe("Meta+K Control+K");
  });

  it("sits in the same list position whether the rail is open or collapsed", async () => {
    const namesInOrder = () =>
      [...document.querySelectorAll("nav a, nav button")]
        .map((el) => el.textContent?.trim() || el.getAttribute("aria-label"))
        .slice(0, 3);

    renderSidebar();
    await waitFor(() => expect(screen.getByText("My Tasks")).toBeTruthy());
    expect(namesInOrder()[0]).toBe("Search");

    cleanup();
    localStorage.setItem("sidebar-collapsed", "1");
    renderSidebar();
    await waitFor(() => expect(screen.queryByText("My Tasks")).toBeNull());
    expect(namesInOrder()[0]).toBe("Search");
  });

  it("never puts a search field or results in the nav", async () => {
    renderSidebar();
    await waitFor(() => expect(screen.getByText("My Tasks")).toBeTruthy());
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("keeps a way into search from the collapsed rail", async () => {
    const onOpenSearch = vi.fn();
    localStorage.setItem("sidebar-collapsed", "1");
    renderSidebar({ onOpenSearch });
    await waitFor(() => expect(screen.queryByText("My Tasks")).toBeNull());

    await act(async () => screen.getByRole("button", { name: "Search" }).click());
    expect(onOpenSearch).toHaveBeenCalled();
  });
});

// CP-216: the same page hangs off the user menu, so the Instance group was
// one entry pretending to be a section
describe("Sidebar instance settings", () => {
  it("offers no Instance group in the nav", async () => {
    renderSidebar();
    await waitFor(() => expect(screen.getByText("My Tasks")).toBeTruthy());
    expect(screen.queryByText("Instance")).toBeNull();
    expect(screen.queryByRole("link", { name: "Settings" })).toBeNull();
  });

  it("still reaches settings from the user menu", async () => {
    renderSidebar();
    await waitFor(() => expect(screen.getByText("Admin User")).toBeTruthy());

    await act(async () => screen.getByText("Admin User").closest("button")!.click());
    const link = screen.getByRole("link", { name: "Settings" });
    expect(link.getAttribute("href")).toBe("/settings");
  });
});

describe("signing out with unsaved work on screen", () => {
  function Unsaved() {
    useLeaveGuard(true, "Leave without saving?");
    return null;
  }

  it("asks first, and stays signed in when told no", async () => {
    auth.user = { fullName: "Owner Name", role: "admin" };
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<Unsaved />);
    renderSidebar();

    await act(async () => screen.getByRole("button", { name: /Owner Name/ }).click());
    await act(async () => screen.getByRole("button", { name: "Sign Out" }).click());

    expect(confirm).toHaveBeenCalledWith("Leave without saving?");
    expect(auth.logout).not.toHaveBeenCalled();
    confirm.mockRestore();
  });
});

describe("Logout (BP-1023)", () => {
  const assign = vi.fn();
  const realLocation = window.location;

  beforeEach(() => {
    replace.mockReset();
    assign.mockReset();
    Object.defineProperty(window, "location", { configurable: true, value: { ...realLocation, assign } });
    auth.user = { fullName: "Owner Name", role: "admin" };
  });

  afterEach(() => {
    Object.defineProperty(window, "location", { configurable: true, value: realLocation });
  });

  async function logOut() {
    renderSidebar();
    await act(async () => screen.getByRole("button", { name: /Owner Name/ }).click());
    await act(async () => screen.getByRole("button", { name: "Sign Out" }).click());
  }

  it("goes to the e-mail step of the hosted sign-in, not back to the organisation the person is leaving", async () => {
    auth.logout.mockResolvedValue("https://login.board-planner.com");

    await logOut();

    expect(assign).toHaveBeenCalledWith("https://login.board-planner.com/?switch");
    expect(replace).not.toHaveBeenCalled();
  });

  it("goes to the instance's own /login where there is no hosted sign-in", async () => {
    auth.logout.mockResolvedValue(null);

    await logOut();

    expect(replace).toHaveBeenCalledWith("/login");
    expect(assign).not.toHaveBeenCalled();
  });
});

// BP-1034
describe("Sidebar and the setup guide", () => {
  const guide = {
    show: true,
    steps: [
      { id: "tasks", group: "board", done: false, locked: false },
      { id: "team", group: "board", done: false, locked: false },
    ],
  };

  beforeEach(() => {
    setViewport(false);
    nav.pathname = "/projects/ORB";
    guideState.guide = guide;
  });

  it("opens the full sidebar for the guide from the collapsed rail, and leaves what the person chose alone", async () => {
    localStorage.setItem("sidebar-mode", "collapsed");
    renderSidebar();

    fireEvent.click(await screen.findByTestId("setup-guide-card"));

    expect(await screen.findByTestId("setup-guide-panel")).toBeTruthy();
    expect(localStorage.getItem("sidebar-mode")).toBe("collapsed");
  });

  it("goes back to the rail, as chosen, when the guide is closed", async () => {
    localStorage.setItem("sidebar-mode", "collapsed");
    renderSidebar();
    fireEvent.click(await screen.findByTestId("setup-guide-card"));

    fireEvent.click(await screen.findByTestId("setup-guide-close"));

    expect(screen.getByTestId("setup-guide-card").getAttribute("aria-label")).toMatch(/^Setup Guide/);
    expect(localStorage.getItem("sidebar-mode")).toBe("collapsed");
    expect(document.activeElement).toBe(screen.getByTestId("setup-guide-card"));
  });

  it("puts focus on the guide's heading when it opens", async () => {
    renderSidebar();

    fireEvent.click(await screen.findByTestId("setup-guide-card"));

    expect(document.activeElement?.textContent?.trim()).toBe("Setup Guide");
  });

  it("closes the guide when the sidebar is collapsed with its own button", async () => {
    renderSidebar();
    fireEvent.click(await screen.findByTestId("setup-guide-card"));

    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));

    expect(screen.queryByTestId("setup-guide-panel")).toBeNull();
  });

  it("gives only the guide up with the collapse button when the person chose the rail, and says so", async () => {
    localStorage.setItem("sidebar-mode", "collapsed");
    renderSidebar();
    fireEvent.click(await screen.findByTestId("setup-guide-card"));

    fireEvent.click(screen.getByRole("button", { name: "Close setup guide" }));

    expect(screen.queryByTestId("setup-guide-panel")).toBeNull();
    expect(localStorage.getItem("sidebar-mode")).toBe("collapsed");
  });
});

// BP-1199: scrollbars are hidden app-wide, so the nav's last rows were cut with nothing saying so
describe("the fade under the nav when it scrolls", () => {
  let metrics = { scrollHeight: 0, scrollTop: 0, clientHeight: 0 };
  let resized: ((entries: unknown[]) => void)[] = [];
  const observed = new Set<Element>();

  beforeEach(() => {
    resized = [];
    observed.clear();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: (entries: unknown[]) => void) {
          resized.push(callback);
        }
        observe(target: Element) {
          observed.add(target);
        }
        disconnect() {
          observed.clear();
        }
      }
    );
    for (const key of ["scrollHeight", "scrollTop", "clientHeight"] as const) {
      const original = Object.getOwnPropertyDescriptor(Element.prototype, key)?.get
        ?? Object.getOwnPropertyDescriptor(HTMLElement.prototype, key)?.get;
      vi.spyOn(HTMLElement.prototype, key, "get").mockImplementation(function (this: HTMLElement) {
        return this.tagName === "NAV" ? metrics[key] : (original?.call(this) ?? 0);
      });
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const nav = () => screen.getByRole("navigation");
  // happy-dom reports a never-set maskImage as undefined and a cleared one as ""
  const maskOf = () => nav().style.maskImage ?? "";

  it("fades the bottom edge while rows run past it", async () => {
    metrics = { scrollHeight: 484, scrollTop: 0, clientHeight: 428 };
    renderSidebar();

    await waitFor(() => expect(maskOf()).toContain("transparent"));
  });

  it("drops the fade once scrolled to the end", async () => {
    metrics = { scrollHeight: 484, scrollTop: 0, clientHeight: 428 };
    renderSidebar();
    await waitFor(() => expect(maskOf()).toContain("transparent"));

    metrics = { scrollHeight: 484, scrollTop: 56, clientHeight: 428 };
    fireEvent.scroll(nav());

    expect(maskOf()).toBe("");
  });

  it("never fades a nav that fits", async () => {
    metrics = { scrollHeight: 300, scrollTop: 0, clientHeight: 428 };
    renderSidebar();
    await screen.findByTestId("fleet-panel");

    expect(maskOf()).toBe("");
  });

  it("fades when the content grows inside the nav without the nav changing size", async () => {
    metrics = { scrollHeight: 300, scrollTop: 0, clientHeight: 428 };
    renderSidebar();
    const fleet = await screen.findByTestId("fleet-panel");
    expect(maskOf()).toBe("");
    expect(observed.has(fleet.parentElement!)).toBe(true);

    metrics = { scrollHeight: 484, scrollTop: 0, clientHeight: 428 };
    act(() => resized.forEach((callback) => callback([])));

    expect(maskOf()).toContain("transparent");
  });

  it("keeps watching the children that replace the tree when the sidebar collapses to its rail", async () => {
    renderSidebar();
    await screen.findByTestId("fleet-panel");

    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeTruthy());

    await waitFor(() => expect(Array.from(nav().children).every((child) => observed.has(child))).toBe(true));
  });
});
