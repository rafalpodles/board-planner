import { describe, it, expect, vi, beforeEach } from "vitest";
import { Types } from "mongoose";

const messageFindOne = vi.fn();
const messageFindOneAndUpdate = vi.fn();
const messageUpdateOne = vi.fn();
const permissionsIn = vi.fn();
const addColumn = vi.fn();
const logProjectAudit = vi.fn();
const turnRunningFor = vi.fn();
const messageFind = vi.fn();

vi.mock("@/models/pmMessage", () => ({
  PmMessage: { findOne: messageFindOne, findOneAndUpdate: messageFindOneAndUpdate, updateOne: messageUpdateOne, find: messageFind },
}));
const raiseBoardVersion = vi.hoisted(() => vi.fn());
vi.mock("@/lib/board-version", () => ({ raiseBoardVersion }));
vi.mock("@/lib/grants", () => ({ permissionsIn }));
const renameColumn = vi.fn();
const replaceColumns = vi.fn();
const deleteCategory = vi.fn();
const updateField = vi.fn();
const deleteField = vi.fn();
const projectFindOne = vi.fn();
vi.mock("@/lib/board-config/columns", () => ({ addColumn, renameColumn, replaceColumns }));
vi.mock("@/lib/board-config/categories", () => ({ addCategory: vi.fn(), updateCategory: vi.fn(), deleteCategory }));
vi.mock("@/lib/board-config/custom-fields", () => ({ addField: vi.fn(), addFieldOption: vi.fn(), updateField, deleteField }));
vi.mock("@/models/project", () => ({ Project: { findOne: projectFindOne } }));
vi.mock("@/lib/projectAudit", () => ({ logProjectAudit }));
vi.mock("./turn-lock", () => ({ turnRunningFor }));

const { decideProposal, addToProposal, settleStuckProposals } = await import("./proposals");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { DEFAULT_ORGANISATION_ID } = await import("@/lib/organisation-field");

const db = scopedToDefaultOrganisation();
const PROJECT_ID = "507f1f77bcf86cd799439011";
const MESSAGE_ID = "507f1f77bcf86cd799439022";
const person = {
  _id: new Types.ObjectId("507f1f77bcf86cd799439099"),
  role: "user",
  organisation: new Types.ObjectId(DEFAULT_ORGANISATION_ID),
} as never;

const op = (label: string): { kind: string; args: Record<string, unknown>; summary: string; applied: boolean } => ({
  kind: "column.add",
  args: { label, role: "review" },
  summary: `Add column "${label}"`,
  applied: false,
});

let stored: { proposal: Record<string, unknown> | null };

function holding(...operations: ReturnType<typeof op>[]) {
  stored = {
    proposal: { status: "pending", operations, decidedBy: null, decidedAt: null, error: "" },
  };
}

const lean = (value: unknown) => ({ lean: () => Promise.resolve(value) });

