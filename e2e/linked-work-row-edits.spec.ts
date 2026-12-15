import { test, expect, type APIRequestContext } from "@playwright/test";
import { ADMIN_AUTH } from "./api";
import { MEMBER_FULL_NAME, MEMBER_USERNAME, PROJECT_ID, PROJECT_KEY, seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1187. A linked task's row in Linked work is where a person sees that the child has nobody, sits
 * in the wrong column or has the wrong type, and it offered no way to change any of it there.
 */

test.beforeEach(seed);

interface Made {
  _id: string;
  taskNumber: number;
}

async function create(request: APIRequestContext, title: string): Promise<Made> {
  const response = await request.post(`/api/projects/${PROJECT_ID}/tasks`, {
    headers: ADMIN_AUTH,
    data: { title, status: "todo", category: "bug" },
  });
  expect(response.status(), await response.text()).toBe(201);
  return response.json();
}

async function read(request: APIRequestContext, task: Made) {
  const response = await request.get(`/api/projects/${PROJECT_ID}/tasks/${task._id}`, { headers: ADMIN_AUTH });
  return response.json();
}

const writeTo = (task: Made, path = "") => (response: { url(): string; request(): { method(): string } }) =>
  response.url().endsWith(`/tasks/${task._id}${path}`) && ["PUT", "PATCH"].includes(response.request().method());

test("a child is assigned, moved and retyped from its row on the parent's page", async ({ page, request }) => {
  const epic = await create(request, "The epic");
  const child = await create(request, "The child");
  const linked = await request.post(`/api/projects/${PROJECT_ID}/tasks/${epic._id}/links`, {
    headers: ADMIN_AUTH,
    data: { taskId: child._id, type: "parent_of" },
  });
  expect(linked.status(), await linked.text()).toBe(200);

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${epic.taskNumber}`);
  const key = `${PROJECT_KEY}-${child.taskNumber}`;

  const assigned = page.waitForResponse(writeTo(child));
  await page.getByRole("combobox", { name: `Assignee of ${key}: Unassigned` }).click();
  await page.getByRole("option", { name: MEMBER_FULL_NAME }).click();
  expect((await assigned).status()).toBe(200);
  await expect(page.getByRole("combobox", { name: `Assignee of ${key}: ${MEMBER_FULL_NAME}` })).toBeVisible();
  await expect(page.getByTestId("link-assignee")).toHaveText(/^[A-Z]{1,2}$/);

  const moved = page.waitForResponse(writeTo(child, "/status"));
  await page.getByRole("combobox", { name: new RegExp(`^Status of ${key}:`) }).click();
  await page.getByRole("option", { name: "In Progress" }).click();
  expect((await moved).status()).toBe(200);
  await expect(page.getByRole("combobox", { name: `Status of ${key}: In Progress` })).toBeVisible();

  const retyped = page.waitForResponse(writeTo(child));
  await page.getByRole("combobox", { name: `Type of ${key}: bug` }).click();
  await page.getByRole("option", { name: "user-story" }).click();
  expect((await retyped).status()).toBe(200);
  await expect(page.getByRole("combobox", { name: `Type of ${key}: user-story` })).toBeVisible();

  const stored = await read(request, child);
  expect(stored.assignee?.username).toBe(MEMBER_USERNAME);
  expect(stored.status).toBe("in_progress");
  expect(stored.category).toBe("user-story");
});
