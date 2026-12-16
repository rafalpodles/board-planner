import { describe, it, expect, vi, beforeEach } from "vitest";
import { Types } from "mongoose";

const messageFindOne = vi.fn();
const messageFindOneAndUpdate = vi.fn();
const messageUpdateOne = vi.fn();
const permissionsIn = vi.fn();
const addColumn = vi.fn();
const logProjectAudit = vi.fn();

vi.mock("@/models/pmMessage", () => ({
  PmMessage: { findOne: messageFindOne, findOneAndUpdate: messageFindOneAndUpdate, updateOne: messageUpdateOne },
}));
vi.mock("@/lib/grants", () => ({ permissionsIn }));
vi.mock("@/lib/board-config/columns", () => ({ addColumn }));
vi.mock("@/lib/projectAudit", () => ({ logProjectAudit }));

const { decideProposal } = await import("./proposals");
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

const op = (label: string) => ({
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
  messageUpdateOne.mockImplementation(async (_filter, update: { $set: Record<string, boolean> }) => {
    for (const path of Object.keys(update.$set)) {
      const index = Number(path.split(".")[2]);
      (stored.proposal!.operations as { applied: boolean }[])[index].applied = true;
    }
  });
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
  });

  it("says nothing was changed when the first operation fails", async () => {
    addColumn.mockResolvedValueOnce({ ok: false, status: 400, error: "Column labels must be 1-40 chars" });

    await decideProposal(db, PROJECT_ID, MESSAGE_ID, person, "apply");

    expect(stored.proposal!.error).toBe('Add column "QA": Column labels must be 1-40 chars. Nothing was changed.');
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
