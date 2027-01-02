import crypto from "crypto";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Types } from "mongoose";

const ORGANISATION = new Types.ObjectId("0000000000000000000000a1");
const BOARD = "0000000000000000000000c3";
const OTHER_BOARD = "0000000000000000000000c4";
const BARE_BOARD = "0000000000000000000000c5";
const SHA = "a".repeat(40);

const { organisationOfRequest, connectDB, findById, updateOne, requestLimitRefusal, askForReread, concernsBoard, rereadWhenQuiet, after } = vi.hoisted(() => ({
  organisationOfRequest: vi.fn(),
  connectDB: vi.fn(),
  findById: vi.fn(),
  updateOne: vi.fn(),
  requestLimitRefusal: vi.fn(),
  askForReread: vi.fn(),
  concernsBoard: vi.fn(),
  rereadWhenQuiet: vi.fn(),
  after: vi.fn(),
}));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after }));
vi.mock("@/lib/db", async () => ({ connectDB, isDatabaseUnreachable: (await import("@/lib/db-errors")).isDatabaseUnreachable }));
vi.mock("@/lib/db-scope", () => ({ scoped: (organisation: Types.ObjectId) => ({ organisation, Project: { findById, updateOne } }) }));
vi.mock("@/lib/middleware", async () => {
  const { NextResponse } = await import("next/server");
  return {
    hostNotFound: () => NextResponse.json({ error: "Not found" }, { status: 404 }),
    organisationSuspended: () => NextResponse.json({ suspended: true }, { status: 503 }),
    databaseUnavailable: () => NextResponse.json({ error: "down" }, { status: 503 }),
  };
});
vi.mock("@/lib/organisation-host", () => ({ organisationOfRequest }));
vi.mock("@/lib/organisation-limits", () => ({ requestLimitRefusal }));
vi.mock("@/lib/encryption", () => ({ decryptSecret: (value: string) => value.replace("sealed:", "") }));
vi.mock("@/lib/github-reread", () => ({ askForReread, concernsBoard, rereadWhenQuiet }));

const { POST } = await import("./route");
const { MAX_DELIVERY_BYTES } = await import("@/lib/github-webhook");
const { DatabaseUnavailableError } = await import("@/lib/db-errors");

