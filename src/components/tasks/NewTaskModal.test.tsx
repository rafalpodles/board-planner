// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PRESET_ROLES } from "@/lib/permissions";
import type { ApiProject } from "@/types";
import { NewTaskModal } from "./NewTaskModal";

const api = { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() };
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

beforeEach(() => api.get.mockResolvedValue([]));
afterEach(cleanup);

function open(permissions: readonly string[]) {
  const project = { _id: "p1", key: "TP", name: "Test", permissions: [...permissions], columns: [] } as unknown as ApiProject;
  render(<NewTaskModal projectId="TP" project={project} sprints={[]} scope={null} open onClose={() => {}} onSaved={() => {}} />);
}

describe("the new-task dialog follows the reader's role on the board (BP-1184)", () => {
  it("offers a reporter neither a column nor an assignee", () => {
    open([...PRESET_ROLES.commenter, "task.create"]);

    expect(screen.getByLabelText("Title")).toBeTruthy();
    expect(screen.queryByLabelText("Status")).toBeNull();
    expect(screen.queryByLabelText("Assignee")).toBeNull();
  });

  it("offers a member both", () => {
    open([...PRESET_ROLES.member]);

    expect(screen.getByLabelText("Status")).toBeTruthy();
    expect(screen.getByLabelText("Assignee")).toBeTruthy();
  });
});