beforeEach(() => {
  vi.clearAllMocks();
  holding(op("QA"));
  messageFindOne.mockImplementation(() => lean(stored.proposal ? JSON.parse(JSON.stringify(stored)) : null));
  // Applies the conditional write the way the database would: only while the status still matches
  messageFindOneAndUpdate.mockImplementation((filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => {
    if (!stored.proposal || stored.proposal.status !== filter["proposal.status"]) return lean(null);
    for (const [path, value] of Object.entries(update.$set)) stored.proposal[path.replace("proposal.", "")] = value;
    return lean(JSON.parse(JSON.stringify(stored)));
  });
  // Each conditional write the way the database would apply it: only while its filter still matches
  messageUpdateOne.mockImplementation(async (filter: Record<string, unknown>, update: Record<string, Record<string, unknown>>) => {
    if ("proposal" in filter && stored.proposal !== null) return { matchedCount: 0 };
    if ("proposal.status" in filter && stored.proposal?.status !== filter["proposal.status"]) return { matchedCount: 0 };
    if (update.$push) {
      (stored.proposal!.operations as unknown[]).push(update.$push["proposal.operations"]);
      return { matchedCount: 1 };
    }
    for (const [path, value] of Object.entries(update.$set)) {
      if (path === "proposal") stored.proposal = value as Record<string, unknown>;
      else (stored.proposal!.operations as { applied: boolean }[])[Number(path.split(".")[2])].applied = true;
    }
    return { matchedCount: 1 };
  });
  turnRunningFor.mockReturnValue(false);
  permissionsIn.mockResolvedValue(["project.read", "pm.chat", "column.manage"]);
  addColumn.mockResolvedValue({ ok: true, data: [] });
});

describe("deciding a proposal", () => {
  it("only finds a proposal in the person's own thread", async () => {
    messageFindOne.mockReturnValue(lean(null));

    expect(await decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply")).toEqual({
      ok: false,
      status: 404,
      error: "No such proposal",
    });
    expect(messageFindOne.mock.calls[0][0]).toMatchObject({ triggeredBy: (person as { _id: unknown })._id, role: "assistant" });
  });

  it("applies every operation as the person, and marks the proposal applied", async () => {
    holding(op("QA"), op("Design"));

    const result = await decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply");

    expect(result.ok && result.data.status).toBe("applied");
    expect(addColumn.mock.calls.map((call) => [call[2], call[3].label])).toEqual([
      [person, "QA"],
      [person, "Design"],
    ]);
    expect((stored.proposal!.operations as { applied: boolean }[]).map((o) => o.applied)).toEqual([true, true]);
    expect(String(stored.proposal!.decidedBy)).toBe(String((person as { _id: unknown })._id));
    expect(logProjectAudit).toHaveBeenCalledWith(db, PROJECT_ID, (person as { _id: unknown })._id, "settings_updated", [
      "Applied a change the PM agent proposed:",
      'Add column "QA"',
      'Add column "Design"',
    ]);
  });

  it("refuses a person whose role lacks a permission, changes nothing and leaves it pending", async () => {
    permissionsIn.mockResolvedValue(["project.read", "pm.chat"]);

    const result = await decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply");

    expect(result).toEqual({ ok: false, status: 403, error: expect.stringContaining("change the columns") });
    expect(addColumn).not.toHaveBeenCalled();
    expect(stored.proposal!.status).toBe("pending");
  });

  it("applies once: a second decision is refused", async () => {
    expect((await decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply")).ok).toBe(true);

    const again = await decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply");

    expect(again).toEqual({ ok: false, status: 409, error: "This proposal was already applied" });
    expect(addColumn).toHaveBeenCalledTimes(1);
  });

  it("loses the race for the claim without applying anything", async () => {
    messageFindOneAndUpdate.mockReturnValue(lean(null));

    expect(await decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply")).toEqual({
      ok: false,
      status: 409,
      error: "This proposal was decided meanwhile",
    });
    expect(addColumn).not.toHaveBeenCalled();
  });

  it("stops at the first operation that fails, saying what was applied before it", async () => {
    holding(op("QA"), op("Design"), op("Later"));
    addColumn
      .mockResolvedValueOnce({ ok: true, data: [] })
      .mockResolvedValueOnce({ ok: false, status: 400, error: "A board may have at most 20 columns" });

    const result = await decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply");

    expect(result.ok).toBe(false);
    expect(addColumn).toHaveBeenCalledTimes(2);
    expect(stored.proposal!.status).toBe("failed");
    expect(stored.proposal!.error).toBe(
      'Add column "Design": A board may have at most 20 columns. Applied before it: Add column "QA".'
    );
    expect(raiseBoardVersion.mock.calls, "QA is on the board, and the answer is a refusal (BP-1248)").toEqual([[db, PROJECT_ID]]);
  });

  it("says nothing was changed when the first operation fails", async () => {
    addColumn.mockResolvedValueOnce({ ok: false, status: 400, error: "Column labels must be 1-40 chars" });

    await decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply");

    expect(stored.proposal!.error).toBe('Add column "QA": Column labels must be 1-40 chars. Nothing was changed.');
    expect(raiseBoardVersion).not.toHaveBeenCalled();
  });

  it("dismisses without applying", async () => {
    const result = await decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "dismiss");

    expect(result.ok && result.data.status).toBe("dismissed");
    expect(addColumn).not.toHaveBeenCalled();
    expect(permissionsIn).not.toHaveBeenCalled();
  });

  it("fails a proposal naming an operation this server does not know", async () => {
    holding({ ...op("QA"), kind: "project.delete" });

    const result = await decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply");

    expect(result).toEqual({ ok: false, status: 409, error: 'This change cannot be applied: Add column "QA"' });
    expect(stored.proposal!.status).toBe("failed");
  });
});

