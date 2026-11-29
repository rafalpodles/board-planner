import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { ADMIN_AUTH } from "./api";
import { PROJECT_ID, PROJECT_KEY, seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1161. A Linked work row named the other task's key, title and status, and not whether it is a
 * bug, a story or an epic. Every row now carries its category, in the colour the project gave it.
 * The links are written through the REST API, so the rows are the server's populate, not a fixture.
 */

test.beforeEach(seed);

interface Made {
  _id: string;
  taskNumber: number;
}

async function create(request: APIRequestContext, title: string, category: string): Promise<Made> {
  const response = await request.post(`/api/projects/${PROJECT_ID}/tasks`, {
    headers: ADMIN_AUTH,
    data: { title, category, status: "todo" },
  });
  expect(response.status(), await response.text()).toBe(201);
  return response.json();
}

async function link(request: APIRequestContext, from: Made, to: Made, type: string) {
  const response = await request.post(`/api/projects/${PROJECT_ID}/tasks/${from._id}/links`, {
    headers: ADMIN_AUTH,
    data: { taskId: to._id, type },
  });
  expect(response.status(), await response.text()).toBe(200);
}

const section = (page: Page, heading: string) =>
  page.locator("h4", { hasText: new RegExp(`^${heading}$`) }).locator("..");

async function openTask(page: Page, taskNumber: number) {
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${taskNumber}`);
}

test("every Linked work row names the other task's category in the project's colour", async ({ page, request }) => {
  const epic = await create(request, "The epic", "user-story");
  const bug = await create(request, "A child bug", "bug");
  const doc = await create(request, "A child doc", "doc");
  const blocker = await create(request, "The blocker idea", "idea");
  await link(request, epic, bug, "parent_of");
  await link(request, epic, doc, "parent_of");
  await link(request, epic, blocker, "blocked_by");

  await signIn(page);
  await openTask(page, epic.taskNumber);

  const children = section(page, "Children");
  await expect(children.getByText("A child bug")).toBeVisible();
  await expect(children.getByTestId("link-type")).toHaveText(["bug", "doc"]);
  await expect(children.getByTestId("link-type").first().locator("[aria-hidden]")).toHaveCSS(
    "background-color",
    "rgb(239, 68, 68)"
  );
  await expect(section(page, "Blocked by").getByTestId("link-type")).toHaveText(["idea"]);

  await openTask(page, bug.taskNumber);
  await expect(section(page, "Parent").getByText("The epic")).toBeVisible();
  await expect(section(page, "Parent").getByTestId("link-type")).toHaveText(["user-story"]);

  await openTask(page, blocker.taskNumber);
  await expect(section(page, "Is blocking").getByText("The epic")).toBeVisible();
  await expect(section(page, "Is blocking").getByTestId("link-type")).toHaveText(["user-story"]);
});
