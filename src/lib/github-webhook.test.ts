import crypto from "crypto";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Types } from "mongoose";

vi.mock("@/lib/encryption", () => ({
  decryptSecret: (value: string) => {
    if (!value.startsWith("sealed:")) throw new Error("unreadable");
    return value.slice("sealed:".length);
  },
}));

const { newWebhookSecret, parseDelivery, presentedSignature, readDelivery, recordDelivery, recordDeliveryResult, secretThatSigned } =
  await import("./github-webhook");

const BOARD = "0000000000000000000000c3";
const SHA = "a".repeat(40);
const repository = { html_url: "https://github.com/Owner/Board" };
const bytes = (text: string) => new TextEncoder().encode(text);
const sign = (secret: string, body: string) => crypto.createHmac("sha256", secret).update(body).digest();

const projects = new Map<string, { githubWebhook?: { secret: string } | null }>();
const findById = vi.fn((id: Types.ObjectId) => ({ lean: async () => projects.get(String(id)) ?? null }));
const updateOne = vi.fn(async (..._args: unknown[]) => ({ matchedCount: 1 }));
const db = { organisation: new Types.ObjectId(), Project: { findById, updateOne } } as never;

beforeEach(() => {
  vi.clearAllMocks();
  projects.clear();
  projects.set(BOARD, { githubWebhook: { secret: "sealed:right" } });
});

