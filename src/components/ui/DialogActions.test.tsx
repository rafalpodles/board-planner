// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { DialogActions } from "./DialogActions";
import { Button } from "./Button";

afterEach(cleanup);

const names = () => screen.getAllByRole("button").map((b) => b.textContent);

describe("DialogActions", () => {
  it("keeps the order it was given, at the right", () => {
    render(
      <DialogActions>
        <Button variant="secondary">Cancel</Button>
        <Button>Save</Button>
      </DialogActions>
    );
    expect(names()).toEqual(["Cancel", "Save"]);
    expect(screen.getByText("Save").parentElement!.className).toContain("justify-end");
  });

  it("puts the start action first and apart from the rest", () => {
    render(
      <DialogActions start={<Button variant="dangerSecondary">Delete</Button>}>
        <Button variant="secondary">Cancel</Button>
        <Button>Save</Button>
      </DialogActions>
    );
    expect(names()).toEqual(["Delete", "Cancel", "Save"]);
    expect(screen.getByText("Delete").parentElement!.className).toContain("mr-auto");
  });
});
