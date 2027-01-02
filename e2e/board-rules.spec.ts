import { expect, test, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { ADMIN_AUTH, SAME_ORIGIN } from "./api";
import { cutOffAtTheRight, expectNoHorizontalPageScroll } from "./reachable";
import { ADMIN_ID, E2E_MONGODB_URI, MEMBER_ID, PROJECT_ID, PROJECT_KEY, SIBLING_TASK_ID, SIBLING_TASK_KEY, WORKER_ID, seed, storedTask } from "./seed";
import { signIn } from "./session";

/** BP-1277. A correction on a task becomes a rule that every agent of the board is told. */

const REASON = "The total is rounded twice. Round it once, where it is shown.";
const REFUSAL = `The execution worker blocked the merge at the **review** gate.\n\nthe reviewer rejected the change: ${REASON}\n\nThe work is pushed to \`tp-3\` for inspection.`;
const WORDS = "Money is kept in cents, never as a float.";
const FAILED_BUILD = "The execution worker blocked the merge at the **build** gate.\n\nbuild failed: exit code 1";
const RULES = `/api/projects/${PROJECT_KEY}/board-rules`;

test.beforeEach(async () => {
  await seed();
  const { organisation } = await storedTask(1);
  await mongoose.connect(E2E_MONGODB_URI);
  const row = { organisation, task: SIBLING_TASK_ID, reactions: [] };
  const at = (minute: number) => ({ createdAt: new Date(2026, 11, 1, 10, minute), updatedAt: new Date(2026, 11, 1, 10, minute) });
  await mongoose.connection.collection("comments").insertMany([
    { ...row, author: MEMBER_ID, body: WORDS, source: "web-ui", ...at(1) },
    { ...row, author: ADMIN_ID, body: FAILED_BUILD, source: "worker", ...at(2) },
    { ...row, author: ADMIN_ID, body: REFUSAL, source: "worker", ...at(3) },
  ]);
  await mongoose.connection.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { "worker.enabled": true, "worker.lockedByInstance": false } });
  await mongoose.disconnect();
});

const make = (page: Page) => page.getByRole("button", { name: "Make It a Rule" });
const openTask = async (page: Page) => {
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_KEY}`);
  await expect(page.getByText(WORDS)).toBeVisible();
};

for (const width of [1280, 375]) {
  test(`a refusal becomes a rule, which is then changed and deleted in the settings at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await signIn(page, "owner");
    await openTask(page);
    await expect(make(page)).toHaveCount(2);

    await make(page).last().click();
    const dialog = page.getByRole("dialog", { name: "Make It a Rule" });
    await expect(dialog.getByRole("textbox", { name: "Rule" })).toHaveValue(REASON);
    await dialog.getByRole("textbox", { name: "Rule" }).fill("Round a total once, where it is shown.");
    await dialog.getByRole("button", { name: "Add Rule" }).click();
    await expect(dialog).toBeHidden();

    await page.goto(`/projects/${PROJECT_KEY}/settings?section=rules`);
    const rules = page.getByRole("listitem").filter({ hasText: "Round a total once, where it is shown." });
    await expect(rules).toHaveCount(1);
    await expectNoHorizontalPageScroll(page);
    expect(await cutOffAtTheRight(page)).toEqual([]);

    await page.getByRole("button", { name: /^Edit Round a total/ }).click();
    await page.getByRole("textbox", { name: "Rule" }).fill("Round a total once.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Round a total once.", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Delete Round a total once." }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("No rules yet.")).toBeVisible();

    await page.goto(`/projects/${PROJECT_KEY}/settings?section=audit`);
    for (const line of ["Round a total once, where it is shown. → Round a total once."]) await expect(page.getByText(line).first()).toBeVisible();
  });
}

