import { test, expect, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { Readable } from "node:stream";
import { E2E_MONGODB_URI, MEMBER_ID, PROJECT_ID, PROJECT_KEY, SIBLING_TASK_ID, SIBLING_TASK_NUMBER, DECOY_TASK_ID, seed } from "./seed";
import { signIn } from "./session";
import { DEFAULT_ORGANISATION_ID } from "../src/lib/organisation-field";
import { legacyFieldSeeds } from "../src/lib/legacy-fields";

/**
 * BP-1189. A data migration runs itself at boot, once per database, and says so in a `migrations`
 * row. The server under test booted before `seed()` emptied the database, so each test runs the
 * runner the boot runs, against the same mongo:4.4, the way agents-catalog re-runs the seeder.
 */

const SETTINGS = `/projects/${PROJECT_KEY}/settings?section=integrations`;

async function database() {
  process.env.MONGODB_URI = E2E_MONGODB_URI;
  const { connectDB } = await import("@/lib/db");
  await connectDB();
  return mongoose.connection.db!;
}

async function migrationRows() {
  return (await database()).collection("migrations").find({}).toArray();
}

async function storedRepositories(): Promise<{ id: string; url: string }[]> {
  const project = await (await database()).collection("projects").findOne({ _id: PROJECT_ID });
  return ((project?.repositories ?? []) as { _id: unknown; url: string }[]).map((r) => ({ id: String(r._id), url: r.url }));
}

async function runAll() {
  await database();
  const { runMigrations } = await import("@/lib/migrations");
  const { MIGRATIONS } = await import("@/migrations");
  return runMigrations("after", MIGRATIONS, { build: "e2e" });
}

async function counts(id: string) {
  const outcomes = await runAll();
  const outcome = outcomes.find((entry) => entry.id === id);
  expect(outcome?.outcome).toBe("applied");
  return outcome!.report!.counts;
}

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);

async function uploadedBeforeBoardsWereRecorded(): Promise<string> {
  const stream = new mongoose.mongo.GridFSBucket(await database(), { bucketName: "uploads" }).openUploadStream("old.png", {
    metadata: { contentType: "image/png", organisation: DEFAULT_ORGANISATION_ID },
  });
  await new Promise<void>((resolve, reject) => Readable.from(TINY_PNG).pipe(stream).on("finish", resolve).on("error", reject));
  return String(stream.id);
}

async function saveRepository(page: Page, url: string) {
  const field = page.getByLabel("Repository URL");
  await field.fill(url);
  await expect(field).toHaveValue(url);
  const saved = page.waitForResponse((r) => r.url().endsWith(`/api/projects/${PROJECT_KEY}`) && r.request().method() === "PUT");
  await page.getByRole("button", { name: "Save Changes" }).click();
  expect((await saved).status()).toBe(200);
}

test.beforeEach(seed);
test.afterAll(() => mongoose.disconnect());

test("two instances starting together run a migration once, and the second waits for it", async () => {
  await database();
  const { runMigrations } = await import("@/lib/migrations");
  let runs = 0;
  const slow = {
    id: "9001-e2e-slow",
    phase: "before" as const,
    async up() {
      runs += 1;
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { touched: 1 };
    },
  };
  const options = { build: "e2e", pollMs: 50 };

  const [first, second] = await Promise.all([
    runMigrations("before", [slow], options),
    runMigrations("before", [slow], options),
  ]);

  expect(runs).toBe(1);
  expect([first[0].outcome, second[0].outcome].sort()).toEqual(["already", "applied"]);
  const rows = await migrationRows();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ _id: "9001-e2e-slow", state: "applied", build: "e2e", report: { organisations: 1, counts: { touched: 1 } } });
});

test("a failed migration is recorded and not run again by the same deploy", async () => {
  await database();
  const { runMigrations } = await import("@/lib/migrations");
  let runs = 0;
  const broken = {
    id: "9002-e2e-broken",
    phase: "before" as const,
    async up(): Promise<Record<string, number>> {
      runs += 1;
      throw new Error("e2e: broken on purpose");
    },
  };

  await expect(runMigrations("before", [broken], { build: "e2e" })).rejects.toThrow("Migration 9002-e2e-broken failed");
  await expect(runMigrations("before", [broken], { build: "e2e" })).rejects.toThrow("failed in this deploy");

  expect(runs).toBe(1);
  expect(await migrationRows()).toEqual([
    expect.objectContaining({ _id: "9002-e2e-broken", state: "failed", build: "e2e", error: "Error: e2e: broken on purpose" }),
  ]);
});

test("0001 lists a project's repository once, and Integrations keeps the entry it made", async ({ page }) => {
  const db = await database();
  await db
    .collection("projects")
    .updateOne({ _id: PROJECT_ID }, { $set: { repositoryUrl: "https://github.com/acme/legacy", repositories: [] } });
  const { runMigrations } = await import("@/lib/migrations");
  const { MIGRATIONS } = await import("@/migrations");

  const [outcome] = await runMigrations("after", MIGRATIONS, { build: "e2e" });
  expect(outcome).toMatchObject({ id: "0001-project-repositories", outcome: "applied" });
  expect(outcome.report?.counts.filled).toBe(1);
  const [migrated] = await storedRepositories();
  expect(migrated).toMatchObject({ url: "https://github.com/acme/legacy" });
  expect(migrated.id).toMatch(/^[0-9a-f]{24}$/);

  const [again] = await runMigrations("after", MIGRATIONS, { build: "e2e" });
  expect(again.outcome).toBe("already");
  expect(await storedRepositories()).toEqual([migrated]);

  await signIn(page);
  await page.goto(SETTINGS);
  await expect(page.getByLabel("Repository URL")).toHaveValue("https://github.com/acme/legacy");
  await saveRepository(page, "https://github.com/acme/renamed");
  expect(await storedRepositories()).toEqual([{ id: migrated.id, url: "https://github.com/acme/renamed" }]);
});