describe("while the turn is still answering", () => {
  it("refuses a decision until the PM has finished, so the proposal is whole", async () => {
    turnRunningFor.mockReturnValue(true);

    expect(await decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply")).toEqual({
      ok: false,
      status: 409,
      error: "The PM agent is still answering; decide once it has finished",
    });
    expect(turnRunningFor).toHaveBeenCalledWith(PROJECT_ID, String((person as { _id: unknown })._id));
    expect(addColumn).not.toHaveBeenCalled();
  });
});

describe("adding to an answer's proposal", () => {
  const proposed = { kind: "column.add", args: { label: "QA", role: "review" }, summary: 'Add column "QA"' };

  it("starts the proposal, then adds to it while it is pending", async () => {
    stored = { proposal: null };

    expect(await addToProposal(db, MESSAGE_ID, proposed)).toBe(true);
    expect(await addToProposal(db, MESSAGE_ID, { ...proposed, summary: "second" })).toBe(true);

    expect(stored.proposal).toMatchObject({ status: "pending" });
    expect((stored.proposal!.operations as { summary: string }[]).map((o) => o.summary)).toEqual(['Add column "QA"', "second"]);
  });

  it("adds nothing to a proposal already decided, and leaves its decision alone", async () => {
    holding({ ...op("QA"), applied: true });
    stored.proposal!.status = "applied";

    expect(await addToProposal(db, MESSAGE_ID, proposed)).toBe(false);

    expect(stored.proposal!.status).toBe("applied");
    expect(stored.proposal!.operations).toHaveLength(1);
  });
});

