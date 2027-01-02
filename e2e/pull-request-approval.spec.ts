import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { GITHUB_STUB_URL } from "../playwright.config";
import { ADMIN_AUTH, SAME_ORIGIN } from "./api";
import { PROJECT_ID, PROJECT_KEY, SIBLING_TASK_ID, SIBLING_TASK_NUMBER, seed, seedRepository, storedTask } from "./seed";
import { signIn } from "./session";

/**
 * BP-1290: a person approves a pull request on the board at the commit they are looking at. Driven on the
 * task's page against the played GitHub; the races, GitLab, a worker and an OAuth connection are in
 * src/lib/approval.integration.test.ts.
 */

const REPO = "https://github.com/example/board";
const URL = `${REPO}/pull/41`;
const TASK = `/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`;
const PROJECT = `/api/projects/${PROJECT_ID}`;
const TASK_API = `${PROJECT}/tasks/${SIBLING_TASK_ID}`;
const [FIRST, SECOND] = ["c0ffee1", "decade2"].map((start) => start.padEnd(40, "0"));

const pull = (sha: string, over: object = {}) => ({
  number: 41,
  title: "Keep the header visible",
  state: "open",
  html_url: URL,
  merged_at: null,
  head: { ref: `${PROJECT_KEY}-${SIBLING_TASK_NUMBER}/keep-the-header`, sha },
  base: { ref: "main" },
  updated_at: "2026-09-01T00:00:00Z",
  ...over,
});

async function headIs(request: APIRequestContext, sha: string, over?: object) {
  expect((await request.post(`${GITHUB_STUB_URL}/control`, { data: { pulls: [pull(sha, over)] } })).status()).toBe(200);
}

async function sync(request: APIRequestContext) {
  const answer = await request.post(`${PROJECT}/github/sync`, { headers: ADMIN_AUTH, data: {} });
  expect(answer.status(), await answer.text()).toBe(200);
}

const approval = (page: Page) => page.getByTestId("pr-approval");
const approve = (page: Page) => page.getByRole("button", { name: "Approve #41 into main", exact: true });
const withdraw = (page: Page) => page.getByRole("button", { name: "Withdraw Approval of pull request #41" });
const moveToDone = (page: Page) => page.request.patch(`${TASK_API}/status`, { headers: SAME_ORIGIN, data: { status: "done" } });

test.beforeEach(async ({ request }) => {
  await seed();
  await seedRepository({ repositoryUrl: REPO, githubToken: "e2e-token-passed-through" });
  await headIs(request, FIRST);
  await sync(request);
});

test("an approval names the person, a later commit ends it, and a column that asks for one is held to it", async ({ page, request }) => {
  await signIn(page);
  const { category } = (await storedTask(SIBLING_TASK_NUMBER)) as unknown as { category: string };
  const set = await page.request.put(PROJECT, { headers: SAME_ORIGIN, data: { columnRules: [{ column: "done", rule: "approved", categories: [category] }] } });
  expect(set.status(), await set.text()).toBe(200);
  expect((await (await moveToDone(page)).json()).error).toContain("nobody has approved its pull request #41 on this board");

  await page.goto(TASK);
  await expect(approval(page)).toContainText("Not approved · into main");
  await expect(approve(page)).toHaveText("Approve #41");
  await approve(page).click();
  await expect(approval(page)).toContainText(/Approved by .+/);
  await expect(approve(page)).toHaveCount(0);

  await headIs(request, SECOND);
  await sync(request);
  await page.reload();
  await expect(approval(page)).toContainText("Approval out of date: new commits since");
  const refused = await moveToDone(page);
  expect(refused.status()).toBe(409);
  expect((await refused.json()).ruleConflict.missing).toMatchObject([{ rule: "approved", reason: "approval_out_of_date" }]);

  await approve(page).click();
  await expect(approval(page)).toContainText(/Approved by .+/);
  await withdraw(page).click();
  await expect(approval(page)).toContainText("Not approved");

  const history = await (await page.request.get(`${TASK_API}/activity`)).json();
  const told = history.filter(({ action }: { action: string }) => action.startsWith("approval_"));
  expect(told.map(({ action, oldValue, newValue }: Record<string, string>) => [action, oldValue, newValue])).toEqual([
    ["approval_withdrawn", `${SECOND} main`, URL],
    ["approval_given", `${SECOND} main`, URL],
    ["approval_given", `${FIRST} main`, URL],
  ]);

  await approve(page).click();
  await expect(approval(page)).toContainText(/Approved by .+/);
  expect((await moveToDone(page)).status()).toBe(200);
});

