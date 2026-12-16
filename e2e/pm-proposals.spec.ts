import { test, expect, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { E2E_MONGODB_URI, OWNER_ID, PROJECT_ID, PROJECT_KEY, seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1174. The PM agent may change the board's configuration only by proposing it: the change is
 * stored on its answer, nothing happens to the board, and the person in the chat applies it with a
 * click, held to their own role at that moment.
 *
 * Only the model is replaced (`e2e/openrouter-stub.mjs`), and what it "decides" travels inside the
 * message typed. Nothing here asserts on the reply's prose: the directive is on screen too.
 */

test.beforeEach(seed);

async function db() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  const handle = mongoose.connection.db;
  if (!handle) throw new Error("no database handle");
  return handle;
}

const columnIds = async () =>
  ((await (await db()).collection("projects").findOne({ _id: PROJECT_ID }))!.columns as { id: string }[]).map((c) => c.id);

async function askForColumn(page: Page, label: string) {
  await page.goto(`/projects/${PROJECT_KEY}/pm`);
  const box = page.getByRole("textbox", { name: /message/i });
  await expect(box).toBeVisible();
  const directive = { name: "propose_column_change", arguments: { action: "add", label, role: "review" } };
  await box.fill(`add a column <<${JSON.stringify(directive)}>>`);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  // The turn is over when its answer has been written whole, the "Done." the stub ends with
  await expect
    .poll(async () => (await (await db()).collection("pmmessages").findOne({ role: "assistant", content: "Done." })) !== null, {
      timeout: 30_000,
    })
    .toBe(true);
}

test("the owner applies a column the PM proposed, and the board shows it", async ({ page }) => {
  await signIn(page, "owner");
  await askForColumn(page, "QA");

  const card = page.getByRole("region", { name: "Proposed board change" });
  await expect(card).toBeVisible();
  await expect(card).toContainText('Add column "QA" (Awaiting review)');

  await test.step("proposing changed nothing", async () => {
    expect(await columnIds()).not.toContain("qa");
  });

  await card.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(card).toContainText("Applied");
  await expect(card.getByRole("button", { name: "Apply", exact: true })).toHaveCount(0);

  await test.step("the column is on the board, written as the person who applied it", async () => {
    expect(await columnIds()).toContain("qa");
    // Written without being awaited, so it may land a moment after the answer
    await expect
      .poll(async () =>
        (await (await db()).collection("projectauditlogs").find({ project: PROJECT_ID, user: OWNER_ID }).toArray()).map(
          (row) => row.detail as string
        )
      )
      .toEqual(expect.arrayContaining([expect.stringContaining("Applied a change the PM agent proposed")]));
    await page.goto(`/projects/${PROJECT_KEY}`);
    await expect(page.getByTestId("column-qa")).toBeVisible();
  });

  await test.step("and it stays applied after a reload", async () => {
    await page.goto(`/projects/${PROJECT_KEY}/pm`);
    const reloaded = page.getByRole("region", { name: "Proposed board change" });
    await expect(reloaded).toContainText("Applied");
    await expect(reloaded.getByRole("button", { name: "Apply", exact: true })).toHaveCount(0);
  });
});

test("a dismissed proposal changes nothing", async ({ page }) => {
  await signIn(page, "owner");
  await askForColumn(page, "Design");

  const card = page.getByRole("region", { name: "Proposed board change" });
  await card.getByRole("button", { name: "Dismiss" }).click();
  await expect(card).toContainText("Dismissed");

  expect(await columnIds()).not.toContain("design");
});

test("a member whose role cannot change the columns is offered no such proposal", async ({ page }) => {
  await signIn(page, "member");
  await askForColumn(page, "QA");

  const answer = await (await db()).collection("pmmessages").findOne({ role: "assistant", content: "Done." });
  expect(answer?.proposal ?? null).toBeNull();
  await expect(page.getByRole("region", { name: "Proposed board change" })).toHaveCount(0);
  expect(await columnIds()).not.toContain("qa");
});
