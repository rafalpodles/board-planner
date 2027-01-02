import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { RUN_ORGANISATIONS_SERVER } from "../playwright.config";
import { E2E_MONGODB_URI } from "./seed";
import {
  ACME,
  GLOBEX,
  ORGANISATIONS_API,
  SHARED_KEY,
  asOrganisation,
  bearer,
  originOf,
  seedOrganisationWork,
  seedTwoOrganisations,
  signInOn,
  signInWithToken,
} from "./organisations";
import { e2eRoute } from "./dev-only";

test.skip(!RUN_ORGANISATIONS_SERVER, "needs the ORGANISATION_DOMAIN server — set E2E_ORGANISATIONS_SERVER=1");

const id = (hex: string) => new mongoose.Types.ObjectId(hex);

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);

const ALICE_ACME = id("e2e0000000000000000ac1a1");
const BOB_ACME = id("e2e0000000000000000ac1a2");
const ALICE_GLOBEX = id("e2e0000000000000000ab1a1");
const MEMBER_GLOBEX = { _id: id("e2e0000000000000000ab1a2"), username: "globexmember", session: "cps_e2eab1a2deadbeefdeadbeefdeadbeef" };
const LONG_AGO = new Date("2025-03-04T05:06:07.000Z");
const NEW_KEY = "ROCK";

async function withDb<T>(work: (db: mongoose.mongo.Db) => Promise<T>): Promise<T> {
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    return await work(mongoose.connection.db!);
  } finally {
    await mongoose.disconnect();
  }
}

const person = (organisation: mongoose.Types.ObjectId, _id: mongoose.Types.ObjectId, username: string, fullName: string) => ({
  _id,
  organisation,
  username,
  password: bcrypt.hashSync(`${username}-password-1`, 4),
  fullName,
  email: `${username}@${organisation.toHexString()}.example`,
  emailNotifications: true,
  collapseEmptyColumns: false,
  kind: "human",
  role: "member",
  createdAt: LONG_AGO,
  updatedAt: LONG_AGO,
});

// alice has an account on both sides, bob only where the board comes from; bob is assigned, watches and comments
async function seedImportWork(upload: () => Promise<string>) {
  const picture = await upload();
  await withDb(async (db) => {
    await db.collection("users").insertMany([
      person(ACME.organisation, ALICE_ACME, "alice", "Alice at Acme"),
      person(ACME.organisation, BOB_ACME, "bob", "Bob Builder"),
      person(GLOBEX.organisation, ALICE_GLOBEX, "alice", "Alice at Globex"),
      person(GLOBEX.organisation, MEMBER_GLOBEX._id, MEMBER_GLOBEX.username, "Globex member"),
    ]);
    await db.collection("sessions").insertOne({
      organisation: GLOBEX.organisation,
      tokenHash: crypto.createHash("sha256").update(MEMBER_GLOBEX.session).digest("hex"),
      user: MEMBER_GLOBEX._id,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      absoluteExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      lastUsedAt: new Date(),
      userAgent: "",
      ip: "",
      createdAt: new Date(),
    });
    const base = { organisation: ACME.organisation, createdAt: LONG_AGO, updatedAt: LONG_AGO };
    await db.collection("grants").insertMany([
      { ...base, subject: ALICE_ACME, relation: "member", objectType: "project", object: ACME.projectId, source: "manual" },
      { ...base, subject: BOB_ACME, relation: "member", objectType: "project", object: ACME.projectId, source: "manual" },
    ]);
    const first = (await db.collection("tasks").findOne({ project: ACME.projectId, taskNumber: 1001 }))!;
    await db.collection("tasks").updateOne(
      { _id: first._id },
      { $set: { assignee: BOB_ACME, watchers: [ALICE_ACME, BOB_ACME], description: `acme description ${picture}`, createdAt: LONG_AGO, updatedAt: LONG_AGO } }
    );
    await db.collection("comments").insertOne({ ...base, task: first._id, author: BOB_ACME, body: "bob was here", reactions: [{ emoji: "👍", user: ALICE_ACME }] });
    // createdBy of the template board is the default organisation's admin, a stranger to Acme's export
    await db.collection("projects").updateOne(
      { _id: ACME.projectId },
      { $set: { createdBy: ACME.adminId, webhooks: [{ name: "receiver", url: "https://hooks.example/acme-1012", events: [] }] } }
    );
  });
}

test.beforeEach(async ({ request }) => {
  await seedTwoOrganisations();
  await seedOrganisationWork();
  await seedImportWork(async () => {
    const response = await request.post(`${ORGANISATIONS_API}/api/uploads`, {
      headers: { ...asOrganisation(ACME), ...bearer(ACME) },
      multipart: { file: { name: "rocket.png", mimeType: "image/png", buffer: TINY_PNG }, projectId: String(ACME.projectId) },
    });
    expect(response.status(), await response.text()).toBe(200);
    return (await response.json()).markdown as string;
  });
  for (const who of [ACME, GLOBEX]) expect((await request.post(e2eRoute("/api/e2e/organisation-cache", ORGANISATIONS_API), { headers: asOrganisation(who) })).status()).toBe(204);
});

