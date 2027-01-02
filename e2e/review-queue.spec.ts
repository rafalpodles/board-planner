import { test, expect, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { E2E_MONGODB_URI, PROJECT_AGENT_ID, PROJECT_KEY, REVIEW_QUEUE, SECOND_PROJECT_KEY, seed, seedAgents, seedRepository, seedReviewQueue, seedSecondProject } from "./seed";
import { expectNoHorizontalPageScroll, expectReachable } from "./reachable";
import { signIn } from "./session";

/**
 * BP-1258: what waits for a person on any of their boards, on My Tasks, decided there without opening a
 * task. What is in the list and who may do what is in src/lib/review-queue.integration.test.ts.
 */

const queue = (page: Page) => page.getByTestId("review-queue");
const row = (page: Page, { title }: { title: string }) => queue(page).getByTestId("review-row").filter({ hasText: title });
const title = (page: Page, task: { title: string }) => row(page, task).getByRole("link", { name: task.title, exact: true });
const keys = (page: Page) =>
  queue(page)
    .getByTestId("review-row")
    .evaluateAll((rows) => rows.map((each) => /[A-Z]+-\d+/.exec(each.textContent ?? "")?.[0]));
const keyOf = ({ number }: { number: number }, board: string = PROJECT_KEY) => `${board}-${number}`;

async function withDb<T>(act: (db: mongoose.mongo.Db) => Promise<T>) {
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    return await act(mongoose.connection.db!);
  } finally {
    await mongoose.disconnect();
  }
}

test.beforeEach(async () => {
  await seed();
  await seedSecondProject();
  await seedReviewQueue();
});

