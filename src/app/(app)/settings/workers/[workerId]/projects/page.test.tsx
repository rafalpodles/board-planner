// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { LIST_REFRESH_FAILED } from "@/lib/list-refresh";
import { SettingsTestFrame } from "@/components/settings/settings-test-frame";
import Page from "./page";

/**
 * BP-585. The catalogue was re-read under the same `try` as the PUT that saved it, so a failed
 * re-read painted "Could not save" beside the "Saved." the same handler had just set — one save,
 * two contradictory answers.
 */

const { api, auth } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() },
  auth: { isAdmin: false },
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("next/navigation", () => ({ useParams: () => ({ workerId: "w1" }) }));

const VIEW = {
  worker: { _id: "w1", name: "Studio", host: "studio.local" },
  catalogue: [
    {
      project: "p1",
      key: "BP",
      name: "Board Planner",
      repositoryUrl: "git@github.com:rafalpodles/board-planner.git",
      available: true,
      workersEnabled: true,
      servedHere: true,
      wanted: true,
      canEnable: true,
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  auth.isAdmin = false;
  api.get.mockResolvedValue(VIEW);
  api.put.mockResolvedValue({ leftDisabled: [] });
});
afterEach(cleanup);

const goToSection = vi.fn();

function MachineProjectsPage() {
  return (
    <SettingsTestFrame onGoToSection={goToSection}>
      <Page />
    </SettingsTestFrame>
  );
}

const saveButton = () => screen.getByRole("button", { name: "Save Changes" }) as HTMLButtonElement;

async function tick() {
  const box = await screen.findByRole("checkbox");
  await act(async () => box.click());
}

async function saveOnce() {
  render(<MachineProjectsPage />);
  await tick();
  await act(async () => saveButton().click());
}

describe("saving the machine's projects", () => {
  it("says the list is stale, not that the save failed, when only the re-read fails", async () => {
    api.get.mockResolvedValueOnce(VIEW).mockRejectedValueOnce(new Error("read timed out"));

    await saveOnce();

    await waitFor(() => expect(screen.getByText(LIST_REFRESH_FAILED)).toBeTruthy());
    // The save landed, and the screen still says so
    expect(screen.getByText(/^Saved\./)).toBeTruthy();
    expect(screen.queryByText("read timed out")).toBeNull();
    expect(screen.queryByText("Could not save")).toBeNull();
  });

  it("says the save failed, and claims nothing was saved, when the write fails", async () => {
    api.put.mockRejectedValueOnce(new Error("the machine is gone"));

    await saveOnce();

    await waitFor(() => expect(screen.getByText("the machine is gone")).toBeTruthy());
    expect(screen.queryByText(/^Saved\./)).toBeNull();
    expect(screen.queryByText(LIST_REFRESH_FAILED)).toBeNull();
    // The failed write is not followed by a read
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  // The control: nothing above would notice a handler that stopped saying anything at all
  it("says only that it saved when both calls land", async () => {
    await saveOnce();

    await waitFor(() => expect(screen.getByText(/^Saved\./)).toBeTruthy());
    expect(screen.queryByText(LIST_REFRESH_FAILED)).toBeNull();
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  // The line that clears "Saved." exists for a second save, and every test above performs one
  // from a clean screen where there is nothing to clear
  it("does not leave the previous Saved. standing when a second save fails", async () => {
    await saveOnce();
    await waitFor(() => expect(screen.getByText(/^Saved\./)).toBeTruthy());

    api.put.mockRejectedValueOnce(new Error("the machine is gone"));
    await tick();
    await act(async () => saveButton().click());

    await waitFor(() => expect(screen.getByText("the machine is gone")).toBeTruthy());
    expect(screen.queryByText(/^Saved\./)).toBeNull();
  });

  // The bar goes away with nothing left to save, and a failed write leaves it up to try again
  it("clears the bar when the save lands and keeps it when it does not", async () => {
    api.get.mockResolvedValueOnce(VIEW).mockRejectedValueOnce(new Error("read timed out"));
    await saveOnce();
    await waitFor(() => expect(screen.getByText(LIST_REFRESH_FAILED)).toBeTruthy());
    expect(screen.queryByText("1 unsaved change")?.closest("[aria-hidden]")?.getAttribute("aria-hidden")).not.toBe("false");

    cleanup();
    api.get.mockResolvedValue(VIEW);
    api.put.mockRejectedValueOnce(new Error("the machine is gone"));
    await saveOnce();
    await waitFor(() => expect(screen.getByText("the machine is gone")).toBeTruthy());
    expect(screen.getByText("1 unsaved change")).toBeTruthy();
    expect(saveButton().disabled).toBe(false);
  });

  it("offers nothing to save until a tick changes, and nothing again once it is put back", async () => {
    render(<MachineProjectsPage />);
    await screen.findByRole("checkbox");
    expect(screen.queryByRole("button", { name: "Save Changes" })).toBeNull();

    await tick();
    expect(screen.getByText("1 unsaved change")).toBeTruthy();
    expect(screen.getByText("Projects for Studio", { selector: "button" })).toBeTruthy();

    await tick();
    expect(screen.queryByRole("button", { name: "Save Changes" })).toBeNull();
    expect(api.put).not.toHaveBeenCalled();
  });

  it("puts the ticks back as they were saved on Discard", async () => {
    render(<MachineProjectsPage />);
    await tick();
    await act(async () => screen.getByRole("button", { name: "Discard" }).click());

    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByText(/Saving removes/)).toBeNull();
    expect(api.put).not.toHaveBeenCalled();
  });

  // The stale-list caveat is not a failure, and the page's red is what a failure looks like
  it("says the list is stale in a different voice from a failure", async () => {
    api.get.mockResolvedValueOnce(VIEW).mockRejectedValueOnce(new Error("read timed out"));
    await saveOnce();

    const line = await screen.findByText(LIST_REFRESH_FAILED);
    expect(line.className).toContain("text-warning");
    expect(document.querySelectorAll(".text-danger")).toHaveLength(0);
  });

  // The warning is future tense — "Saving removes a checkout from this machine" — so it must not
  // outlive the save that did it. It is built from `view`, which a failed re-read leaves stale
  // BP-378, criterion 8. This shipped saying "It names the directory before it deletes anything",
  // which it never did and cannot: the socket carries no paths, so the directory is known only to
  // the machine, and the one the server could infer from a heartbeat is matched by a looser rule
  // than the one the app deletes by. A warning pointing at the wrong directory is worse than none.
  it("says the machine will ask, rather than claiming this screen names the directory", async () => {
    render(<MachineProjectsPage />);
    await screen.findByRole("checkbox");

    await act(async () => {
      (screen.getByRole("checkbox") as HTMLInputElement).click();
    });

    const warning = screen.getByText(/Saving removes/).parentElement!;
    expect(warning.textContent).toContain("Saving does not delete anything");
    expect(warning.textContent).toContain("The app asks on the machine first");
    expect(warning.textContent).toContain("naming every directory it is about to remove");
    expect(warning.textContent).not.toContain("It names the directory");
  });

  // The same promise in the other tense: the app reads the catalogue when it connects to the
  // worker, not on a poll, so "right after you save" was a claim about a moment nobody can name
  it("does not promise the clone happens right after the save", async () => {
    const absent = {
      ...VIEW,
      catalogue: [{ ...VIEW.catalogue[0], wanted: false, servedHere: false }],
    };
    api.get.mockResolvedValue(absent);
    render(<MachineProjectsPage />);
    await screen.findByRole("checkbox");

    await act(async () => {
      (screen.getByRole("checkbox") as HTMLInputElement).click();
    });

    const line = screen.getByText(/will be cloned by the app/);
    expect(line.textContent).toContain("the next time it connects to the worker");
    expect(line.textContent).not.toContain("right after you save");
  });

  it("stops promising a removal that has already happened", async () => {
    api.get.mockResolvedValueOnce(VIEW).mockRejectedValueOnce(new Error("read timed out"));
    render(<MachineProjectsPage />);
    await screen.findByRole("checkbox");

    await act(async () => {
      (screen.getByRole("checkbox") as HTMLInputElement).click();
    });
    expect(screen.getByText(/Saving removes/)).toBeTruthy();

    await act(async () => saveButton().click());

    await waitFor(() => expect(screen.getByText(LIST_REFRESH_FAILED)).toBeTruthy());
    expect(screen.queryByText(/Saving removes/)).toBeNull();
    expect(screen.queryByText("connected")).toBeNull();
  });

  // `servedHere` is what the machine reported having. The write records a wish; the clone happens
  // later, so patching it upward paints a checkout that does not exist and swallows the line
  // saying one is on its way
  it("never claims a checkout the machine has not reported", async () => {
    const absent = {
      ...VIEW,
      catalogue: [{ ...VIEW.catalogue[0], wanted: false, servedHere: false }],
    };
    api.get.mockResolvedValueOnce(absent).mockRejectedValueOnce(new Error("read timed out"));
    render(<MachineProjectsPage />);
    await screen.findByRole("checkbox");

    await act(async () => {
      (screen.getByRole("checkbox") as HTMLInputElement).click();
    });
    await act(async () => saveButton().click());

    await waitFor(() => expect(screen.getByText(LIST_REFRESH_FAILED)).toBeTruthy());
    expect(screen.queryByText("connected")).toBeNull();
    expect(screen.getByText(/will be cloned by the app/)).toBeTruthy();
  });

  // The write really does throw the workers switch, for everything the response did not name as
  // left off — so the row must stop offering to do what the save just did
  it("stops offering to switch on what the save switched on", async () => {
    const off = {
      ...VIEW,
      catalogue: [{ ...VIEW.catalogue[0], wanted: false, servedHere: false, workersEnabled: false }],
    };
    api.get.mockResolvedValueOnce(off).mockRejectedValueOnce(new Error("read timed out"));
    render(<MachineProjectsPage />);
    await screen.findByRole("checkbox");

    await act(async () => {
      (screen.getByRole("checkbox") as HTMLInputElement).click();
    });
    await act(async () => saveButton().click());

    await waitFor(() => expect(screen.getByText(LIST_REFRESH_FAILED)).toBeTruthy());
    expect(screen.queryByText(/does not run machines/)).toBeNull();
  });

  // ...and keeps offering it for the one the server said it left off
  it("keeps the warning for a project the server left switched off", async () => {
    const off = {
      ...VIEW,
      catalogue: [{ ...VIEW.catalogue[0], wanted: false, servedHere: false, workersEnabled: false }],
    };
    api.get.mockResolvedValueOnce(off).mockRejectedValueOnce(new Error("read timed out"));
    api.put.mockResolvedValueOnce({ leftDisabled: ["BP"] });
    render(<MachineProjectsPage />);
    await screen.findByRole("checkbox");

    await act(async () => {
      (screen.getByRole("checkbox") as HTMLInputElement).click();
    });
    await act(async () => saveButton().click());

    await waitFor(() => expect(screen.getByText(LIST_REFRESH_FAILED)).toBeTruthy());
    expect(screen.getByText(/tick it again to turn that on/)).toBeTruthy();
  });

  // Unticking and ticking again leaves the set as it was saved, and the save still has work to do:
  // it is what turns workers on for a board that was ticked while they were off
  it("lets a project that is already ticked be ticked again to turn its workers on", async () => {
    api.get.mockResolvedValue({
      ...VIEW,
      catalogue: [{ ...VIEW.catalogue[0], wanted: true, workersEnabled: false, canEnable: true }],
    });
    render(<MachineProjectsPage />);
    expect(await screen.findByText(/untick it and tick it again to turn that on/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save Changes" })).toBeNull();

    await tick();
    await tick();
    expect(screen.getByText("1 unsaved change")).toBeTruthy();
    await act(async () => saveButton().click());
    expect(api.put).toHaveBeenCalledWith("/api/workers/w1/projects", { projects: ["p1"] });
  });

  it.each([
    ["this person cannot enable", { canEnable: false }],
    ["an admin has locked off", { locked: true }],
  ])("has nothing to save when a project %s is ticked again", async (_, row) => {
    api.get.mockResolvedValue({
      ...VIEW,
      catalogue: [{ ...VIEW.catalogue[0], wanted: true, workersEnabled: false, ...row }],
    });
    render(<MachineProjectsPage />);
    await tick();
    expect(screen.getByText("1 unsaved change")).toBeTruthy();
    await tick();
    expect(screen.queryByRole("button", { name: "Save Changes" })).toBeNull();
  });

  it("clears what the last save said on Discard", async () => {
    api.put.mockRejectedValueOnce(new Error("the machine is gone"));
    await saveOnce();
    await waitFor(() => expect(screen.getByText("the machine is gone")).toBeTruthy());

    await act(async () => screen.getByRole("button", { name: "Discard" }).click());
    expect(screen.queryByText("the machine is gone")).toBeNull();
  });

  // The machine still reports the checkout until its app has asked, so the re-read says so too
  it("stops promising a removal once it is saved, though the machine still has the checkout", async () => {
    api.get
      .mockResolvedValueOnce(VIEW)
      .mockResolvedValueOnce({ ...VIEW, catalogue: [{ ...VIEW.catalogue[0], wanted: false, servedHere: true }] });
    await saveOnce();
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));

    expect(screen.getByText(/not ticked; the app offers to remove its checkout/)).toBeTruthy();
    expect(screen.queryByText(/Saving removes/)).toBeNull();
  });

  it.each([
    [true, "workers"],
    [false, "machines"],
  ])("counts its changes under the section this person has (admin: %s)", async (isAdmin, section) => {
    auth.isAdmin = isAdmin;
    render(<MachineProjectsPage />);
    await tick();
    screen.getByRole("button", { name: "Projects for Studio" }).click();
    expect(goToSection).toHaveBeenCalledWith(section);
  });

  it("forgets the second tick on Discard", async () => {
    api.get.mockResolvedValue({
      ...VIEW,
      catalogue: [{ ...VIEW.catalogue[0], wanted: true, workersEnabled: false, canEnable: true }],
    });
    render(<MachineProjectsPage />);
    await tick();
    await tick();
    await act(async () => screen.getByRole("button", { name: "Discard" }).click());
    expect(screen.queryByRole("button", { name: "Save Changes" })).toBeNull();
    expect(screen.getByText(/untick it and tick it again/)).toBeTruthy();
  });

  // BP-736: whether a row is tickable-into-running is the project owner's, so it is per row
  it("says a switched-off project cannot be turned on here when this person does not own it", async () => {
    api.get.mockResolvedValue({
      ...VIEW,
      catalogue: [
        { ...VIEW.catalogue[0], wanted: false, servedHere: false, workersEnabled: false, canEnable: false },
      ],
    });
    render(<MachineProjectsPage />);

    expect(await screen.findByText("does not run machines yet, and you cannot turn that on")).toBeTruthy();
    expect(screen.queryByText(/ticking it turns that on/)).toBeNull();
  });

  it("says a project is locked by an admin rather than that the reader cannot switch it", async () => {
    api.get.mockResolvedValue({
      ...VIEW,
      catalogue: [
        {
          ...VIEW.catalogue[0],
          wanted: false,
          servedHere: false,
          workersEnabled: false,
          canEnable: false,
          locked: true,
        },
      ],
    });
    api.put.mockResolvedValueOnce({ leftDisabled: ["BP"] });
    render(<MachineProjectsPage />);

    expect(await screen.findByText("an admin has locked machines off for this project")).toBeTruthy();
    await act(async () => {
      (screen.getByRole("checkbox") as HTMLInputElement).click();
    });
    await act(async () => saveButton().click());

    expect(
      await screen.findByText(
        "Saved. BP is locked off by an admin; the machine will leave it alone until somebody does."
      )
    ).toBeTruthy();
  });

  it("clears what it said as soon as the reader changes the picks again", async () => {
    api.get.mockResolvedValueOnce(VIEW).mockRejectedValueOnce(new Error("read timed out"));
    await saveOnce();
    await waitFor(() => expect(screen.getByText(LIST_REFRESH_FAILED)).toBeTruthy());

    await act(async () => {
      (screen.getByRole("checkbox") as HTMLInputElement).click();
    });

    expect(screen.queryByText(LIST_REFRESH_FAILED)).toBeNull();
    expect(screen.queryByText(/^Saved\./)).toBeNull();
  });

  // The outcome of the click first, the caveat second — the reading order is the fix, not just
  // the colour
  it("says what happened before it says what is stale", async () => {
    api.get.mockResolvedValueOnce(VIEW).mockRejectedValueOnce(new Error("read timed out"));
    await saveOnce();

    const stale = await screen.findByText(LIST_REFRESH_FAILED);
    const saved = screen.getByText(/^Saved\./);
    expect(saved.compareDocumentPosition(stale) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  /**
   * BP-553. `next dev` runs Strict Mode, so this page's load effect fires twice on mount. Without
   * a guard the second answer re-seeds `picked` from the server — discarding a tick the reader
   * made in between, and the save that follows then sends the old set with nothing on screen
   * saying so. It made `worker-controls.spec.ts` fail in roughly half of all group runs, on
   * whichever test happened to click inside the window.
   */
  it("does not discard a tick made while a second load is on the wire", async () => {
    // The *first* mount's read is the slow one. Strict Mode has already thrown that mount away,
    // so its answer must not reach the screen the second mount painted
    let release!: (view: typeof VIEW) => void;
    const abandoned = new Promise<typeof VIEW>((resolve) => {
      release = resolve;
    });
    api.get.mockReturnValueOnce(abandoned).mockReturnValue(Promise.resolve(VIEW));

    render(
      <StrictMode>
        <MachineProjectsPage />
      </StrictMode>
    );
    await screen.findByRole("checkbox");

    const box = screen.getByRole("checkbox") as HTMLInputElement;
    expect(box.checked, "the seeded row is ticked").toBe(true);
    await act(async () => {
      box.click();
    });
    expect(box.checked, "the reader unticked it").toBe(false);

    // The abandoned mount's read lands now, carrying the server's set — which still wants the row
    await act(async () => {
      release(VIEW);
      await Promise.resolve();
    });

    expect(
      (screen.getByRole("checkbox") as HTMLInputElement).checked,
      "the reader's tick survives"
    ).toBe(false);
  });

  // The other half of the guard: an abandoned mount's *failure* is not this screen's failure
  it("does not report an abandoned mount's failed read as an error", async () => {
    let reject!: (error: Error) => void;
    const abandoned = new Promise<typeof VIEW>((_, r) => {
      reject = r;
    });
    api.get.mockReturnValueOnce(abandoned).mockReturnValue(Promise.resolve(VIEW));

    render(
      <StrictMode>
        <MachineProjectsPage />
      </StrictMode>
    );
    await screen.findByRole("checkbox");

    await act(async () => {
      reject(new Error("the read that nobody is waiting for"));
      await Promise.resolve();
    });

    expect(screen.queryByText("the read that nobody is waiting for")).toBeNull();
    expect(document.querySelectorAll("p.text-danger")).toHaveLength(0);
  });
});

// BP-761. Every member now reaches this from Settings → Machines, a Linux box's owner among them,
// and only the menubar app sets up a checkout for what is ticked here
describe("what the page says a tick does", () => {
  it("says it is the menubar app that clones, and what a machine without it needs instead", async () => {
    render(<MachineProjectsPage />);

    await screen.findByText(/Tick a project and the menubar app on this machine sets up a checkout/);
    const withoutTheApp = screen.getByTestId("without-the-app").textContent;
    expect(withoutTheApp).toContain("gets no checkout from ticking a project here");
    expect(withoutTheApp).toContain("clone the repository there yourself and list it in repos.json");
  });
});

// BP-761. The way back led to the fleet console, which turns away everybody but an instance admin
describe("the way back from a machine's projects", () => {
  it("leads a machine's owner back to their own machines", async () => {
    render(<MachineProjectsPage />);

    const back = await screen.findByRole("link", { name: "Back to Machines" });
    expect(back.getAttribute("href")).toBe("/settings/machines");
  });

  it("leads an admin back to the fleet console", async () => {
    auth.isAdmin = true;
    render(<MachineProjectsPage />);

    const back = await screen.findByRole("link", { name: "Back to Machines" });
    expect(back.getAttribute("href")).toBe("/settings/workers");
  });
});