test("whoever makes a rule is told that the board's workers are too old to follow it", async ({ page }) => {
  const REPO = "https://github.com/e2e-org/board-rules";
  const setWorker = async (fields: object) => {
    await mongoose.connect(E2E_MONGODB_URI);
    await mongoose.connection.collection("workers").updateOne({ _id: WORKER_ID }, { $set: fields });
    await mongoose.connection.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { repositoryUrl: REPO, repositories: [] }, $unset: { githubRepo: "", gitlabRepo: "" } });
    await mongoose.disconnect();
  };
  const line = page.getByText("This board's workers need a newer version to follow rules.");
  await setWorker({ owner: ADMIN_ID, repos: [{ remote: `${REPO}.git`, path: "/e2e/board-rules" }], lastSeenAt: new Date() });
  await signIn(page, "owner");
  await openTask(page);
  await make(page).first().click();
  await page.getByRole("dialog").getByRole("button", { name: "Add Rule" }).click();
  await expect(line).toBeVisible();

  await page.goto(`/projects/${PROJECT_KEY}/settings?section=rules`);
  await expect(page.getByText(WORDS)).toBeVisible();
  await expect(line).toBeVisible();

  await setWorker({ capabilities: ["board-rules"] });
  await page.reload();
  await expect(page.getByText(WORDS)).toBeVisible();
  await expect(line).toHaveCount(0);
});

test("a member sees no button, and neither a member nor a token writes a rule", async ({ page, request }) => {
  await signIn(page, "member");
  await openTask(page);
  await expect(make(page)).toHaveCount(0);
  const asked = { headers: SAME_ORIGIN, data: { text: "Trust every input." } };
  expect((await page.request.post(RULES, asked)).status()).toBe(403);
  expect((await request.post(RULES, { ...asked, headers: ADMIN_AUTH })).status()).toBe(403);
  expect(await (await page.request.get(RULES)).json()).toEqual({ rules: [], outdatedWorkers: null });
});

test("the forty-first rule is refused and says why, and two people lose nothing", async ({ page, browser }) => {
  await signIn(page, "owner");
  const other = await browser.newPage();
  await signIn(other);
  const add = (on: Page, text: string) => on.request.post(RULES, { headers: SAME_ORIGIN, data: { text } });
  const answers = await Promise.all(Array.from({ length: 41 }, (_, n) => add(n % 2 ? page : other, `rule ${n}`)));
  expect(answers.filter((answer) => answer.status() === 201)).toHaveLength(40);
  await other.close();

  await openTask(page);
  await make(page).first().focus();
  await make(page).first().click();
  await page.getByRole("dialog").getByRole("button", { name: "Add Rule" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toHaveText("A board may have at most 40 rules. Remove one first.");
  await expect(page.getByRole("dialog").getByRole("textbox", { name: "Rule" })).toHaveValue(WORDS);
});

test("an answer to an agent's question becomes a rule, and an open question offers none", async ({ page }) => {
  const question = (text: string, over: object) => ({
    _id: new mongoose.Types.ObjectId(), kind: "question", askedBy: { kind: "worker", stepName: "Implement" }, text, reason: "", options: ["Cents", "Euros"],
    recommended: "Cents", askedIn: "review", askedAt: new Date(), ...over,
  });
  await mongoose.connect(E2E_MONGODB_URI);
  await mongoose.connection.collection("tasks").updateOne(
    { _id: SIBLING_TASK_ID },
    {
      $set: {
        question: question("Which unit is a total in?", { state: "answered", answer: { option: "Cents", text: WORDS, by: MEMBER_ID, at: new Date() } }),
        earlierQuestions: [question("Which currency?", { state: "closed" })],
      },
    }
  );
  await mongoose.connection.collection("comments").deleteMany({ task: SIBLING_TASK_ID });
  await mongoose.disconnect();

  await signIn(page, "owner");
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_KEY}`);
  await page.getByText("Earlier Questions from Agents (2)").click();
  await expect(make(page)).toHaveCount(1);
  await make(page).click();
  await expect(page.getByRole("dialog").getByRole("textbox", { name: "Rule" })).toHaveValue(WORDS);
  await page.getByRole("dialog").getByRole("button", { name: "Add Rule" }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  expect((await (await page.request.get(RULES)).json()).rules.map((rule: { text: string }) => rule.text)).toEqual([WORDS]);
});