describe("an apply the server could not finish", () => {
  it("is put down as failed, naming what it applied, when an operation throws", async () => {
    holding(op("QA"), op("Design"));
    addColumn.mockResolvedValueOnce({ ok: true, data: [] }).mockRejectedValueOnce(new Error("connection reset"));

    await expect(decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply")).rejects.toThrow("connection reset");

    expect(stored.proposal!.status).toBe("failed");
    expect(stored.proposal!.error).toBe('Add column "Design": the server could not finish it. Applied before it: Add column "QA".');
    expect(raiseBoardVersion.mock.calls).toEqual([[db, PROJECT_ID]]);
  });

  it("is put down as failed when the process stopped mid-apply, naming what it applied", async () => {
    holding({ ...op("QA"), applied: true }, op("Design"));
    stored.proposal!.status = "applying";
    messageFind.mockReturnValue({ select: () => lean([{ _id: MESSAGE_ID, ...JSON.parse(JSON.stringify(stored)) }]) });

    await settleStuckProposals(db, PROJECT_ID, "507f1f77bcf86cd799439099");

    expect(messageFind.mock.calls[0][0]).toMatchObject({ "proposal.status": "applying", "proposal.decidedAt": { $lt: expect.any(Date) } });
    expect(stored.proposal!.status).toBe("failed");
    expect(stored.proposal!.error).toBe('The server stopped while applying it. Applied: Add column "QA".');
  });
});

describe("applying each kind of change against the board as it is now", () => {
  const FIELD_ID = "6a70afff45d39cd9bc8bb5d3";
  const columns = ["planned", "todo", "done"].map((id, order) => ({ id, label: id, role: id === "done" ? "done" : "approved", color: "#000000", order }));
  const field = {
    _id: FIELD_ID,
    name: "Labels",
    fieldType: "multiselect",
    options: [
      { id: "o-a", value: "frontend", color: "#111111", order: 0 },
      { id: "o-b", value: "backend", color: "#222222", order: 1 },
    ],
  };

  const applying = async (kind: string, args: Record<string, unknown>, held = ["project.read", "pm.chat", "column.manage", "field.edit", "field.delete", "category.delete"]) => {
    holding({ kind, args, summary: kind, applied: false });
    permissionsIn.mockResolvedValue(held);
    return decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply");
  };

  beforeEach(() => {
    projectFindOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ columns, customFields: [field] }) }) });
    for (const service of [renameColumn, replaceColumns, deleteCategory, updateField, deleteField]) {
      service.mockResolvedValue({ ok: true, data: [] });
    }
  });

  const idsSent = () => (replaceColumns.mock.calls[0][3] as { id: string }[]).map((c) => c.id);

  it("moves a column to the place proposed", async () => {
    await applying("column.move", { columnId: "done", position: 1 });

    expect(idsSent()).toEqual(["done", "planned", "todo"]);
    expect((replaceColumns.mock.calls[0][3] as { order: number }[]).map((c) => c.order)).toEqual([0, 1, 2]);
  });

  it("removes a column, keeping the others in order", async () => {
    await applying("column.remove", { columnId: "todo" });

    expect(idsSent()).toEqual(["planned", "done"]);
  });

  it("changes only the column proposed, and only what was proposed", async () => {
    await applying("column.update", { columnId: "todo", change: { color: "#ffffff" } });

    const sent = replaceColumns.mock.calls[0][3] as { id: string; color: string; role: string }[];
    expect(sent.map((c) => c.color)).toEqual(["#000000", "#ffffff", "#000000"]);
    expect(sent[1].role).toBe("approved");
  });

  it("fails a change to a column removed since it was proposed, changing nothing", async () => {
    const result = await applying("column.remove", { columnId: "gone" });

    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(stored.proposal!.error).toContain("The column no longer exists");
    expect(replaceColumns).not.toHaveBeenCalled();
  });

  it("renames an option, keeping every option's id so tasks keep it", async () => {
    await applying("option.update", { fieldId: FIELD_ID, optionId: "o-b", value: "server" });

    expect(updateField.mock.calls[0][4]).toEqual({
      options: [
        { id: "o-a", value: "frontend", color: "#111111" },
        { id: "o-b", value: "server", color: "#222222" },
      ],
    });
    expect(await updateField.mock.calls[0][5]()).toBe(false);
  });

  it("removes an option with the person's own leave to drop one", async () => {
    await applying("option.remove", { fieldId: FIELD_ID, optionId: "o-a" });

    expect(updateField.mock.calls[0][4]).toEqual({ options: [{ id: "o-b", value: "backend", color: "#222222" }] });
    expect(await updateField.mock.calls[0][5]()).toBe(true);
  });

  it("refuses removing an option, or deleting a field or a category, to a person who may not", async () => {
    const member = ["project.read", "pm.chat", "field.edit", "category.edit"];
    for (const [kind, args] of [
      ["option.remove", { fieldId: FIELD_ID, optionId: "o-a" }],
      ["field.delete", { fieldId: FIELD_ID }],
      ["category.delete", { name: "docs" }],
    ] as const) {
      expect((await applying(kind, args, member)).ok, kind).toBe(false);
    }
    expect(updateField).not.toHaveBeenCalled();
    expect(deleteField).not.toHaveBeenCalled();
    expect(deleteCategory).not.toHaveBeenCalled();
  });

  it.each([
    ["column.update", { columnId: "gone", change: { color: "#ffffff" } }, "column"],
    ["column.move", { columnId: "gone", position: 1 }, "column"],
    ["option.update", { fieldId: FIELD_ID, optionId: "gone", value: "x" }, "option"],
    ["option.remove", { fieldId: FIELD_ID, optionId: "gone" }, "option"],
  ] as const)("fails %s on something removed since it was proposed, writing nothing", async (kind, args, what) => {
    const result = await applying(kind, args);

    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(stored.proposal!.error).toContain(`The ${what} no longer exists`);
    expect(replaceColumns).not.toHaveBeenCalled();
    expect(updateField).not.toHaveBeenCalled();
  });

  it("refuses removing an option to a person who may remove but not edit fields, as the field form would", async () => {
    expect((await applying("option.remove", { fieldId: FIELD_ID, optionId: "o-a" }, ["project.read", "pm.chat", "field.delete"])).ok).toBe(false);
    expect(updateField).not.toHaveBeenCalled();
  });

  it("fails deleting a field that is already gone, rather than reporting it done", async () => {
    const result = await applying("field.delete", { fieldId: "6a70afff45d39cd9bc8bb5ff" });

    expect(result.ok).toBe(false);
    expect(deleteField).not.toHaveBeenCalled();
  });
});