describe("who signed a delivery (BP-1256)", () => {
  const body = '{"zen":"é"}';

  it("is the project whose secret makes the signature over the raw bytes", async () => {
    expect(await secretThatSigned(db, BOARD, sign("right", body), bytes(body))).toBe("sealed:right");
    expect(await secretThatSigned(db, BOARD, sign("right", body), bytes('{"zen": "é"}'))).toBeNull();
    expect(await secretThatSigned(db, BOARD, sign("other project's", body), bytes(body))).toBeNull();
  });

  it("is nobody for an unknown project, a malformed id, no secret or one that cannot be read, after the same comparison", async () => {
    const compare = vi.spyOn(crypto, "timingSafeEqual");
    vi.spyOn(console, "error").mockImplementation(() => {});
    projects.set("0000000000000000000000c4", { githubWebhook: null });
    projects.set("0000000000000000000000c5", { githubWebhook: { secret: "garbled" } });
    projects.set("0000000000000000000000c6", { githubWebhook: { secret: "" } });

    const asked = ["0000000000000000000000ff", "TEST", "0000000000000000000000c4", "0000000000000000000000c5", "0000000000000000000000c6"];
    for (const id of asked) {
      expect(await secretThatSigned(db, id, sign("", body), bytes(body)), id).toBeNull();
    }
    expect(compare).toHaveBeenCalledTimes(asked.length);
    compare.mockRestore();
  });

  it("reports a secret it cannot read once, however often a stranger asks", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    logged.mockClear();
    projects.set("0000000000000000000000c7", { githubWebhook: { secret: "garbled too" } });
    for (let i = 0; i < 3; i++) await secretThatSigned(db, "0000000000000000000000c7", sign("", body), bytes(body));
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("reads only a whole sha256 signature from the header", () => {
    const hex = "0f".repeat(32);
    const header = (value?: string) => presentedSignature(new Request("https://x", { headers: value === undefined ? {} : { "x-hub-signature-256": value } }));
    expect(header(`sha256=${hex}`)).toEqual(Buffer.from(hex, "hex"));
    for (const bad of [undefined, "", hex, `sha1=${hex}`, `sha256=${hex}00`, `sha256=${hex.slice(2)}`, `sha256=${"zz".repeat(32)}`]) {
      expect(header(bad), String(bad)).toBeNull();
    }
  });

  it("makes a new secret of 32 random bytes each time", () => {
    expect(newWebhookSecret()).toMatch(/^[0-9a-f]{64}$/);
    expect(newWebhookSecret()).not.toBe(newWebhookSecret());
  });
});

describe("what a delivery is about (BP-1256)", () => {
  const pull = { number: 7, head: { sha: SHA }, state: "closed", merged: true };

  it("is a pull request and its commit, for the changes a board shows", () => {
    for (const action of ["opened", "edited", "closed", "reopened", "synchronize", "ready_for_review", "converted_to_draft"]) {
      expect(readDelivery("pull_request", { action, repository, pull_request: pull })).toEqual({
        repository: "https://github.com/owner/board", sha: SHA, pulls: [7], mentioned: [],
      });
    }
    expect(readDelivery("pull_request", { action: "labeled", repository, pull_request: pull })).toBe("ignored_event");
  });

  it("is the commit of a check run, a check suite or a status, with the pull requests it names", () => {
    const check = { head_sha: SHA, conclusion: "success", pull_requests: [{ number: 7 }, { number: 7 }, { number: -1 }, { number: "8" }, null] };
    const expected = { repository: "https://github.com/owner/board", sha: SHA, pulls: [], mentioned: [7] };
    expect(readDelivery("check_run", { repository, check_run: check })).toEqual(expected);
    expect(readDelivery("check_suite", { repository, check_suite: check })).toEqual(expected);
    expect(readDelivery("status", { repository, sha: SHA, state: "success" })).toEqual({ ...expected, mentioned: [] });
  });

  it("is nothing for a ping, another event or a payload without a commit or a repository", () => {
    expect(readDelivery("ping", {})).toBe("ping");
    expect(readDelivery("push", { repository, after: SHA })).toBe("ignored_event");
    expect(readDelivery("status", { repository, sha: "main" })).toBe("ignored_event");
    expect(readDelivery("status", { repository, sha: { $ne: null } })).toBe("ignored_event");
    expect(readDelivery("status", { sha: SHA })).toBe("ignored_event");
    for (const html_url of ["", "javascript:alert(1)", "https://github.com/owner", `https://github.com/o/${"r".repeat(400)}`, 7]) {
      expect(readDelivery("status", { sha: SHA, repository: { html_url } }), String(html_url)).toBe("ignored_event");
    }
    expect(readDelivery("pull_request", { action: "opened", repository, pull_request: null })).toBe("ignored_event");
  });

  it("is found in moments however long a string the repository's address is", () => {
    const html_url = `https://github.com/o/r${"/".repeat(900_000)}x`;
    const started = performance.now();
    expect(readDelivery("status", { sha: SHA, repository: { html_url } })).toBe("ignored_event");
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("is read from JSON, or from the form GitHub sends by default", () => {
    const json = JSON.stringify({ a: "b&c" });
    expect(parseDelivery(bytes(json), "application/json")).toEqual({ a: "b&c" });
    expect(parseDelivery(bytes(new URLSearchParams({ payload: json }).toString()), "application/x-www-form-urlencoded")).toEqual({ a: "b&c" });
    for (const bad of ["", "null", "[]", "{", "7"]) expect(parseDelivery(bytes(bad), "application/json"), bad).toBeNull();
    expect(parseDelivery(bytes(json), "application/x-www-form-urlencoded")).toBeNull();
  });
});

describe("the last delivery (BP-1256)", () => {
  it("is kept only while the secret that signed it is the project's, and edits no project", async () => {
    updateOne.mockResolvedValueOnce({ matchedCount: 0 });
    expect(await recordDelivery(db, BOARD, "sealed:old", { event: "ping", result: "ping" })).toBe(false);
    expect(await recordDelivery(db, BOARD, "sealed:right", { event: "e".repeat(90), result: "reading", repository: "https://github.com/o/r", sha: SHA })).toBe(true);

    const [filter, update, options] = updateOne.mock.calls[1] as unknown as [object, { $set: Record<string, { event: string }> }, object];
    expect(filter).toEqual({ _id: BOARD, "githubWebhook.secret": "sealed:right" });
    expect(update.$set["githubWebhook.lastDelivery"]).toEqual({
      result: "reading", at: expect.any(Date), event: "e".repeat(50), detail: "", repository: "https://github.com/o/r", sha: SHA,
    });
    expect(options).toEqual({ timestamps: false });
  });

  it("gets a result only while it is about the commit that was read", async () => {
    await recordDeliveryResult(db, new Types.ObjectId(BOARD), { repository: "https://github.com/o/r", sha: SHA }, "failed", "x".repeat(500));
    expect(updateOne).toHaveBeenCalledExactlyOnceWith(
      { _id: new Types.ObjectId(BOARD), "githubWebhook.lastDelivery.repository": "https://github.com/o/r", "githubWebhook.lastDelivery.sha": SHA },
      { $set: { "githubWebhook.lastDelivery.result": "failed", "githubWebhook.lastDelivery.detail": "x".repeat(200) } },
      { timestamps: false }
    );
  });
});
