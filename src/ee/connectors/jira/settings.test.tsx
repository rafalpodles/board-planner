// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ApiProject } from "@/types";
import { SettingsProvider } from "@/components/settings/settings-context";

const entitlement = vi.hoisted(() => ({ loading: false, entitled: true, error: false }));
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
const offered = vi.fn();
const syncState = vi.fn();
const QUIET = { everyMs: 300_000, automatic: false, syncedAt: null, error: "", pausedUntil: null, problemCount: 0, problems: [] };
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-entitlement", () => ({ useEntitlement: () => entitlement }));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const { JiraPanel, useJiraSettings } = await import("./settings");

afterEach(cleanup);
beforeEach(() => {
  Object.assign(entitlement, { loading: false, entitled: true, error: false });
  vi.clearAllMocks();
  offered.mockResolvedValue({ issueTypes: ["Story", "Bug"], statuses: [{ id: "1", name: "To Do", automatic: "planned" }, { id: "2", name: "Doing", automatic: "in_progress" }] });
  syncState.mockResolvedValue(QUIET);
  api.get.mockImplementation((url: string) => (url.endsWith("/sync") ? syncState() : offered()));
});

const CONNECTED = {
  key: "BP",
  columns: [
    { id: "planned", label: "Planned", role: "backlog", order: 0, color: "#000" },
    { id: "in_progress", label: "In Progress", role: "active", order: 1, color: "#000" },
  ],
  jiraHost: "https://team.atlassian.net",
  jiraEmail: "sync@example.com",
  jiraProjectKey: "ABC",
  jiraStatuses: { "1": "in_progress" },
  jiraTokenSet: true,
} as unknown as ApiProject;

const fail = vi.fn();
const NOTHING = () => {};
let settings: ReturnType<typeof useJiraSettings>;

function Inner({ project }: { project: ApiProject }) {
  const jira = useJiraSettings({ project, replaceAndReturn: vi.fn(), fail });
  settings = jira;
  return <JiraPanel projectId="p1" project={project} jira={jira} replaceProject={vi.fn()} fail={fail} />;
}

function Panel({ open }: { open: boolean }) {
  const jira = useJiraSettings({ project: CONNECTED, replaceAndReturn: vi.fn(), fail });
  return open ? <JiraPanel projectId="p1" project={CONNECTED} jira={jira} replaceProject={vi.fn()} fail={fail} /> : null;
}

const Reopened = ({ open }: { open: boolean }) => (
  <SettingsProvider register={NOTHING} unregister={NOTHING}>
    <Panel open={open} />
  </SettingsProvider>
);

const show = (project: ApiProject) =>
  render(
    <SettingsProvider register={vi.fn()} unregister={vi.fn()}>
      <Inner project={project} />
    </SettingsProvider>
  );

const columnFor = async (status: string) => (await screen.findByLabelText(`Column for ${status}`)) as HTMLSelectElement;

