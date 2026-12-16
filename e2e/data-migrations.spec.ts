import { test, expect, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { E2E_MONGODB_URI, PROJECT_ID, PROJECT_KEY, seed } from "./seed";
import { signIn } from "./session";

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

async function saveRepository(page: Page, url: string) {
  const field = page.getByLabel("Repository URL");
  await field.fill(url);
  await expect(field).toHaveValue(url);
  const saved = page.waitForResponse((r) => r.url().endsWith(`/api/projects/${PROJECT_KEY}`) && r.request().method() === "PUT");
  await page.getByRole("button", { name: "Save changes" }).click();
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

test("a failed migration is recorded and not run again by the same build", async () => {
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
  await expect(runMigrations("before", [broken], { build: "e2e" })).rejects.toThrow("failed in this build");

  expect(runs).toBe(1);
  expect(await migrationRows()).toEqual([
    expect.objectContaining({ _id: "9002-e2e-broken", state: "failed", build: "e2e", error: "Error: e2e: broken on purpose" }),
  ]);
});

test("0001 lists a project's repository once, and Integrations keeps the entry it made", async ({ page }) => {
  const db = await database();
  await db
    .collection("projects")
    .updateOne({ _id: PROJECT_ID }, { $set: { repositoryUrl: "https://github.com/acme/legacy" }, $unset: { repositories: "" } });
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