test("0002 carries a legacy difficulty into the Difficulty field, and leaves one a person cleared before history flagged project fields", async ({ page }) => {
  const db = await database();
  const difficulty = { ...legacyFieldSeeds({})[1], _id: new mongoose.Types.ObjectId() };
  await db.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { customFields: [difficulty] } });
  await db.collection("tasks").updateOne({ _id: SIBLING_TASK_ID }, { $set: { difficulty: "L", customFieldValues: {} } });
  await db.collection("tasks").updateOne({ _id: DECOY_TASK_ID }, { $set: { difficulty: "M", customFieldValues: {} } });
  await db.collection("activitylogs").insertOne({
    organisation: DEFAULT_ORGANISATION_ID,
    project: PROJECT_ID,
    task: DECOY_TASK_ID,
    user: MEMBER_ID,
    action: "updated",
    field: "Difficulty",
    oldValue: "M",
    newValue: "",
    createdAt: new Date("2026-09-01T10:00:00Z"),
  });

  expect(await counts("0002-legacy-fields")).toMatchObject({ filledTasks: 1, filledValues: 1, editedInHistory: 1 });
  expect((await db.collection("tasks").findOne({ _id: SIBLING_TASK_ID }))?.customFieldValues).toEqual({ [String(difficulty._id)]: "L" });
  expect((await db.collection("tasks").findOne({ _id: DECOY_TASK_ID }))?.customFieldValues).toEqual({});

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await expect(page.getByRole("combobox", { name: "Difficulty" }).first()).toContainText("L");
});

test("0003 fills repositoryUrl from a legacy githubRepo and leaves the legacy column", async () => {
  const db = await database();
  await db
    .collection("projects")
    .updateOne({ _id: PROJECT_ID }, { $set: { repositoryUrl: "", repositories: [], githubRepo: "acme/legacy" } });

  expect(await counts("0003-repository-url")).toMatchObject({ filled: 1 });
  const project = await db.collection("projects").findOne({ _id: PROJECT_ID });
  expect(project).toMatchObject({ repositoryUrl: expect.stringMatching(/^https:\/\/[^/]+\/acme\/legacy$/), githubRepo: "acme/legacy" });
});

test("0004 gives an old upload the board that references it, after which its board can read it", async ({ page }) => {
  const fileId = await uploadedBeforeBoardsWereRecorded();
  const nobodys = await uploadedBeforeBoardsWereRecorded();
  await (await database())
    .collection("tasks")
    .updateOne({ _id: SIBLING_TASK_ID }, { $set: { description: `![plan](/api/uploads/${fileId})` } });
  await signIn(page);
  expect((await page.request.get(`/api/uploads/${fileId}`)).status()).toBe(404);

  expect(await counts("0004-upload-projects")).toMatchObject({ stamped: 1, unreferenced: 1, ambiguous: 0 });
  const files = (await database()).collection("uploads.files");
  expect((await files.findOne({ _id: new mongoose.Types.ObjectId(fileId) }))?.metadata.project).toBe(String(PROJECT_ID));
  expect((await files.findOne({ _id: new mongoose.Types.ObjectId(nobodys) }))?.metadata.project).toBeUndefined();
  expect((await page.request.get(`/api/uploads/${fileId}`)).status()).toBe(200);
});

test("0005 unassigns a task from an account that is gone, and leaves a living assignee", async ({ page }) => {
  const gone = new mongoose.Types.ObjectId();
  const db = await database();
  await db.collection("tasks").updateOne({ _id: SIBLING_TASK_ID }, { $set: { assignee: gone, watchers: [gone, MEMBER_ID] } });
  await db.collection("tasks").updateOne({ _id: DECOY_TASK_ID }, { $set: { assignee: MEMBER_ID } });

  const report = await counts("0005-orphan-user-references");
  expect(report.erasedIds).toBeGreaterThanOrEqual(1);
  expect(report.taskAssignee).toBeGreaterThanOrEqual(1);
  expect(await db.collection("tasks").findOne({ _id: SIBLING_TASK_ID })).toMatchObject({ assignee: null, watchers: [MEMBER_ID] });
  expect(String((await db.collection("tasks").findOne({ _id: DECOY_TASK_ID }))?.assignee)).toBe(String(MEMBER_ID));

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await expect(page.getByRole("combobox", { name: "Assignee" }).first()).toContainText("Unassigned");
});

test("0006 moves a board that never connected to the renamed host, and leaves a connected one on the host it stored", async ({ page }) => {
  const db = await database();
  const projects = db.collection("projects");
  const connected = { codaHost: "https://coda.io", codaToken: "sealed", codaDocId: "doc-1", codaTableId: "table-1" };
  await projects.updateOne({ _id: PROJECT_ID }, { $set: { codaHost: "https://coda.io", codaToken: "", codaDocId: "", codaTableId: "" } });
  const board = await projects.findOne({ _id: PROJECT_ID });
  const other = new mongoose.Types.ObjectId();
  await projects.insertOne({ ...board, _id: other, key: "CDA", ...connected });

  expect(await counts("0006-superhuman-docs-host")).toEqual({ moved: 1, connectedKept: 1 });
  expect(await projects.findOne({ _id: other })).toMatchObject(connected);

  await signIn(page);
  const stored = await (await page.request.get(`/api/projects/${PROJECT_KEY}`)).json();
  expect(stored.codaHost).toBe("https://docs.superhuman.com");
});
