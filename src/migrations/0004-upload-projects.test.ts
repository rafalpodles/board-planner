import { describe, it, expect, vi, beforeEach } from "vitest";
import { Types } from "mongoose";

const unstamped = vi.fn();
const stamp = vi.fn();
let bucket: { unstamped: typeof unstamped; stamp: typeof stamp } | null;
vi.mock("@/lib/upload-ownership", () => ({ organisationUploads: () => bucket }));

const { uploadProjects } = await import("./0004-upload-projects");

const BOARD = new Types.ObjectId();
const OTHER_BOARD = new Types.ObjectId();

type Row = Record<string, unknown>;

function fakeDb({ messages = [], tasks = [], comments = [] }: { messages?: Row[]; tasks?: Row[]; comments?: Row[] }) {
  const query = (rows: Row[]) => ({ select: () => ({ lean: async () => rows }) });
  const matches = (pattern: unknown, text: unknown) => typeof text === "string" && new RegExp((pattern as { $regex: string }).$regex).test(text);
  const taskMatches = (task: Row, filter: { $or: Record<string, unknown>[] }) =>
    filter.$or.some(
      (clause) =>
        ("description" in clause && matches(clause.description, task.description)) ||
        ("checklist.text" in clause && ((task.checklist as { text: string }[]) ?? []).some((item) => matches(clause["checklist.text"], item.text)))
    );
  return {
    PmMessage: {
      find: (filter: { "attachments.fileId": string }) =>
        query(messages.filter((m) => ((m.attachments as { fileId: string }[]) ?? []).some((a) => a.fileId === filter["attachments.fileId"]))),
    },
    Comment: { find: (filter: { body: unknown }) => query(comments.filter((c) => matches(filter.body, c.body))) },
    Task: {
      find: (filter: { _id?: { $in: Types.ObjectId[] }; $or?: Record<string, unknown>[] }) =>
        query(
          filter._id
            ? tasks.filter((t) => filter._id!.$in.some((id) => id.equals(t._id as Types.ObjectId)))
            : tasks.filter((t) => taskMatches(t, filter as { $or: Record<string, unknown>[] }))
        ),
    },
  } as never;
}

const file = () => ({ _id: new Types.ObjectId() });

beforeEach(() => {
  unstamped.mockReset();
  stamp.mockReset().mockResolvedValue(true);
  bucket = { unstamped, stamp };
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("0004-upload-projects", () => {
  it("stamps a file with the one board that references it, from a description, a checklist, a comment or a PM attachment", async () => {
    const [inDescription, inChecklist, inComment, inMessage] = [file(), file(), file(), file()];
    unstamped.mockResolvedValue([inDescription, inChecklist, inComment, inMessage]);
    const commented = new Types.ObjectId();
    const db = fakeDb({
      tasks: [
        { _id: new Types.ObjectId(), project: BOARD, description: `![x](/api/uploads/${inDescription._id})` },
        { _id: new Types.ObjectId(), project: BOARD, checklist: [{ text: `/api/uploads/${inChecklist._id}` }] },
        { _id: commented, project: OTHER_BOARD },
      ],
      comments: [{ task: commented, body: `see /api/uploads/${inComment._id}` }],
      messages: [{ project: BOARD, attachments: [{ fileId: String(inMessage._id) }] }],
    });

    expect(await uploadProjects.up(db)).toEqual({ stamped: 4, unreferenced: 0, ambiguous: 0 });
    expect(stamp.mock.calls).toEqual([
      [inDescription._id, String(BOARD)],
      [inChecklist._id, String(BOARD)],
      [inComment._id, String(OTHER_BOARD)],
      [inMessage._id, String(BOARD)],
    ]);
  });

  it("leaves a file two boards reference, and one nothing references, unstamped", async () => {
    const [shared, lost] = [file(), file()];
    unstamped.mockResolvedValue([shared, lost]);
    const db = fakeDb({
      tasks: [
        { _id: new Types.ObjectId(), project: BOARD, description: `/api/uploads/${shared._id}` },
        { _id: new Types.ObjectId(), project: OTHER_BOARD, description: `/api/uploads/${shared._id}` },
      ],
    });

    expect(await uploadProjects.up(db)).toEqual({ stamped: 0, unreferenced: 1, ambiguous: 1 });
    expect(stamp).not.toHaveBeenCalled();
  });

  it("counts a file another run stamped first as not stamped", async () => {
    const taken = file();
    unstamped.mockResolvedValue([taken]);
    stamp.mockResolvedValue(false);
    const db = fakeDb({ tasks: [{ _id: new Types.ObjectId(), project: BOARD, description: `/api/uploads/${taken._id}` }] });

    expect(await uploadProjects.up(db)).toMatchObject({ stamped: 0 });
  });

  it("fails rather than reporting nothing when there is no bucket to read", async () => {
    bucket = null;
    await expect(uploadProjects.up(fakeDb({}))).rejects.toThrow("no database connection");
  });
});
