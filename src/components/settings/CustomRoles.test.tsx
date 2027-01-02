// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { CustomRoles } from "./CustomRoles";
import { PRESET_CHOICES, rolesState } from "@/hooks/use-roles";

const { api, toast } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() },
  toast: vi.fn(),
}));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast, dismiss: vi.fn() }) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { role: "admin" } }) }));

const TRIAGER = {
  value: "64b000000000000000000001",
  label: "Triager",
  preset: false,
  basedOn: "member" as const,
  permissions: ["project.read", "task.move", "task.comment"] as const,
  use: { grants: 2, invitations: 0, mappings: 1 },
};

function answer(roles: unknown[], available = true) {
  api.get.mockResolvedValue({ roles, available });
}

beforeEach(() => {
  vi.clearAllMocks();
  answer([...PRESET_CHOICES, TRIAGER]);
});
afterEach(cleanup);

describe("Settings → Roles (BP-1181)", () => {
  it("lists the organisation's own roles with where they are used", async () => {
    render(<CustomRoles />);

    expect(await screen.findByText("Triager")).toBeTruthy();
    expect(screen.getByText("3 permissions · 2 on boards, 1 group mapping")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit Owner" })).toBeNull();
  });

  it("creates a role from a preset with the permissions ticked", async () => {
    answer([...PRESET_CHOICES]);
    api.post.mockResolvedValue({});
    render(<CustomRoles />);

    fireEvent.click(await screen.findByRole("button", { name: "New Role" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Reviewer" } });
    fireEvent.change(within(dialog).getByLabelText("Start From"), { target: { value: "commenter" } });
    fireEvent.click(within(dialog).getByLabelText("Move tasks between columns and approve their pull requests"));
    expect((within(dialog).getByLabelText(/See the board and its tasks/) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Create Role" }));

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith("/api/roles", {
        name: "Reviewer",
        basedOn: "commenter",
        permissions: expect.arrayContaining(["project.read", "task.comment", "task.watch", "task.move"]),
      })
    );
    expect((api.post.mock.calls[0][1] as { permissions: string[] }).permissions).toHaveLength(4);
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
  });

  it("shows the server's refusal inside the editor", async () => {
    api.put.mockRejectedValue(Object.assign(new Error("There is already a role called Lead"), { status: 409 }));
    render(<CustomRoles />);

    fireEvent.click(await screen.findByRole("button", { name: "Edit Triager" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Lead" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save Role" }));

    expect((await within(dialog).findByRole("alert")).textContent).toBe("There is already a role called Lead");
    expect(api.put).toHaveBeenCalledWith(`/api/roles/${TRIAGER.value}`, {
      name: "Lead",
      permissions: ["project.read", "task.move", "task.comment"],
    });
  });

  it("asks where the holders of a role in use go before deleting it", async () => {
    api.del.mockResolvedValue({});
    render(<CustomRoles />);

    fireEvent.click(await screen.findByRole("button", { name: "Delete Triager" }));
    const dialog = await screen.findByRole("dialog");
    const moveTo = within(dialog).getByLabelText("Move Them To") as HTMLSelectElement;
    expect([...moveTo.options].map((o) => o.value)).not.toContain(TRIAGER.value);
    // Never the role it started from, which may give more than it did: the broadest built-in role within it
    expect(moveTo.value).toBe("viewer");
    fireEvent.change(moveTo, { target: { value: "commenter" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete Role" }));

    await waitFor(() => expect(api.del).toHaveBeenCalledWith(`/api/roles/${TRIAGER.value}?moveTo=commenter`));
  });

  it("deletes a role nobody holds without asking where they go", async () => {
    answer([...PRESET_CHOICES, { ...TRIAGER, use: { grants: 0, invitations: 0, mappings: 0 } }]);
    api.del.mockResolvedValue({});
    render(<CustomRoles />);

    fireEvent.click(await screen.findByRole("button", { name: "Delete Triager" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByLabelText("Move Them To")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete Role" }));

    await waitFor(() => expect(api.del).toHaveBeenCalledWith(`/api/roles/${TRIAGER.value}`));
  });

  it("asks where the holders go when the role was given to somebody after the list was read", async () => {
    answer([...PRESET_CHOICES, { ...TRIAGER, basedOn: "owner", permissions: [...TRIAGER.permissions, "task.watch"], use: { grants: 0, invitations: 0, mappings: 0 } }]);
    api.del
      .mockRejectedValueOnce(Object.assign(new Error("Triager is in use. Choose the role its holders move to."), { status: 409, body: { use: { grants: 1, invitations: 0, mappings: 0 } } }))
      .mockResolvedValueOnce({});
    render(<CustomRoles />);

    fireEvent.click(await screen.findByRole("button", { name: "Delete Triager" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete Role" }));

    const moveTo = (await within(dialog).findByLabelText("Move Them To")) as HTMLSelectElement;
    expect(within(dialog).getByRole("alert").textContent).toMatch(/is in use/);
    expect(moveTo.value).toBe("commenter");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete Role" }));
    await waitFor(() => expect(api.del).toHaveBeenLastCalledWith(`/api/roles/${TRIAGER.value}?moveTo=commenter`));
  });

  it("offers Pro instead of a create button on a plan without custom roles", async () => {
    answer([...PRESET_CHOICES], false);
    render(<CustomRoles />);

    expect(await screen.findByTestId("pro-upsell")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New Role" })).toBeNull();
  });

  it("after a downgrade moves holders only to a built-in role, since no role of the organisation's own may be given", async () => {
    const qa = { ...TRIAGER, value: "64b000000000000000000003", label: "QA", use: { grants: 0, invitations: 0, mappings: 0 } };
    answer([...PRESET_CHOICES, TRIAGER, qa], false);
    render(<CustomRoles />);

    fireEvent.click(await screen.findByRole("button", { name: "Delete Triager" }));
    const moveTo = within(await screen.findByRole("dialog")).getByLabelText("Move Them To") as HTMLSelectElement;

    expect([...moveTo.options].map((o) => o.value)).toEqual(["owner", "member", "commenter", "viewer"]);
  });

  it("after a downgrade keeps the roles deletable but not editable", async () => {
    answer([...PRESET_CHOICES, TRIAGER], false);
    render(<CustomRoles />);

    expect(((await screen.findByRole("button", { name: "Edit Triager" })) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Delete Triager" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "New Role" })).toBeNull();
  });
});

describe("rolesState", () => {
  const state = rolesState([...PRESET_CHOICES, TRIAGER as never], { available: true });

  it("names presets, custom roles and a role that is gone", () => {
    expect(state.labelOf("owner")).toBe("Owner");
    expect(state.labelOf(TRIAGER.value)).toBe("Triager");
    expect(state.labelOf("64b0000000000000000000ff")).toBe("A deleted role");
    expect(state.labelOf(null)).toBe("No access");
  });

  it("keeps a deleted current role in the options so a picker does not change it silently", () => {
    const values = state.options("64b0000000000000000000ff").map((o) => o.value);
    expect(values).toEqual(["owner", "member", "commenter", "viewer", TRIAGER.value, "64b0000000000000000000ff"]);
    expect(state.options("member").map((o) => o.value)).toHaveLength(5);
  });

  it("offers a reader only the roles whose every permission they hold, and the one already chosen", () => {
    const commenter = PRESET_CHOICES.find((r) => r.value === "commenter")!.permissions;
    const triager = [...commenter, "task.move"];

    expect(state.options(null, false, commenter).map((o) => o.value)).toEqual(["commenter", "viewer"]);
    expect(state.options(null, false, triager).map((o) => o.value)).toEqual(["commenter", "viewer", TRIAGER.value]);
    expect(state.options("owner", false, commenter).map((o) => o.value)).toEqual(["owner", "commenter", "viewer"]);
    expect(state.mayGive("owner", commenter)).toBe(false);
    expect(state.mayGive("owner", null)).toBe(true);
  });

  it("starts a newcomer as a member, or as the broadest built-in role below it the reader may give", () => {
    const lead = { ...TRIAGER, value: "64b000000000000000000002", permissions: ["project.read", "task.comment", "task.watch", "member.manage"] };
    const withLead = rolesState([...PRESET_CHOICES, lead as never], { available: true });

    expect(withLead.firstGivable(null)).toBe("member");
    expect(withLead.firstGivable(PRESET_CHOICES.find((r) => r.value === "commenter")!.permissions)).toBe("commenter");
    expect(withLead.firstGivable(lead.permissions)).toBe("commenter");
    expect(withLead.firstGivable(["project.read", "member.manage"])).toBe("viewer");
  });

  it("lets a role be taken away by whoever holds its permissions, whatever the plan, and leaves one that is gone to the server", () => {
    const free = rolesState([...PRESET_CHOICES, TRIAGER as never], { available: false });
    const commenter = PRESET_CHOICES.find((r) => r.value === "commenter")!.permissions;

    expect(free.mayTakeAway(TRIAGER.value, null)).toBe(true);
    expect(free.mayTakeAway(TRIAGER.value, [...commenter, "task.move"])).toBe(true);
    expect(free.mayTakeAway(TRIAGER.value, commenter)).toBe(false);
    expect(free.mayTakeAway("owner", commenter)).toBe(false);
    expect(free.mayTakeAway("64b0000000000000000000ff", commenter)).toBe(true);
  });

  it("offers no role of the organisation's own on a plan without them, except one already held", () => {
    const free = rolesState([...PRESET_CHOICES, TRIAGER as never], { available: false });

    expect(free.options(null).map((o) => o.value)).toEqual(["owner", "member", "commenter", "viewer"]);
    expect(free.options(TRIAGER.value).map((o) => o.value)).toContain(TRIAGER.value);
    expect(free.mayGive(TRIAGER.value, null)).toBe(false);
  });

  it("does not call a role deleted when the roles could not be read", () => {
    const failed = rolesState(PRESET_CHOICES, { failed: true });

    expect(failed.labelOf(TRIAGER.value)).toBe("A role that did not load");
    expect(failed.options(TRIAGER.value).at(-1)!.label).toBe("A role that did not load");
  });

  it("knows which roles manage members", () => {
    expect(state.managesMembers("owner")).toBe(true);
    expect(state.managesMembers("member")).toBe(false);
    expect(state.managesMembers(TRIAGER.value)).toBe(false);
    const lead = { ...TRIAGER, value: "64b000000000000000000002", permissions: ["project.read", "member.manage"] };
    expect(rolesState([...PRESET_CHOICES, lead as never]).managesMembers(lead.value)).toBe(true);
  });
});
