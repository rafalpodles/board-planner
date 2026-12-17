import { describe, it, expect, vi, beforeEach } from "vitest";

const { identity, spoolExport, runProjectImport, dispose } = vi.hoisted(() => ({
  identity: { viaMachineCredential: false, role: "admin" },
  spoolExport: vi.fn(),
  runProjectImport: vi.fn(),
  dispose: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/middleware", () => ({
  withAdmin: (handler: (request: Request, context: unknown) => Promise<Response>) => async (request: Request) => {
    if (identity.role !== "admin") return Response.json({ error: "Forbidden" }, { status: 403 });
    return handler(request, { user: { _id: "0000000000000000000000a1", ...identity }, db: { organisation: request.headers.get("x-organisation") ?? "o1" } });
  },
}));
vi.mock("@/lib/project-import/spool", async (original) => ({
  ...(await original<typeof import("@/lib/project-import/spool")>()),
  spoolExport,
}));
vi.mock("@/lib/project-import/import", async (original) => ({
  ...(await original<typeof import("@/lib/project-import/import")>()),
  runProjectImport,
}));

const { POST } = await import("./route");
const { ImportFileError } = await import("@/lib/project-import/spool");
const call = (query = "", organisation = "o1") =>
  (POST as unknown as (request: Request) => Promise<Response>)(
    new Request(`https://x/api/projects/import${query}`, { method: "POST", body: "{}\nfile", headers: { "x-organisation": organisation } })
  );

beforeEach(() => {
  vi.clearAllMocks();
  identity.viaMachineCredential = false;
  identity.role = "admin";
  spoolExport.mockResolvedValue({ options: { key: "SUN" }, dispose });
  runProjectImport.mockResolvedValue({ dryRun: true, refusal: null });
});

describe("POST /api/projects/import (BP-1012)", () => {
  it("answers a dry run unless asked for the import, and always removes what it read", async () => {
    expect((await call()).status).toBe(200);
    expect(runProjectImport.mock.calls[0][3]).toEqual({ key: "SUN" });
    expect(runProjectImport.mock.calls[0][4]).toEqual({ dryRun: true });
    expect(dispose).toHaveBeenCalledOnce();

    runProjectImport.mockResolvedValue({ dryRun: false, refusal: null, created: { id: "p", key: "SUN" } });
    expect((await call("?dryRun=0")).status).toBe(201);
    expect(runProjectImport.mock.calls[1][4]).toEqual({ dryRun: false });
  });

  it("refuses an API token or a connected app before reading anything", async () => {
    identity.viaMachineCredential = true;
    expect((await call("?dryRun=0")).status).toBe(403);
    expect(spoolExport).not.toHaveBeenCalled();
  });

  it("refuses somebody who is not an organisation admin", async () => {
    identity.role = "member";
    expect((await call("?dryRun=0")).status).toBe(403);
    expect(spoolExport).not.toHaveBeenCalled();
  });

  it("answers what is wrong with the file, and 409 for an import the preview would have refused", async () => {
    spoolExport.mockRejectedValueOnce(new ImportFileError("This is not a Board Planner project export"));
    const unreadable = await call();
    expect(unreadable.status).toBe(400);
    expect(await unreadable.json()).toEqual({ error: "This is not a Board Planner project export" });

    runProjectImport.mockResolvedValue({ dryRun: false, refusal: "The key SUN is already used" });
    const refused = await call("?dryRun=0");
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe("The key SUN is already used");
  });

  it("reads one import at a time in an organisation, and a few on the instance", async () => {
    const pending: (() => void)[] = [];
    spoolExport.mockImplementation(() => new Promise((resolve) => pending.push(() => resolve({ options: {}, dispose }))));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const reading = [call()];
    await settle();
    expect((await call()).status).toBe(429);
    reading.push(call("", "o2"), call("", "o3"));
    await settle();
    expect(pending).toHaveLength(3);
    expect((await call("", "o4")).status).toBe(429);
    for (const release of pending) release();
    expect((await Promise.all(reading)).map((response) => response.status)).toEqual([200, 200, 200]);
    spoolExport.mockResolvedValue({ options: {}, dispose });
    expect((await call("", "o4")).status).toBe(200);
  });

  it("answers 409 when another board takes the key while the import runs", async () => {
    runProjectImport.mockRejectedValue(Object.assign(new Error("E11000"), { code: 11000, keyPattern: { key: 1, organisation: 1 } }));
    const response = await call("?dryRun=0");
    expect(response.status).toBe(409);
    expect(dispose).toHaveBeenCalledOnce();
  });
});