test("one list across boards, oldest first, and each decision leads to the next row", async ({ page }) => {
  await signIn(page);
  await page.goto("/my-tasks");
  const { header, question, refused, red, export: exported } = REVIEW_QUEUE;
  await expect(title(page, header)).toBeVisible();
  expect(await keys(page)).toEqual([keyOf(header), keyOf(question), keyOf(refused), keyOf(red), keyOf(exported, SECOND_PROJECT_KEY)]);
  await expect(row(page, red).getByTestId("pr-proof")).toContainText("CI failed in unit");
  await expect(row(page, red).getByTestId("pr-approval")).toContainText("Approval Out of Date");
  await expect(queue(page).getByRole("button", { name: /send back/i })).toHaveCount(0);

  await row(page, header).getByRole("button", { name: "Approve #41 into main", exact: true }).click();
  await expect(row(page, header)).toHaveCount(0);
  await expect(title(page, question)).toBeFocused();

  await row(page, question).getByRole("button", { name: /^Answer / }).click();
  await row(page, question).getByRole("radio", { name: /Only the owners/ }).check();
  await row(page, question).getByRole("button", { name: "Answer and Continue" }).click();
  await expect(row(page, question)).toHaveCount(0);
  await expect(title(page, refused)).toBeFocused();

  await row(page, refused).getByRole("button", { name: /^Review Change / }).click();
  await row(page, refused).getByRole("button", { name: "Accept and Push" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Accept and Push" }).click();
  await expect(row(page, refused)).toHaveCount(0);
  await expect(title(page, red)).toBeFocused();

  await page.reload();
  await expect(title(page, red)).toBeVisible();
  expect(await keys(page)).toEqual([keyOf(red), keyOf(exported, SECOND_PROJECT_KEY)]);
  const stored = await withDb((db) => db.collection("tasks").find({ taskNumber: { $in: [question.number, refused.number] } }).sort({ taskNumber: 1 }).toArray());
  expect(stored[0].question).toMatchObject({ state: "answered", answer: { option: "Only the owners" } });
  expect(stored[1].decision.state).toBe("accepted");
});

test("work is sent back from its row, and what was typed outlives a refusal", async ({ page }) => {
  const { header, question, red } = REVIEW_QUEUE;
  await seedAgents();
  await seedRepository({ repositoryUrl: "https://github.com/e2e-owner/queue" });
  const put = (number: number, fields: object) => withDb((db) => db.collection("tasks").updateOne({ taskNumber: number }, { $set: fields }));
  await put(header.number, { agent: PROJECT_AGENT_ID });
  await signIn(page);
  await page.goto("/my-tasks");
  const open = row(page, header).getByRole("button", { name: `Send Back ${keyOf(header)}`, exact: true });
  await expect(open).toBeVisible();
  await expect(row(page, red).getByRole("button", { name: /send back/i })).toHaveCount(0);

  await open.click();
  const box = row(page, header).getByRole("textbox", { name: "What to Change" });
  const send = row(page, header).getByRole("button", { name: "Send Back", exact: true });
  await expect(box).toBeFocused();
  await box.fill("Use the existing helper");
  await page.route("**/send-back", (route) => route.abort(), { times: 1 });
  await send.click();
  await expect(row(page, header).getByTestId("send-back-status")).toHaveText("Not sent. Try again.");
  await expect(box).toHaveValue("Use the existing helper");
  await expect(send).toBeFocused();

  await send.click();
  await expect(row(page, header)).toHaveCount(0);
  await expect(title(page, question)).toBeFocused();
  const stored = await withDb((db) => db.collection("tasks").findOne({ taskNumber: header.number }));
  expect(stored).toMatchObject({ status: "todo", sentBack: [{ remarks: "Use the existing helper", pullRequest: "https://github.com/e2e-owner/queue/pull/41" }] });
  await page.reload();
  await expect(title(page, question)).toBeVisible();
  await expect(row(page, header)).toHaveCount(0);
});

test("an approval the server refuses stays on its row with the reason", async ({ page }) => {
  await signIn(page);
  await page.goto("/my-tasks");
  const { header } = REVIEW_QUEUE;
  const approve = row(page, header).getByRole("button", { name: "Approve #41 into main", exact: true });
  await expect(approve).toBeVisible();
  await withDb((db) => db.collection("tasks").updateOne({ taskNumber: header.number }, { $set: { "linkedPRs.0.headSha": "c".repeat(40) } }));
  await approve.click();
  await expect(row(page, header).getByRole("alert")).toBeVisible();
  await expect(approve).toBeVisible();
  expect((await keys(page))[0]).toBe(keyOf(header));
});

test("a task whose pull requests are all merged waits for nobody, until the done column asks for an approval", async ({ page }) => {
  const { header } = REVIEW_QUEUE;
  await withDb((db) => db.collection("tasks").updateOne({ taskNumber: header.number }, { $set: { "linkedPRs.0.state": "merged", "linkedPRs.0.mergedAt": new Date() } }));
  await signIn(page);
  await page.goto("/my-tasks");
  await expect(title(page, REVIEW_QUEUE.question)).toBeVisible();
  await expect(row(page, header)).toHaveCount(0);

  await withDb((db) =>
    db.collection("projects").updateOne({ key: PROJECT_KEY }, [{ $set: { columnRules: [{ column: "done", rule: "approved", categories: "$categories.name" }] } }])
  );
  await page.reload();
  await expect(row(page, header).getByRole("link", { name: /#41 Header/ })).toContainText("merged");
  await row(page, header).getByRole("button", { name: "Approve #41 into main", exact: true }).click();
  await expect(row(page, header)).toHaveCount(0);
});

test("a member sees their own reviews and a question they may answer, and no refused change of somebody else's machine", async ({ page }) => {
  await signIn(page, "member");
  await page.goto("/my-tasks");
  await expect(title(page, REVIEW_QUEUE.theirs)).toBeVisible();
  expect(await keys(page)).toEqual([keyOf(REVIEW_QUEUE.question), keyOf(REVIEW_QUEUE.theirs)]);
});

test.describe("at 375 px", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("every decision is within reach", async ({ page }) => {
    await signIn(page);
    await page.goto("/my-tasks");
    const { header, question, refused } = REVIEW_QUEUE;
    await expectReachable(page, row(page, header).getByRole("button", { name: /^Approve/ }), "Approve");
    await row(page, question).getByRole("button", { name: /^Answer / }).click();
    await expectReachable(page, row(page, question).getByRole("button", { name: "Answer and Continue" }), "Answer and Continue");
    await row(page, refused).getByRole("button", { name: /^Review Change / }).click();
    await expectReachable(page, row(page, refused).getByRole("button", { name: "Accept and Push" }), "Accept and Push");
    await expectNoHorizontalPageScroll(page);
  });
});