const secrets: Record<string, object | null> = {
  [BOARD]: { githubWebhook: { secret: "sealed:right" } },
  [OTHER_BOARD]: { githubWebhook: { secret: "sealed:other" } },
  [BARE_BOARD]: { githubWebhook: null },
};
const checkRun = JSON.stringify({ repository: { html_url: "https://github.com/o/r" }, check_run: { head_sha: SHA, pull_requests: [] } });
const signature = (secret: string, body: string) => `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;

type Sent = { board?: string; body?: string | ReadableStream; signed?: string | null; event?: string; headers?: Record<string, string> };
async function deliver({ board = BOARD, body = checkRun, signed, event = "check_run", headers = {} }: Sent = {}) {
  const sign = signed === undefined ? signature("right", String(body)) : signed;
  const response = await POST(
    new Request("https://acme.example/api", {
      method: "POST",
      body,
      duplex: "half",
      headers: { "content-type": "application/json", "x-github-event": event, ...(sign ? { "x-hub-signature-256": sign } : {}), ...headers },
    } as RequestInit),
    { params: Promise.resolve({ projectId: board }) }
  );
  return { status: response.status, body: await response.json() };
}
const recorded = () => updateOne.mock.calls.map(([, update]) => update.$set["githubWebhook.lastDelivery"].result);
const nothingHappened = () => {
  for (const spy of [updateOne, askForReread, concernsBoard, after, requestLimitRefusal]) expect(spy).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  organisationOfRequest.mockResolvedValue({ kind: "organisation", organisation: ORGANISATION });
  findById.mockImplementation((id: unknown) => ({ lean: async () => secrets[String(id)] ?? null }));
  updateOne.mockResolvedValue({ matchedCount: 1 });
  requestLimitRefusal.mockResolvedValue(null);
  concernsBoard.mockResolvedValue(true);
  rereadWhenQuiet.mockResolvedValue(undefined);
});

describe("POST /api/projects/[projectId]/github/webhook (BP-1256)", () => {
  it("answers at once and asks GitHub afterwards, about the commit and nothing the delivery claims", async () => {
    const answer = await deliver();
    expect(answer).toEqual({ status: 202, body: { result: "reading" } });

    const subject = { repository: "https://github.com/o/r", sha: SHA, pulls: [], mentioned: [] };
    expect(updateOne.mock.calls[0][1].$set["githubWebhook.lastDelivery"]).toMatchObject({ result: "reading", repository: "https://github.com/o/r", sha: SHA });
    expect(askForReread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ organisation: ORGANISATION }), BOARD, subject);
    expect(rereadWhenQuiet).not.toHaveBeenCalled();
    await after.mock.calls[0][0]();
    expect(rereadWhenQuiet).toHaveBeenCalledExactlyOnceWith(expect.anything(), BOARD, subject);
  });

  it("gives an unknown board, one without a secret, a wrong signature and another board's secret one answer, and keeps nothing", async () => {
    const wrong = signature("wrong", checkRun);
    const answers = [
      await deliver({ signed: wrong }),
      await deliver({ signed: signature("other", checkRun) }),
      await deliver({ board: "0000000000000000000000ff", signed: wrong }),
      await deliver({ board: "no-such-id", signed: wrong }),
      await deliver({ board: BARE_BOARD, signed: signature("", checkRun) }),
      await deliver({ signed: null }),
      await deliver({ signed: wrong, body: "not json" }),
    ];
    for (const answer of answers) expect(answer).toEqual({ status: 401, body: { error: "Invalid signature" } });
    nothingHappened();
  });

  it("does not read a session or a token, only the signature", async () => {
    const answer = await deliver({ signed: null, headers: { cookie: "__Host-bp_session=cps_x", authorization: "Bearer cp_x" } });
    expect(answer.status).toBe(401);
    expect(findById).not.toHaveBeenCalled();
  });

  it("refuses a body over the limit while reading it, whatever length it claims, and looks nothing up", async () => {
    let pulled = 0;
    const endless = new ReadableStream({
      pull(controller) {
        pulled += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const sent = await deliver({ body: endless, signed: signature("right", "x") });
    expect(sent.status).toBe(413);
    expect(pulled).toBeLessThan(MAX_DELIVERY_BYTES + 256 * 1024);
    expect(findById).not.toHaveBeenCalled();
  });

  it("takes a body larger than the limit of every other route", async () => {
    const body = JSON.stringify({ ...JSON.parse(checkRun), padding: "x".repeat(200 * 1024) });
    expect((await deliver({ body })).status).toBe(202);
  });

  it("answers 503 for a suspended organisation and 404 where there is none, before reading anything", async () => {
    organisationOfRequest.mockResolvedValueOnce({ kind: "suspended", organisation: ORGANISATION });
    expect(await deliver()).toEqual({ status: 503, body: { suspended: true } });
    for (const kind of ["platform", "none"]) {
      organisationOfRequest.mockResolvedValueOnce({ kind });
      expect((await deliver()).status).toBe(404);
    }
    expect(findById).not.toHaveBeenCalled();
  });

  it("answers 503 while the database is down", async () => {
    connectDB.mockRejectedValueOnce(new DatabaseUnavailableError("down"));
    expect((await deliver()).status).toBe(503);
  });

  it("counts signed deliveries against the organisation's requests", async () => {
    requestLimitRefusal.mockResolvedValueOnce(Response.json({ error: "slow down" }, { status: 429 }));
    expect((await deliver()).status).toBe(429);
    expect(requestLimitRefusal.mock.calls[0]).toEqual([ORGANISATION, { id: `github-webhook:${BOARD}`, interactiveAdmin: false }]);
    expect(updateOne).not.toHaveBeenCalled();

    await deliver({ board: BOARD.toUpperCase() });
    expect(requestLimitRefusal.mock.calls[1]).toEqual(requestLimitRefusal.mock.calls[0]);
  });

  it("says what it did with a delivery it has nothing to ask about", async () => {
    expect(await deliver({ event: "ping", body: "{}" })).toEqual({ status: 200, body: { result: "ping" } });
    expect(await deliver({ event: "push" })).toEqual({ status: 200, body: { result: "ignored_event" } });
    concernsBoard.mockResolvedValueOnce(false);
    expect(await deliver()).toEqual({ status: 200, body: { result: "other_repository" } });
    expect(recorded()).toEqual(["ping", "ignored_event", "other_repository"]);
    expect(askForReread).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  });

  it("refuses a signed body that is not JSON", async () => {
    expect((await deliver({ body: "nope" })).status).toBe(400);
  });

  it("drops a delivery whose secret was replaced while it was on its way", async () => {
    updateOne.mockResolvedValueOnce({ matchedCount: 0 });
    expect((await deliver()).status).toBe(401);
    expect(askForReread).not.toHaveBeenCalled();
  });
});
