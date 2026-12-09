// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { DuplicatesCheck } from "./DuplicatesCheck";
import { SummaryModal } from "./SummaryModal";
import { ReleaseNotesModal } from "./ReleaseNotesModal";

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn() } }));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-entitlement", () => ({ useEntitlement: () => ({ loading: false, entitled: true }) }));

beforeEach(() => api.post.mockReset());
afterEach(cleanup);

// BP-1176. These routes answer 502 when the model provider fails, which is not this instance's outage.
describe("AI writers whose model provider may refuse", () => {
  it("marks the duplicates check as relayed", async () => {
    api.post.mockResolvedValue({ duplicates: [] });
    render(<DuplicatesCheck projectId="p1" title="Login fails" description="" />);

    fireEvent.click(screen.getByRole("button", { name: "Check for duplicates" }));

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith("/api/projects/p1/duplicates", { title: "Login fails", description: "" }, { relayed: true })
    );
  });

  it("marks the summary as relayed", async () => {
    api.post.mockResolvedValue({ text: "", sealed: "" });
    render(<SummaryModal projectId="p1" sprints={[]} initialKind="standup" initialSprintId={null} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Write the summary" }));

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith("/api/projects/p1/summaries", { kind: "standup" }, { relayed: true })
    );
  });

  it("marks the release notes as relayed", async () => {
    api.post.mockResolvedValue({ text: "", empty: true });
    render(<ReleaseNotesModal projectId="p1" sprints={[]} initialSprintId={null} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Write the notes" }));

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith("/api/projects/p1/release-notes", expect.objectContaining({ tone: "changelog" }), { relayed: true })
    );
  });
});