test.afterEach(async ({ request }) => {
  for (const who of [ACME, GLOBEX]) await request.post(e2eRoute("/api/e2e/organisation-cache", ORGANISATIONS_API), { headers: asOrganisation(who) });
});

async function exportFromAcme(page: Page): Promise<Buffer> {
  await signInOn(page.context(), ACME);
  await page.goto(`${originOf(ACME)}/projects/${SHARED_KEY}/settings?section=general`);
  const button = page.getByRole("button", { name: "Download the Project Export" });
  await button.scrollIntoViewIfNeeded();
  const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
  return readFileSync((await download.path())!);
}

async function chooseFile(page: Page, file: Buffer) {
  const preview = page.waitForResponse((response) => response.url().endsWith("/api/projects/import") && response.request().method() === "POST");
  await page.getByTestId("project-import-file").setInputFiles({ name: "same-export.ndjson.gz", mimeType: "application/gzip", buffer: file });
  expect((await preview).status()).toBe(200);
  await expect(page.getByTestId("project-import-preview")).toBeVisible();
}

const notificationsOf = (organisation: mongoose.Types.ObjectId) => withDb((db) => db.collection("notifications").countDocuments({ organisation }));

test.describe("importing a project export (BP-1012)", () => {
  test("an admin brings another organisation's board in through the page: under a key of their own, with its history, files and people", async ({ page }) => {
    const file = await exportFromAcme(page);
    const before = await notificationsOf(GLOBEX.organisation);

    await signInOn(page.context(), GLOBEX);
    await page.goto(`${originOf(GLOBEX)}/projects`);
    await page.getByRole("link", { name: "Import" }).click();
    await expect(page.getByRole("heading", { name: "Import a Project" })).toBeVisible();
    await chooseFile(page, file);

    const preview = page.getByTestId("project-import-preview");
    await expect(preview.getByText(`${SHARED_KEY} is already a board here; choose another key.`)).toBeVisible();
    await expect(page.getByLabel("Account for Alice at Acme (alice)")).toHaveValue(String(ALICE_GLOBEX));
    await expect(page.getByLabel("Account for Bob Builder (bob)")).toHaveValue("placeholder");
    await expect(preview.getByText(/keeps their name only, with no access/)).toBeVisible();
    await expect(preview.getByText(/Member on the new board/)).toBeVisible();
    await expect(page.getByLabel("Account for acme boss (boss)")).toHaveValue(String(GLOBEX.adminId));
    await expect(preview.getByText("1 webhook", { exact: true })).toBeVisible();
    await page.screenshot({ path: "e2e/.artifacts/bp1012-project-import-desktop.png", fullPage: true });

    // The key the board already has here is refused on the server too, and nothing is written
    const refused = page.waitForResponse((response) => response.url().endsWith("/api/projects/import?dryRun=0"));
    await page.getByTestId("project-import-run").click();
    expect((await refused).status()).toBe(409);
    await expect(page.getByTestId("project-import-error")).toContainText(`${SHARED_KEY} is already used`);
    expect(await withDb((db) => db.collection("projects").countDocuments({ organisation: GLOBEX.organisation }))).toBe(1);

    await page.getByLabel("Key").fill(NEW_KEY.toLowerCase());
    await expect(page.getByLabel("Key")).toHaveValue(NEW_KEY);
    const created = page.waitForResponse((response) => response.url().endsWith("/api/projects/import?dryRun=0"));
    await page.getByTestId("project-import-run").click();
    expect((await created).status()).toBe(201);
    await expect(page.getByTestId("project-import-done")).toContainText("with 1 placeholder account");
    await expect(page.locator(`aside a[href="/projects/${NEW_KEY}"]`)).toBeVisible();

    const imported = await withDb(async (db) => {
      const project = (await db.collection("projects").findOne({ organisation: GLOBEX.organisation, key: NEW_KEY }))!;
      const tasks = await db.collection("tasks").find({ project: project._id }).sort({ taskNumber: 1 }).toArray();
      const taskIds = tasks.map((task) => task._id);
      const bob = (await db.collection("users").findOne({ organisation: GLOBEX.organisation, username: "bob" }))!;
      const files = await db.collection("uploads.files").find({ "metadata.project": project._id }).toArray();
      return {
        project,
        tasks,
        bob,
        files,
        chunks: await db.collection("uploads.chunks").countDocuments({ files_id: { $in: files.map((f) => f._id) } }),
        comments: await db.collection("comments").find({ task: { $in: taskIds } }).toArray(),
        history: await db.collection("activitylogs").find({ task: { $in: taskIds } }).toArray(),
        sprints: await db.collection("sprints").find({ project: project._id }).toArray(),
        grants: await db.collection("grants").find({ object: project._id }).toArray(),
        audit: await db.collection("projectauditlogs").find({ project: project._id }).toArray(),
        source: await db.collection("tasks").countDocuments({ project: ACME.projectId }),
      };
    });

    expect(String(imported.project.organisation)).toBe(GLOBEX.organisation.toHexString());
    expect(imported.project.name).toBe(ACME.projectName);
    expect(imported.project.webhooks).toEqual([]);
    expect(imported.project._id.equals(ACME.projectId)).toBe(false);
    expect(imported.tasks.map((task) => [task.taskNumber, task.title])).toEqual([
      [1001, "acme first"],
      [1002, "acme second"],
    ]);
    const [first, second] = imported.tasks;
    expect(first.createdAt).toEqual(LONG_AGO);
    expect(first.assignee).toBeNull();
    expect(first.watchers.map(String)).toEqual([String(ALICE_GLOBEX)]);
    expect(first.checklist.map(({ text, done }: { text: string; done: boolean }) => ({ text, done }))).toEqual([{ text: "acme criterion", done: false }]);
    expect(String(second.relations[0].task)).toBe(String(first._id));

    // bob keeps his name on what he wrote through an account that cannot sign in or be assigned
    expect(imported.bob.deactivatedAt).toBeTruthy();
    expect(imported.bob.fullName).toBe("Bob Builder");
    const bobsComment = imported.comments.find((comment) => comment.body === "bob was here")!;
    expect(String(bobsComment.author)).toBe(String(imported.bob._id));
    expect(String(bobsComment.reactions[0].user)).toBe(String(ALICE_GLOBEX));
    expect(bobsComment.createdAt).toEqual(LONG_AGO);
    expect(imported.comments).toHaveLength(3);
    expect(imported.history).toHaveLength(3);
    expect(imported.sprints.map((sprint) => sprint.name)).toEqual(["acme sprint"]);

    expect(imported.files).toHaveLength(1);
    expect(String(imported.files[0].metadata.organisation)).toBe(GLOBEX.organisation.toHexString());
    expect(imported.chunks).toBeGreaterThan(0);
    expect(first.description).toBe(`acme description ![rocket.png](/api/uploads/${imported.files[0]._id.toHexString()})`);

    expect(imported.grants.map((grant) => [String(grant.subject), grant.relation]).sort()).toEqual(
      [
        [String(GLOBEX.adminId), "owner"],
        [String(ALICE_GLOBEX), "member"],
      ].sort()
    );
    expect(imported.audit.map((row) => row.action)).toEqual(expect.arrayContaining(["settings_updated", "project_imported"]));
    expect(imported.audit.find((row) => row.action === "project_imported")!.lines).toContain("@alice was given Member");
    expect(imported.source).toBe(2);
    expect(await notificationsOf(GLOBEX.organisation)).toBe(before);

    // The board opens, and the picture its task names is served from this organisation
    await page.getByRole("link", { name: `Open ${NEW_KEY}` }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${NEW_KEY}`));
    await expect(page.getByText("acme first")).toBeVisible();
    const served = await page.evaluate((path) => fetch(path, { headers: { "x-e2e-direct": "1" } }).then((response) => response.status), `/api/uploads/${imported.files[0]._id.toHexString()}`);
    expect(served).toBe(200);
  });

  test("the preview fits a phone", async ({ page }) => {
    const file = await exportFromAcme(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await signInOn(page.context(), GLOBEX);
    await page.goto(`${originOf(GLOBEX)}/projects/import`);
    await chooseFile(page, file);
    const run = page.getByTestId("project-import-run");
    await run.scrollIntoViewIfNeeded();
    const box = (await run.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    const main = await page.locator("#main-content").evaluate((element) => [element.scrollWidth, element.clientWidth]);
    expect(main[0]).toBeLessThanOrEqual(main[1]);
    await page.screenshot({ path: "e2e/.artifacts/bp1012-project-import-phone.png", fullPage: true });
  });

  test("a member is offered no import, and an API token is refused before the file is read", async ({ page, request }) => {
    await signInWithToken(page.context(), GLOBEX, MEMBER_GLOBEX.session);
    await page.goto(`${originOf(GLOBEX)}/projects`);
    await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Import" })).toHaveCount(0);
    await page.goto(`${originOf(GLOBEX)}/projects/import`);
    await expect(page).toHaveURL(/\/projects$/);
    const member = await page.evaluate(() => fetch("/api/projects/import", { method: "POST", headers: { "x-e2e-direct": "1" }, body: "{}\n" }).then((response) => response.status));
    expect(member).toBe(403);

    const token = await request.post(`${ORGANISATIONS_API}/api/projects/import`, { headers: { ...asOrganisation(GLOBEX), ...bearer(GLOBEX) }, data: "{}\nnot gzip" });
    expect(token.status()).toBe(403);
    expect((await token.json()).error).toMatch(/Interactive session/);

    // The control: the admin's own session is answered, with what is wrong with the file
    await page.context().clearCookies();
    await signInOn(page.context(), GLOBEX);
    await page.goto(`${originOf(GLOBEX)}/projects/import`);
    const admin = await page.evaluate(() =>
      fetch("/api/projects/import", { method: "POST", headers: { "x-e2e-direct": "1" }, body: "{}\nnot gzip" }).then(async (response) => [response.status, (await response.json()).error])
    );
    expect(admin[0]).toBe(400);
    expect(admin[1]).toMatch(/gzip/);
  });
});
