// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { ImportPreview } from "@/lib/project-import/types";

const api = { get: vi.fn() };
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { _id: "a-dave" } }) }));
const { reloadProjects } = vi.hoisted(() => ({ reloadProjects: vi.fn() }));
vi.mock("@/hooks/use-projects", () => ({ useProjects: () => ({ reload: reloadProjects }) }));

const { ProjectImport } = await import("./ProjectImport");

const fetchMock = vi.fn();

const preview = (over: Partial<ImportPreview> = {}): ImportPreview => ({
  dryRun: true,
  exportedAt: "2026-12-01T00:00:00.000Z",
  project: { name: "Moon", key: "MOON", sourceKey: "MOON", keyTaken: true },
  counts: { tasks: 12, comments: 3, history: 40, sprints: 1, boardRules: 0, auditEntries: 2, files: 1, fileBytes: 2048 },
  people: [
    { id: "p-alice", username: "alice", fullName: "Alice", rows: 30, match: { id: "a-alice", username: "alice", fullName: "Alice Here", active: true, chosen: false }, role: "Member" },
    { id: "p-bob", username: "bob", fullName: "Bob", rows: 5, match: null, role: "Owner" },
    { id: "p-pm", username: "pm", fullName: "PM Agent", rows: 2, match: { id: "", username: "pm", fullName: "PM Agent", active: false, chosen: false }, role: null },
  ],
  leftOut: ["2 webhooks"],
  storage: { needed: 2048, stored: 0, limit: 0 },
  refusal: "The key MOON is already used by another board here; choose another one",
  ...over,
});

const answer = (status: number, body: unknown) => ({ ok: status < 300, status, json: () => Promise.resolve(body) });

async function sentOptions(call: number) {
  const body = fetchMock.mock.calls[call][1].body as Blob;
  const text = await body.text();
  return JSON.parse(text.slice(0, text.indexOf("\n")));
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  api.get.mockResolvedValue([
    { _id: "a-alice", username: "alice", fullName: "Alice Here", kind: "human", deactivatedAt: null },
    { _id: "a-dave", username: "dave", fullName: "Dave", kind: "human", deactivatedAt: null },
    { _id: "a-gone", username: "gone", fullName: "Gone", kind: "human", deactivatedAt: "2026-01-01" },
  ]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const choose = () =>
  fireEvent.change(screen.getByTestId("project-import-file"), { target: { files: [new File(["gz"], "moon-export.ndjson.gz", { type: "application/gzip" })] } });

describe("Import a project (BP-1012)", () => {
  it("promises nothing to somebody whose account here is deactivated, or who left only a grant behind", async () => {
    fetchMock.mockResolvedValueOnce(
      answer(
        200,
        preview({
          people: [
            { id: "p-gone", username: "gone", fullName: "Gone", rows: 4, match: { id: "a-gone", username: "gone", fullName: "Gone", active: false, chosen: false }, role: "Member" },
            { id: "p-vic", username: "vic", fullName: "Vic", rows: 0, match: null, role: "Viewer" },
          ],
        })
      )
    );
    render(<ProjectImport />);
    choose();
    await screen.findByTestId("project-import-preview");
    expect(screen.getByText(/4 records · deactivated here, with no access/)).toBeTruthy();
    expect(screen.getByText(/0 records · no access on the new board/)).toBeTruthy();
    expect(screen.queryByText(/(Member|Viewer) on the new board/)).toBeNull();
  });

  it("says how many board rules it brings, and nothing of them where there are none (BP-1277)", async () => {
    const { counts } = preview();
    for (const [boardRules, words] of [[2, "1 sprint, 2 board rules and 1 file"], [0, "1 sprint and 1 file"]] as const) {
      fetchMock.mockResolvedValueOnce(answer(200, preview({ counts: { ...counts, boardRules } })));
      render(<ProjectImport />);
      choose();
      expect((await screen.findByTestId("project-import-preview")).textContent).toContain(words);
      cleanup();
    }
  });

  it("checks the file, then imports it under the key and people chosen on the page", async () => {
    fetchMock.mockResolvedValueOnce(answer(200, preview()));
    render(<ProjectImport />);
    choose();

    await screen.findByTestId("project-import-preview");
    expect(fetchMock.mock.calls[0][0]).toBe("/api/projects/import");
    expect(await sentOptions(0)).toEqual({});
    expect(screen.getByText(/MOON is already a board here/)).toBeTruthy();
    expect(screen.getByText("2 webhooks")).toBeTruthy();
    expect(screen.getByText("The PM agent here")).toBeTruthy();
    const bob = screen.getByLabelText("Account for Bob (bob)") as HTMLSelectElement;
    expect(bob.value).toBe("placeholder");
    expect([...bob.options].map((option) => option.value)).toEqual(["a-alice", "a-dave", "placeholder"]);
    expect(screen.getByText(/30 records · Member on the new board/)).toBeTruthy();
    expect(screen.getByText(/5 records · keeps their name only, with no access/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "sun" } });
    fireEvent.change(bob, { target: { value: "a-dave" } });
    expect(screen.getByText(/5 records · you, the new board's owner/)).toBeTruthy();
    fetchMock.mockResolvedValueOnce(answer(201, preview({ dryRun: false, refusal: null, created: { id: "new", key: "SUN", placeholders: 0, grants: 2 } })));
    fireEvent.click(screen.getByTestId("project-import-run"));

    expect((await screen.findByTestId("project-import-done")).textContent).toContain("12 tasks");
    expect(reloadProjects).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[1][0]).toBe("/api/projects/import?dryRun=0");
    expect(await sentOptions(1)).toEqual({ key: "SUN", name: "Moon", people: { "p-bob": "a-dave" } });
    expect(screen.getByRole("link", { name: "Open SUN" }).getAttribute("href")).toBe("/projects/SUN");
  });

  it("says what is wrong with a file it cannot take, and offers no import", async () => {
    fetchMock.mockResolvedValueOnce(answer(400, { error: "This is a whole organisation's export" }));
    render(<ProjectImport />);
    choose();

    expect((await screen.findByTestId("project-import-error")).textContent).toContain("whole organisation");
    expect(screen.queryByTestId("project-import-run")).toBeNull();
  });

  it("keeps the preview and says why when the import itself is refused", async () => {
    fetchMock.mockResolvedValueOnce(answer(200, preview({ project: { name: "Moon", key: "MOON", sourceKey: "MOON", keyTaken: false }, refusal: null })));
    render(<ProjectImport />);
    choose();
    await screen.findByTestId("project-import-preview");

    fetchMock.mockResolvedValueOnce(answer(409, { error: "That key was taken by another board while this import ran; choose another one" }));
    fireEvent.click(screen.getByTestId("project-import-run"));

    await waitFor(() => expect(screen.getByTestId("project-import-error").textContent).toContain("taken by another board"));
    expect(screen.getByTestId("project-import-preview")).toBeTruthy();
  });
});
