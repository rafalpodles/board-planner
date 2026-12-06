import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { ADMIN_AUTH } from "./api";
import { MEMBER_FULL_NAME, MEMBER_USERNAME, PROJECT_ID, PROJECT_KEY, seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1170. A Children row did not say who has the child, and a child could neither drop its parent
 * nor choose one: both were done from the parent's page. The parent_of link lives on the parent, so
 * the child's page has to write to the parent's document — these drive that seam for real.
 */

test.beforeEach(seed);

interface Made {
  _id: string;
  taskNumber: number;
}

async function create(request: APIRequestContext, title: string, assignee?: string): Promise<Made> {
  const response = await request.post(`/api/projects/${PROJECT_ID}/tasks`, {
    headers: ADMIN_AUTH,
    data: { title, status: "todo", ...(assignee ? { assignee } : {}) },
  });
  expect(response.status(), await response.text()).toBe(201);
  return response.json();
}

async function link(request: APIRequestContext, from: Made, to: Made, type = "parent_of") {
  const response = await request.post(`/api/projects/${PROJECT_ID}/tasks/${from._id}/links`, {
    headers: ADMIN_AUTH,
    data: { taskId: to._id, type },
  });
  expect(response.status(), await response.text()).toBe(200);
}

const section = (page: Page, heading: string) =>
  page.locator("h4", { hasText: new RegExp(`^${heading}$`) }).locator("..");

const reloadOf = (task: Made) => (response: { url(): string; request(): { method(): string } }) =>
  response.request().method() === "GET" &&
  new RegExp(`/tasks/(${task._id}|${task.taskNumber})$`).test(new URL(response.url()).pathname);

const linksOf = (task: Made, method: string) => (response: { url(): string; request(): { method(): string } }) =>
  response.url().endsWith(`/tasks/${task._id}/links`) && response.request().method() === method;

test("each linked row names who has the other task, and says so when nobody does", async ({ page, request }) => {
  const epic = await create(request, "The epic", MEMBER_USERNAME);
  const assigned = await create(request, "Assigned child", MEMBER_USERNAME);
  const unassigned = await create(request, "Unassigned child");
  await link(request, epic, assigned);
  await link(request, epic, unassigned);
  await link(request, assigned, epic, "blocked_by");

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${epic.taskNumber}`);

  const children = section(page, "Children");
  await expect(children.getByText("Assigned child", { exact: true })).toBeVisible();
  const cells = children.getByTestId("link-assignee");
  await expect(cells).toHaveCount(2);
  await expect(cells.nth(0)).toHaveAttribute("title", MEMBER_FULL_NAME);
  await expect(cells.nth(1)).toHaveAttribute("title", "Unassigned");

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${unassigned.taskNumber}`);
  await expect(section(page, "Parent").getByText("The epic")).toBeVisible();
  await expect(section(page, "Parent").getByTestId("link-assignee")).toHaveAttribute("title", MEMBER_FULL_NAME);

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${assigned.taskNumber}`);
  await expect(section(page, "Blocked by").getByTestId("link-assignee")).toHaveAttribute("title", MEMBER_FULL_NAME);

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${epic.taskNumber}`);
  await expect(section(page, "Is blocking").getByTestId("link-assignee")).toHaveAttribute("title", MEMBER_FULL_NAME);
});

test("a child drops its parent from its own page, and chooses it again with Child of", async ({ page, request }) => {
  const epic = await create(request, "The epic");
  const child = await create(request, "The child");
  await link(request, epic, child);

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${child.taskNumber}`);

  const parent = section(page, "Parent");
  await expect(parent.getByText("The epic")).toBeVisible();

  const removed = page.waitForResponse(linksOf(epic, "DELETE"));
  const reloadedAfterRemoval = page.waitForResponse(reloadOf(child));
  await parent.hover();
  await page.getByRole("button", { name: `Unlink ${PROJECT_KEY}-${epic.taskNumber}` }).click();
  expect((await removed).status()).toBe(200);
  await reloadedAfterRemoval;
  await expect(section(page, "Parent")).toHaveCount(0, { timeout: 1_000 });

  const afterRemoval = await request.get(`/api/projects/${PROJECT_ID}/tasks/${epic._id}`, { headers: ADMIN_AUTH });
  expect((await afterRemoval.json()).relations).toEqual([]);

  await page.getByRole("button", { name: "+ Add dependency" }).click();
  await page.getByRole("combobox", { name: "Link type" }).selectOption("child_of");
  await page.getByRole("textbox", { name: /search tasks to link/i }).fill("The epic");
  const added = page.waitForResponse(linksOf(epic, "POST"));
  const reloadedAfterAdd = page.waitForResponse(reloadOf(child));
  await page.getByRole("button", { name: /The epic/ }).click();
  expect((await added).status()).toBe(200);
  await reloadedAfterAdd;

  await expect(section(page, "Parent").getByText("The epic")).toBeVisible({ timeout: 1_000 });
  const afterAdd = await request.get(`/api/projects/${PROJECT_ID}/tasks/${epic._id}`, { headers: ADMIN_AUTH });
  const relations = (await afterAdd.json()).relations as { type: string; task: { _id: string } }[];
  expect(relations.map((r) => [r.type, r.task._id])).toEqual([["parent_of", child._id]]);
});
