// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() } }));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
const { BoardRulesSection } = await import("./BoardRulesSection");

const ANNA = { username: "anna", fullName: "Anna" };
const rule = (_id: string, text: string, over = {}) => ({ _id, text, author: ANNA, createdAt: new Date().toISOString(), editedBy: null, editedAt: null, ...over });
const answer = (rules: object[], outdatedWorkers: string | null = null) => ({ rules, outdatedWorkers });
const ONE = rule("r1", "One.");
const TWO = rule("r2", "Two.", { author: null, editedBy: { username: "ben", fullName: "Ben" }, editedAt: new Date().toISOString() });

beforeEach(() => void vi.resetAllMocks());
afterEach(cleanup);
const open = async (active = true) => {
  const view = render(<BoardRulesSection projectId="TP" active={active} />);
  await act(async () => {});
  return view;
};
const shown = () => screen.queryAllByRole("listitem").map((item) => item.querySelector("p")?.textContent);
const press = (name: string, place = screen as Pick<typeof screen, "getByRole">) => act(async () => void fireEvent.click(place.getByRole("button", { name })));

describe("the rules of a board in its settings", () => {
  it("are listed with who wrote and who changed each", async () => {
    api.get.mockResolvedValue(answer([ONE, TWO]));
    await open();
    expect(shown()).toEqual(["One.", "Two."]);
    const [one, two] = screen.getAllByRole("listitem").map((item) => item.textContent);
    expect(one).toMatch(/Anna, just now/);
    expect(one).not.toContain("changed by");
    expect(two).toMatch(/Deleted user, just now · changed by Ben, just now/);
  });

  it("are read when the section is opened, and again each time", async () => {
    api.get.mockResolvedValue(answer([]));
    const { rerender } = await open(false);
    expect(api.get).not.toHaveBeenCalled();
    await act(async () => rerender(<BoardRulesSection projectId="TP" active />));
    expect(api.get.mock.calls).toEqual([["/api/projects/TP/board-rules"]]);
    expect(screen.getByText("No rules yet.")).toBeTruthy();
  });

  it("are not said to be none when they could not be read, and are read again", async () => {
    api.get.mockRejectedValueOnce(new Error("network"));
    await open();
    expect(screen.getByText("Failed to load the rules.")).toBeTruthy();
    expect(screen.queryByText("No rules yet.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add Rule" })).toBeNull();
    api.get.mockResolvedValue(answer([ONE]));
    await press("Retry");
    expect(shown()).toEqual(["One."]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("show the list the server answered a change with, over an older read that lands later", async () => {
    let land: (rules: unknown) => void = () => {};
    api.get.mockResolvedValueOnce(answer([ONE])).mockReturnValueOnce(new Promise((done) => (land = done)));
    const { rerender } = await open();
    await act(async () => rerender(<BoardRulesSection projectId="TP" active={false} />));
    await act(async () => rerender(<BoardRulesSection projectId="TP" active />));
    api.post.mockResolvedValue(answer([ONE, TWO]));
    await press("Add Rule");
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "Two." } });
    await press("Add Rule", dialog);
    await act(async () => land(answer([ONE])));
    expect(shown()).toEqual(["One.", "Two."]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("are deleted after a question, and a refusal is said in it while the list is read again", async () => {
    api.get.mockResolvedValue(answer([ONE, TWO]));
    await open();
    await press("Delete One.");
    expect(api.del).not.toHaveBeenCalled();
    api.del.mockRejectedValueOnce(new Error("Somebody else removed this rule."));
    api.get.mockResolvedValue(answer([TWO]));
    await press("Delete", within(screen.getByRole("dialog")));
    expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toBe("Somebody else removed this rule.");
    expect(shown()).toEqual(["Two."]);
    await press("Cancel", within(screen.getByRole("dialog")));
    api.del.mockResolvedValue(answer([]));
    await press("Delete Two.");
    expect(within(screen.getByRole("dialog")).queryByRole("alert")).toBeNull();
    await press("Delete", within(screen.getByRole("dialog")));
    expect(api.del).toHaveBeenLastCalledWith("/api/projects/TP/board-rules/r2", { was: "Two." });
    expect(screen.getByText("No rules yet.")).toBeTruthy();
  });

  it("open for a change with the text they have now", async () => {
    api.get.mockResolvedValue(answer([ONE]));
    await open();
    await press("Edit One.");
    expect((within(screen.getByRole("dialog", { name: "Edit Rule" })).getByRole("textbox") as HTMLTextAreaElement).value).toBe("One.");
  });

  it("give the focus to Add Rule once the button that opened a dialog is gone with its rule", async () => {
    api.get.mockResolvedValue(answer([ONE, TWO]));
    await open();
    const from = async (name: string) => {
      screen.getByRole("button", { name }).focus();
      await press(name);
      return within(screen.getByRole("dialog"));
    };
    api.del.mockResolvedValue(answer([ONE]));
    await press("Delete", await from("Delete Two."));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add Rule" }));

    const dialog = await from("Edit One.");
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "Uno." } });
    api.put.mockRejectedValue(new Error("Somebody else removed this rule."));
    api.get.mockResolvedValue(answer([]));
    await press("Save", dialog);
    expect(screen.getByText("No rules yet.")).toBeTruthy();
    await press("Cancel", dialog);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add Rule" }));
  });

  it("say that the board's workers are too old to follow them, while there are any", async () => {
    api.get.mockResolvedValue(answer([ONE], "all"));
    await open();
    expect(screen.getByRole("status").textContent).toBe("This board's workers need a newer version to follow rules.");
    api.del.mockResolvedValue(answer([], "all"));
    await press("Delete One.");
    await press("Delete", within(screen.getByRole("dialog")));
    expect(screen.queryByRole("status")).toBeNull();

    cleanup();
    api.get.mockResolvedValue(answer([ONE], "some"));
    await open();
    expect(screen.getByRole("status").textContent).toBe("Some of this board's workers need a newer version to follow rules.");

    cleanup();
    api.get.mockResolvedValue(answer([ONE]));
    await open();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("say which one cannot be used and why", async () => {
    api.get.mockResolvedValue(answer([rule("r1", "One.", { unusable: "The rule has hidden characters. Type it again." })]));
    await open();
    expect(screen.getByText("Cannot be used: The rule has hidden characters. Type it again.")).toBeTruthy();
  });
});
