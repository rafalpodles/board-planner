import { beforeEach, describe, expect, it, vi } from "vitest";

const readJournal = vi.fn();
const permissions: string[] = [];
vi.mock("@/lib/run-journal", () => ({ readJournal }));
vi.mock("@/lib/middleware", () => ({
  withProjectPermission: (permission: string, handler: (req: Request, ctx: unknown) => Promise<Response>) => {
    permissions.push(permission);
    return (req: Request, ctx: object) => handler(req, { ...ctx, db: "db" });
  },
}));

const { GET } = await import("./route");

const TASK = "69a52e3b399b27d3cbb2c5b7";
const JOURNAL = { runningSince: null, startedAt: null, entries: [] };
const get = (query = "", taskId = TASK) =>
  GET(new Request(`http://localhost/x${query}`), { params: Promise.resolve({ projectId: "p1", taskId }) } as never);

beforeEach(() => {
  readJournal.mockReset().mockResolvedValue(JOURNAL);
});

describe("GET .../tasks/:taskId/journal", () => {
  it("is read by whoever may read the board", async () => {
    expect(permissions).toEqual(["project.read"]);
    expect(await (await get()).json()).toEqual(JOURNAL);
    expect(readJournal).toHaveBeenCalledWith("db", "p1", TASK, { after: 0, latest: false });
  });

  it("takes what the reader has already, or asks for the newest entry alone", async () => {
    await get("?after=12");
    await get("?latest=1");
    expect(readJournal.mock.calls.map((call) => call[3])).toEqual([{ after: 12, latest: false }, { after: 0, latest: true }]);
  });

  it("refuses what is no entry's number or no task, and knows no task of another board", async () => {
    for (const after of ["-1", "x", "1.5", "1e99"]) expect((await get(`?after=${after}`)).status, after).toBe(400);
    expect((await get("", "nope")).status).toBe(400);
    readJournal.mockResolvedValue(null);
    expect((await get()).status).toBe(404);
  });
});
