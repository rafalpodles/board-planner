import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { ADMIN_AUTH } from "./api";
import { FIELDS, PROJECT_KEY, SIBLING_TASK_NUMBER, seed, seedCustomFields } from "./seed";
import { signIn } from "./session";

/**
 * BP-1240. An open task is not read again on a timer, so its fields can be older than the server's.
 * Every change made elsewhere here goes in after the screen has been drawn and before it is edited.
 */

const API = `/api/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`;
const DIFFICULTY = String(FIELDS.difficulty._id);
const PLATFORMS = String(FIELDS.platforms._id);
const NOTES = String(FIELDS.notes._id);

test.beforeEach(async () => {
  await seed();
  await seedCustomFields();
});

async function stored(request: APIRequestContext): Promise<Record<string, unknown>> {
  const res = await request.get(API, { headers: ADMIN_AUTH });
  expect(res.status()).toBe(200);
  return (await res.json()).customFieldValues ?? {};
}

async function elsewhere(request: APIRequestContext, values: Record<string, unknown>) {
  const res = await request.put(API, { headers: ADMIN_AUTH, data: { customFieldValues: values } });
  expect(res.status()).toBe(200);
}

const notes = (page: Page) => page.locator(`input[aria-label="${FIELDS.notes.name}"]`);
const picker = (page: Page, name: string) => page.getByRole("combobox", { name: new RegExp(`^${name}`) });

async function openTask(page: Page, difficulty: string) {
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await expect(notes(page)).toBeVisible();
  await expect(picker(page, FIELDS.difficulty.name)).toContainText(difficulty);
}

const saved = (page: Page) => page.waitForResponse((r) => r.request().method() === "PUT" && /\/tasks\//.test(r.url()) && r.ok());

test("one field changed on an open task leaves another, changed elsewhere, alone", async ({ page, request }) => {
  await elsewhere(request, { [DIFFICULTY]: "zz-small", [NOTES]: "" });
  await openTask(page, "S");
  await elsewhere(request, { [DIFFICULTY]: "aa-large", [NOTES]: "" });

  const write = saved(page);
  await notes(page).fill("written here");
  await write;

  expect(await stored(request)).toEqual({ [DIFFICULTY]: "aa-large", [NOTES]: "written here" });
  await expect(picker(page, FIELDS.difficulty.name), "the screen catches up").toContainText("L");
});

test("an option ticked on an open task keeps one added elsewhere", async ({ page, request }) => {
  await elsewhere(request, { [DIFFICULTY]: "zz-small", [PLATFORMS]: [] });
  await openTask(page, "S");
  await elsewhere(request, { [DIFFICULTY]: "zz-small", [PLATFORMS]: ["aa-web"] });

  await picker(page, FIELDS.platforms.name).click();
  const write = saved(page);
  await page.getByRole("option", { name: "iOS", exact: true }).click();
  await write;

  expect((await stored(request))[PLATFORMS]).toEqual(["aa-web", "zz-ios"]);
});

test("a change still unsaved when the page is left goes out alone too", async ({ page, request }) => {
  await elsewhere(request, { [DIFFICULTY]: "zz-small", [NOTES]: "" });
  const now = Date.now();
  await page.clock.install({ time: now });
  await openTask(page, "S");
  await elsewhere(request, { [DIFFICULTY]: "aa-large", [NOTES]: "" });

  // The autosave's timer never fires from here, so only leaving the page can send the note
  await page.clock.pauseAt(now + 10 * 60_000);
  await notes(page).fill("on the way out");
  await page.goto("/login");

  await expect.poll(async () => (await stored(request))[NOTES]).toBe("on the way out");
  expect((await stored(request))[DIFFICULTY]).toBe("aa-large");
});
