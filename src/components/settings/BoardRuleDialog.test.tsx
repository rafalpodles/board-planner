// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const { api, toast } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }, toast: vi.fn() }));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
const { BoardRuleDialog } = await import("./BoardRuleDialog");

const on = { onSaved: vi.fn(), onRefused: vi.fn(), onClose: vi.fn() };
const LIST = { rules: [{ _id: "r1", text: "One." }], outdatedWorkers: null as string | null };
const field = () => screen.getByRole("textbox", { name: "Rule" }) as HTMLTextAreaElement;
const write = (value: string) => fireEvent.change(field(), { target: { value } });
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const press = (name: string) => act(async () => void fireEvent.click(button(name)));
const open = (over = {}) => render(<BoardRuleDialog projectId="TP" title="Make It a Rule" {...on} {...over} />);

beforeEach(() => void vi.resetAllMocks());
afterEach(cleanup);

it("starts as the words it was made from, which can be edited before they are saved", async () => {
  api.post.mockResolvedValue(LIST);
  open({ draft: "Money is in cents." });
  expect(field().value).toBe("Money is in cents.");
  expect(api.post).not.toHaveBeenCalled();
  write("Keep money\nin cents. ");
  await press("Add Rule");
  expect(api.post.mock.calls).toEqual([["/api/projects/TP/board-rules", { text: "Keep money in cents." }]]);
  expect(on.onSaved).toHaveBeenCalledWith(LIST);
  expect(on.onClose).toHaveBeenCalledOnce();
});

it("saves on Enter, as it holds one line, but not while a character is being composed", async () => {
  api.post.mockResolvedValue(LIST);
  open({ draft: "One." });
  await act(async () => void fireEvent.keyDown(field(), { key: "Enter", isComposing: true }));
  expect(api.post).not.toHaveBeenCalled();
  await act(async () => void fireEvent.keyDown(field(), { key: "Enter" }));
  expect(api.post).toHaveBeenCalledOnce();
});

it("sends with a change what the person read before it", async () => {
  api.put.mockResolvedValue(LIST);
  open({ rule: { _id: "r1", text: "One." } });
  expect(button("Save").disabled).toBe(true);
  write(" One. ");
  expect(button("Save").disabled).toBe(true);
  write("Two.");
  await press("Save");
  expect(api.put.mock.calls).toEqual([["/api/projects/TP/board-rules/r1", { text: "Two.", was: "One." }]]);
});

it("has nothing to add while it is blank", () => {
  open();
  expect(button("Add Rule").disabled).toBe(true);
  write("  \n");
  expect(button("Add Rule").disabled).toBe(true);
});

it("says that a rule is too long without asking the server, and keeps the text", async () => {
  open({ draft: "x".repeat(301) });
  await press("Add Rule");
  expect(screen.getByRole("alert").textContent).toBe("A rule may have at most 300 characters");
  expect(api.post).not.toHaveBeenCalled();
  write("x".repeat(300));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("stays open with the text when the server refuses, and says why", async () => {
  api.post.mockRejectedValue(new Error("A board may have at most 40 rules. Remove one first."));
  open({ draft: "One." });
  await press("Add Rule");
  expect(screen.getByRole("alert").textContent).toBe("A board may have at most 40 rules. Remove one first.");
  expect(field().value).toBe("One.");
  expect(on.onRefused).toHaveBeenCalledOnce();
  expect(on.onClose).not.toHaveBeenCalled();
  expect(button("Add Rule").disabled).toBe(false);
});

it("says with the confirmation that the workers are too old to follow it, unless the list behind it does", async () => {
  api.post.mockResolvedValue({ ...LIST, outdatedWorkers: "all" });
  open({ draft: "One.", onSaved: undefined });
  await press("Add Rule");
  expect(toast.mock.calls).toEqual([["Rule added. This board's workers need a newer version to follow rules.", "info"]]);
  cleanup();
  open({ draft: "One." });
  await press("Add Rule");
  expect(toast).toHaveBeenLastCalledWith("Rule added", "success");
  cleanup();
  api.post.mockResolvedValue(LIST);
  open({ draft: "One.", onSaved: undefined });
  await press("Add Rule");
  expect(toast).toHaveBeenLastCalledWith("Rule added", "success");
});
