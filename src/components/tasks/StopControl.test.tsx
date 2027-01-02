// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StopControl } from "./StopControl";

afterEach(cleanup);

const ask = (onStop: () => Promise<void>) => {
  render(<StopControl label="Stop It" title="Stop It?" message="It stops." busyLabel="Stopping it…" onStop={onStop} />);
  fireEvent.click(screen.getByRole("button", { name: "Stop It" }));
  return within(screen.getByRole("dialog"));
};

describe("a button that stops something after a yes", () => {
  it("asks once however often it is pressed while the first answer is under way", async () => {
    let answer = () => {};
    const onStop = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
    const dialog = ask(onStop);
    fireEvent.click(dialog.getByRole("button", { name: "Stop It" }));
    const busy = dialog.getByRole("button", { name: "Stopping it…" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    fireEvent.click(busy);
    expect(onStop).toHaveBeenCalledTimes(1);
    answer();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("repeats what the server answered, and words of its own when nothing answered", async () => {
    const dialog = ask(vi.fn().mockRejectedValueOnce(Object.assign(new Error("It is over."), { status: 409 })).mockRejectedValueOnce(new TypeError("Failed to fetch")));
    fireEvent.click(dialog.getByRole("button", { name: "Stop It" }));
    expect((await dialog.findByRole("alert")).textContent).toBe("It is over.");
    fireEvent.click(dialog.getByRole("button", { name: "Stop It" }));
    await waitFor(() => expect(dialog.getByRole("alert").textContent).toBe("That did not go through. Try again."));
  });
});
