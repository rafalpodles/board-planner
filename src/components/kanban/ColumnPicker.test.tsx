// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ColumnPicker } from "./ColumnPicker";

const layers = vi.hoisted(() => ({ open: 0 }));
vi.mock("@/lib/focus-trap", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/focus-trap")>()),
  openLayerCount: () => layers.open,
}));

const board = vi.fn();
const onBoard = (e: KeyboardEvent) => board(e.key);

beforeEach(() => {
  layers.open = 0;
  board.mockClear();
  document.addEventListener("keydown", onBoard);
});
afterEach(() => {
  document.removeEventListener("keydown", onBoard);
  cleanup();
});

function openPicker() {
  render(<ColumnPicker hidden={[]} onChange={vi.fn()} />);
  const trigger = screen.getByRole("button", { name: "Choose columns" });
  fireEvent.click(trigger);
  expect(screen.getByRole("group", { name: "Columns" })).toBeTruthy();
  return trigger;
}

// BP-1216: the board heard the same press and dropped the card selection too
describe("Escape in the Columns panel", () => {
  it("closes the panel alone, and hands focus back to its button", () => {
    const trigger = openPicker();

    fireEvent.keyDown(screen.getAllByRole("checkbox")[0], { key: "Escape" });

    expect(screen.queryByRole("group", { name: "Columns" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(board).not.toHaveBeenCalled();
  });

  it("reaches the board once the panel is closed", () => {
    const trigger = openPicker();
    fireEvent.keyDown(trigger, { key: "Escape" });
    fireEvent.keyDown(trigger, { key: "Escape" });

    expect(board).toHaveBeenCalledTimes(1);
  });

  it("leaves the press to a dialog open above it, and other keys to everybody", () => {
    const trigger = openPicker();
    fireEvent.keyDown(trigger, { key: "j" });
    layers.open = 1;
    fireEvent.keyDown(trigger, { key: "Escape" });

    expect(screen.getByRole("group", { name: "Columns" })).toBeTruthy();
    expect(board.mock.calls).toEqual([["j"], ["Escape"]]);
  });
});
