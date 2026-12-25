// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { EmptyState } from "./SettingsCard";

afterEach(cleanup);

describe("EmptyState", () => {
  it("frames its sentence, with the action under it inside the same frame", () => {
    render(<EmptyState action={<button type="button">Create One</button>}>Nothing yet.</EmptyState>);
    const frame = screen.getByText("Nothing yet.").closest(".border-dashed")!;
    expect(frame.contains(screen.getByRole("button", { name: "Create One" }))).toBe(true);
  });

  it("draws no room for an action nobody may take", () => {
    render(<EmptyState action={false}>Nothing yet.</EmptyState>);
    expect(screen.getByText("Nothing yet.").closest(".border-dashed")!.children).toHaveLength(1);
  });
});
