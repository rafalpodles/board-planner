import { describe, it, expect, vi } from "vitest";
import "@/models/all";
import { SCOPED_MODELS, type ScopedDb } from "./db-scope";
import { scopedModelNames } from "./organisation-migration";
import { Organisation } from "@/models/organisation";
import { exportedRows, NOT_EXPORTED } from "./organisation-life-cycle";

describe("an organisation's export and delete cover every model it has (BP-893)", () => {
  it("can reach every scoped model through the scoped db, so delete and export miss none", () => {
    expect(scopedModelNames().filter((name) => !Object.hasOwn(SCOPED_MODELS, name))).toEqual([]);
  });

  it("leaves out of the export only real models, each with a reason", () => {
    for (const [name, reason] of Object.entries(NOT_EXPORTED)) {
      expect(scopedModelNames(), name).toContain(name);
      expect(reason.length, name).toBeGreaterThan(0);
    }
  });
});

describe("what an export row keeps (BP-893)", () => {
  it("drops passwords, token hashes and every stored secret, nested ones included, and keeps the rest", async () => {
    const { exportableRow } = await import("./organisation-life-cycle");
    const project = exportableRow("Project", {
      name: "Rockets",
      githubToken: "enc:v3:k:aaa",
      githubWebhook: { secret: "enc:v3:k:fff", pausedUntil: null },
      webhooks: [{ name: "zapier", url: "https://hooks.zapier.com/hooks/catch/123/secret-token/" }],
      notificationChannels: [{ name: "Releases", webhookUrl: "enc:v3:k:bbb" }],
      pm: { mcpServers: [{ name: "tracker", authToken: "enc:v3:k:ccc", oauth: { clientId: "id", accessToken: "enc:v3:k:ddd" } }] },
    });
    const user = exportableRow("User", { username: "boss", password: "$2b$...", notifications: { chat: { kind: "slack", webhookUrl: "enc:v3:k:eee" } } });
    const task = exportableRow("Task", { title: "a", hold: { client: "Claude Code", sessionHash: "beef", credentialHash: "cafe" }, holdTakenBack: { told: true, sessionHash: "beef", credentialHash: "cafe" } });
    expect(task).toEqual({ title: "a", hold: { client: "Claude Code" }, holdTakenBack: { told: true } });
    const token = exportableRow("ApiToken", { name: "ci", tokenHash: "f00", prefix: "cp_abc" });

    expect(JSON.stringify([project, user, token])).not.toMatch(/enc:v3|\$2b|f00|secret-token/);
    expect(project).toEqual({
      name: "Rockets",
      githubWebhook: { pausedUntil: null },
      webhooks: [{ name: "zapier" }],
      notificationChannels: [{ name: "Releases" }],
      pm: { mcpServers: [{ name: "tracker", oauth: { clientId: "id" } }] },
    });
    expect(user).toEqual({ username: "boss", notifications: { chat: { kind: "slack" } } });
    expect(token).toEqual({ name: "ci", prefix: "cp_abc" });
  });

  // BP-652: an organisation's own model keys are credentials like any other
  it("leaves out the organisation's own model keys, and keeps the rest of its settings", async () => {
    const { exportableRow } = await import("./organisation-life-cycle");

    const settings = exportableRow("Settings", {
      aiModel: "gpt-4o-mini",
      openrouterKey: "enc:v3:k:fff",
      openrouterKeyHint: "1234",
    });

    expect(JSON.stringify(settings)).not.toContain("enc:v3");
    expect(settings).toEqual({ aiModel: "gpt-4o-mini", openrouterKeyHint: "1234" });
  });
});

describe("how much an export holds at once", () => {
  it.each([["Skill", [1, 1, 1, 1]], ["Task", [500]]])("is a page of %s", async (name, pages) => {
    vi.spyOn(Organisation, "exists").mockResolvedValue({ _id: "o1" } as never);
    const rows = [1, 2, 3].map((_id) => ({ _id }));
    const asked: number[] = [];
    const find = (filter: { $and?: [unknown, { _id: { $gt: number } }] }) => {
      const after = filter.$and?.[1]._id.$gt ?? 0;
      const limit = (most: number) => {
        asked.push(most);
        return { lean: async () => rows.filter(({ _id }) => _id > after).slice(0, most) };
      };
      return { select: () => ({ sort: () => ({ limit }) }) };
    };
    const sent: string[] = [];
    for await (const row of exportedRows({ organisation: "o1", [name]: { find } } as unknown as ScopedDb, name)) sent.push(row);
    expect([sent.length, asked]).toEqual([3, pages]);
  });
});

describe("the fields an export reads although the schema hides them (BP-893)", () => {
  it("leaves out a board's version, which only this server's own processes read (BP-1248)", async () => {
    const { hiddenPaths } = await import("./organisation-life-cycle");
    expect(hiddenPaths("Project")).not.toContain("+boardVersion");
  });

  it("reaches into subdocuments, so a task's decision, its patch and its attempts are not lost", async () => {
    const { hiddenPaths } = await import("./organisation-life-cycle");

    expect(hiddenPaths("Task")).toEqual(
      expect.arrayContaining(["+decision.files", "+decision.protectedFiles", "+decision.patch", "+decision.patchSha256", "+decision.attempts"])
    );
    expect(hiddenPaths("Worker")).toContain("+credentialHash");
    expect(hiddenPaths("Project")).toContain("+boardRules");
    // An agent session's hold: raw tasks are spread into many answers, and its keys belong in none (BP-1246)
    expect(hiddenPaths("Task")).toEqual(expect.arrayContaining(["+hold", "+hold.sessionHash", "+hold.credentialHash", "+holdTakenBack", "+holdTakenBack.sessionHash", "+holdTakenBack.credentialHash"]));
  });
});