describe("JiraPanel", () => {
  it("asks Jira for nothing, and offers no sync, until the connection is complete", () => {
    show({ ...CONNECTED, jiraTokenSet: false } as ApiProject);

    expect(screen.getByLabelText("Site")).toBeTruthy();
    expect(api.get).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Sync Now" })).toBeNull();
  });

  it("shows where each status lands, chosen or automatic", async () => {
    show(CONNECTED);

    expect((await columnFor("To Do")).value).toBe("in_progress");
    const doing = await columnFor("Doing");
    expect(doing.value).toBe("");
    expect(within(doing).getAllByRole("option").map((option) => option.textContent)).toEqual(["Automatic (In Progress)", "Planned", "In Progress"]);
  });

  it("keeps only the statuses somebody chose a column for", async () => {
    show(CONNECTED);

    fireEvent.change(await columnFor("Doing"), { target: { value: "planned" } });
    expect(settings.draft.value.jiraStatuses).toEqual({ "1": "in_progress", "2": "planned" });
    // A sync reads what is saved, so it would file tasks by the old mapping
    expect((screen.getByRole("button", { name: "Sync Now" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(await columnFor("To Do"), { target: { value: "" } });
    expect(settings.draft.value.jiraStatuses).toEqual({ "2": "planned" });
  });

  it("creates no issues until a type is chosen, and keeps showing one Jira no longer has", async () => {
    const { unmount } = show(CONNECTED);
    const select = (await screen.findByLabelText("New Tasks in Jira")) as HTMLSelectElement;
    expect(select.value).toBe("");
    fireEvent.change(select, { target: { value: "Bug" } });
    expect(settings.draft.value.jiraIssueType).toBe("Bug");
    unmount();

    show({ ...CONNECTED, jiraIssueType: "Request" } as ApiProject);
    const kept = (await screen.findByLabelText("New Tasks in Jira")) as HTMLSelectElement;
    expect(kept.value).toBe("Request");
    expect(within(kept).getAllByRole("option").map((option) => option.textContent)).toEqual(["Do not create issues", "Create as Request", "Create as Story", "Create as Bug"]);
  });

  it("says why the statuses could not be read", async () => {
    offered.mockRejectedValue(new Error("The Jira account cannot see a project ABC on this site."));

    show(CONNECTED);

    expect((await screen.findByRole("alert")).textContent).toContain("cannot see a project ABC");
  });

  it("asks again once a new token is saved", async () => {
    offered.mockRejectedValueOnce(new Error("Jira did not accept the account e-mail and API token."));
    const { rerender } = show(CONNECTED);
    await screen.findByRole("alert");

    rerender(
      <SettingsProvider register={vi.fn()} unregister={vi.fn()}>
        <Inner project={{ ...CONNECTED }} />
      </SettingsProvider>
    );

    await columnFor("Doing");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    [{ created: 1, updated: 2, sent: 0, problems: 0, more: false }, "1 task created and 2 updated from Jira", "success"],
    [{ created: 0, updated: 0, sent: 2, problems: 0, more: false }, "2 tasks sent to Jira", "success"],
    [{ created: 0, updated: 0, sent: 0, problems: 0, more: false }, "No changes since the last sync", "success"],
    [{ created: 0, updated: 0, sent: 0, problems: 0, more: true }, "No changes since the last sync; sync again for the rest", "info"],
    [{ created: 1000, updated: 0, sent: 1, problems: 1, more: true }, "1000 tasks created and 0 updated from Jira; 1 task sent to Jira; 1 change could not be made; sync again for the rest", "info"],
  ])("says what a sync did: %o", async (answer, message, tone) => {
    api.post.mockResolvedValue(answer);
    show(CONNECTED);

    fireEvent.click(screen.getByRole("button", { name: "Sync Now" }));

    await waitFor(() => expect(toast).toHaveBeenCalledWith(message, tone));
    // A 502 here is Jira's, so it must not read as this server being down
    expect(api.post).toHaveBeenCalledWith("/api/projects/p1/jira/sync", {}, { relayed: true });
  });

  const state = async () => (await screen.findByTestId("jira-sync-state")).textContent;

  it("says that it starts to run by itself after the first sync, and reads the state again after one", async () => {
    show(CONNECTED);
    expect(await state()).toBe("Not synced yet. After the first Sync Now it runs by itself every 5 minutes.");

    syncState.mockResolvedValue({ ...QUIET, automatic: true, syncedAt: new Date().toISOString() });
    api.post.mockResolvedValue({ created: 0, updated: 0, sent: 0, problems: 0, more: false });
    fireEvent.click(screen.getByRole("button", { name: "Sync Now" }));

    await waitFor(async () => expect(await state()).toBe("Last synced just now. Runs by itself every 5 minutes."));
  });

  it("promises nothing on a server that does not sync by itself", async () => {
    syncState.mockResolvedValue({ ...QUIET, everyMs: 0 });
    show(CONNECTED);

    expect(await state()).toBe("Not synced yet.");
  });

  it("says why the last sync stopped and which tasks are out of step", async () => {
    syncState.mockResolvedValue({
      ...QUIET,
      automatic: true,
      error: "Jira asked to slow down.",
      pausedUntil: new Date(Date.now() + 30_000).toISOString(),
      problemCount: 60,
      problems: [{ taskNumber: 7, title: "Ship it", problem: "The workflow in Jira has no way to it." }],
    });
    show(CONNECTED);

    expect(await state()).toContain("Not in Step With Jira (60)");
    expect((await screen.findByRole("alert")).textContent).toMatch(/asked to slow down.*goes on by itself after \d/);
    expect(screen.getByRole("link", { name: "BP-7 Ship it" }).getAttribute("href")).toBe("/projects/BP/tasks/7");
    expect(await state()).toContain("The newest 1 are shown.");
  });

  it("does not promise to go on by itself where it will not", async () => {
    syncState.mockResolvedValue({ ...QUIET, error: "Jira asked to slow down.", pausedUntil: new Date(Date.now() + 30_000).toISOString() });
    show(CONNECTED);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Try again after \d/);
    cleanup();

    syncState.mockResolvedValue({ ...QUIET, syncedAt: new Date().toISOString(), error: "Jira did not accept the e-mail and API token." });
    show(CONNECTED);
    expect(await state()).not.toContain("Runs by itself");
    expect((await screen.findByRole("alert")).textContent).toContain("once the e-mail or the token is corrected");
  });

  it("reads the state once a sync is over, also when the panel was opened again meanwhile", async () => {
    let finish = (_answer: object) => {};
    api.post.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const { rerender } = render(<Reopened open />);
    await state();
    fireEvent.click(screen.getByRole("button", { name: "Sync Now" }));
    rerender(<Reopened open={false} />);
    rerender(<Reopened open />);

    syncState.mockResolvedValue({ ...QUIET, automatic: true, syncedAt: new Date().toISOString() });
    finish({ created: 0, updated: 0, sent: 0, problems: 0, more: false });

    await waitFor(async () => expect(await state()).toContain("Last synced just now."));
  });

  it("is an upsell with the kept settings on a free instance", () => {
    entitlement.entitled = false;

    const { container } = show(CONNECTED);

    expect(screen.getByTestId("pro-upsell").textContent).toContain("Jira Sync");
    expect(screen.getByText("Status Mapping", { selector: "dt" }).nextElementSibling?.textContent).toBe("Set");
    expect(container.querySelectorAll("input, select")).toHaveLength(0);
    expect(api.get).not.toHaveBeenCalled();
  });
});
