// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskContextMenu } from "./TaskContextMenu";
import type { ApiProjectColumn } from "@/types";

const layers = vi.hoisted(() => ({ open: 0 }));
vi.mock("@/lib/focus-trap", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/focus-trap")>()),
  openLayerCount: () => layers.open,
}));

afterEach(() => {
  layers.open = 0;
  cleanup();
});

const COLUMNS: ApiProjectColumn[] = [
  { _id: "c1", id: "inbox", label: "Inbox", color: "#6b7280", role: "backlog", order: 0, triggersPmReview: false },
  { _id: "c2", id: "doing", label: "Doing", color: "#f59e0b", role: "active", order: 1, triggersPmReview: false },
];

function menu(props: Partial<Parameters<typeof TaskContextMenu>[0]> = {}) {
  render(
    <TaskContextMenu
      x={0}
      y={0}
      currentStatus="inbox"
      columns={COLUMNS}
      onArchive={vi.fn()}
      onStatusChange={vi.fn()}
      onDuplicate={vi.fn()}
      onDelete={vi.fn()}
      onClose={vi.fn()}
      {...props}
    />
  );
}

describe("the card menu offers only what the reader may do to this task (BP-1184)", () => {
  it("offers moving, duplicating and archiving by default, and deleting only when allowed", () => {
    menu();

    expect(screen.getByText("Move to")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Doing" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Duplicate" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Archive" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("leaves out each action the reader may not take", () => {
    menu({ canMove: false, canArchive: false, canDuplicate: false, canDelete: true });

    expect(screen.queryByText("Move to")).toBeNull();
    expect(screen.queryByRole("button", { name: "Doing" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Duplicate" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  });
});

describe("the card menu's dividers (BP-1184)", () => {
  it("draws no divider for a sprint section it does not show", () => {
    menu({ canMove: false, canArchive: true, onSprintChange: vi.fn(), sprints: [] });

    expect(screen.getByTestId("task-context-menu").querySelector(".border-t")).toBeNull();
    expect(screen.getByRole("button", { name: "Archive" })).toBeTruthy();
  });
});

// BP-1216: the board heard the same press and dropped the card selection too
describe("Escape in the card menu", () => {
  function pressEscape(openLayers: number) {
    layers.open = openLayers;
    const board = vi.fn();
    const onClose = vi.fn();
    document.addEventListener("keydown", board);
    menu({ onClose });
    fireEvent.keyDown(document.body, { key: "Escape" });
    document.removeEventListener("keydown", board);
    return { board, onClose };
  }

  it("closes the menu and goes no further", () => {
    const { board, onClose } = pressEscape(0);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(board).not.toHaveBeenCalled();
  });

  it("lets the press through to a dialog open above it", () => {
    const { board, onClose } = pressEscape(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(board).toHaveBeenCalledTimes(1);
  });
});