test("a commit that came after the page was opened is not approved unseen: the page says so, and the next press is about it", async ({ page, request }) => {
  await signIn(page, "member");
  await page.goto(TASK);
  await expect(approve(page)).toBeVisible();
  await headIs(request, SECOND);
  await approve(page).click();

  await expect(approval(page).getByRole("alert")).toHaveText("New commits since. Nothing was approved.");
  await expect(approval(page)).toContainText("New commits since · into main");
  expect((await (await page.request.get(TASK_API)).json()).approvals).toEqual([]);
  await approve(page).click();
  await expect(approval(page)).toContainText(/Approved by .+/);
  await expect(approval(page).getByRole("alert")).toHaveCount(0);
  expect((await (await page.request.get(TASK_API)).json()).approvals).toMatchObject([{ commit: SECOND, outOfDate: false }]);
});

test("a commit that a sync brought to the open page is said before the button approves it", async ({ page, request }) => {
  await signIn(page);
  await page.goto(TASK);
  await expect(approval(page)).toContainText("Not approved · into main");
  await headIs(request, SECOND);
  await sync(request);
  await page.getByRole("button", { name: "Refresh PR Status" }).click();
  await expect(approval(page)).toContainText("New commits since · into main");
  await page.reload();
  await expect(approval(page)).toContainText("Not approved · into main");
  await expect(approval(page)).not.toContainText("New commits since");
});

test("a merged one is past approving, unless the done column still asks for it", async ({ page, request }) => {
  await headIs(request, FIRST, { state: "closed", merged_at: "2026-09-02T00:00:00Z", updated_at: "2026-09-02T00:00:00Z" });
  await sync(request);
  await signIn(page);
  await page.goto(TASK);
  const link = page.getByRole("link", { name: /#41 Keep the header visible/ });
  await expect(link).toContainText("merged");
  await expect(approval(page)).toHaveCount(0);
  await expect(page.getByText("Agent Checks")).toHaveCount(0);

  const { category } = (await storedTask(SIBLING_TASK_NUMBER)) as unknown as { category: string };
  const set = await page.request.put(PROJECT, { headers: SAME_ORIGIN, data: { columnRules: [{ column: "done", rule: "approved", categories: [category] }] } });
  expect(set.status(), await set.text()).toBe(200);
  await page.reload();
  await expect(approval(page)).toContainText("Not approved · into main");
  await approve(page).click();
  await expect(approval(page)).toContainText(/Approved by .+/);
  expect((await moveToDone(page)).status()).toBe(200);
  await page.reload();
  await expect(approval(page)).toContainText(/Approved by .+/);
  await expect(approve(page)).toHaveCount(0);

  await withdraw(page).click();
  await expect(approval(page)).toContainText("No approval");
  await page.reload();
  await expect(link).toContainText("merged");
  await expect(approval(page)).toHaveCount(0);
});

test("a token may neither give one nor take one away", async ({ page, request }) => {
  const asToken = { headers: ADMIN_AUTH, data: { url: URL, commit: FIRST, baseBranch: "main" } };
  expect((await request.post(`${TASK_API}/approval`, asToken)).status()).toBe(403);
  await signIn(page);
  expect((await page.request.post(`${TASK_API}/approval`, { headers: SAME_ORIGIN, data: { url: URL, commit: FIRST, baseBranch: "main" } })).status()).toBe(200);
  const [{ at }] = (await (await page.request.get(TASK_API)).json()).approvals;
  expect((await request.delete(`${TASK_API}/approval`, { ...asToken, data: { ...asToken.data, at } })).status()).toBe(403);
  expect((await (await page.request.get(TASK_API)).json()).approvals).toMatchObject([{ url: URL, commit: FIRST, outOfDate: false }]);
});
