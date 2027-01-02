import {
  test,
  expect,
  type APIRequestContext,
  type Locator,
  type Page,
  type Request,
  type Response,
} from "@playwright/test";
import { ADMIN_AUTH } from "./api";
import {
  DECOY_TASK_ID,
  DECOY_TASK_NUMBER,
  FINISHED_TASK_ID,
  FINISHED_TASK_NUMBER,
  FINISHED_TASK_TITLE,
  HELD_TASK_ID,
  HELD_TASK_KEY,
  HELD_TASK_NUMBER,
  MEMBER_USERNAME,
  PLANNING_BACKLOG_TASK_ID,
  PLANNING_BACKLOG_TASK_NUMBER,
  PLANNING_SPRINT_DONE_TASK_ID,
  PLANNING_SPRINT_DONE_TASK_NUMBER,
  PLANNING_SPRINT_ID,
  PLANNING_SPRINT_NAME,
  PLANNING_SPRINT_TASK_ID,
  PLANNING_SPRINT_TASK_NUMBER,
  PROJECT_ID,
  PROJECT_KEY,
  PROJECT_NAME,
  RUN_PHASE,
  SECOND_PROJECT_KEY,
  SECOND_PROJECT_NAME,
  SIBLING_TASK_ID,
  SIBLING_TASK_NUMBER,
  SIBLING_TASK_TITLE,
  STRANDED_TASK_ID,
  STRANDED_TASK_NUMBER,
  WORKER_NAME,
  seed,
  seedSecondProject,
  seedSprintPlanning,
  seedTaskInCompletedSprint,
  storedExecution,
} from "./seed";
import { signIn } from "./session";
import { cutBoardSignal, silenceBoardPoll } from "./board-poll";
import { expectToast, recordedToasts, recordToasts } from "./toasts";

/**
 * BP-466 — the half of the board that cannot be undone: delete, bulk delete, duplicate, and the
 * sprint moves, driven from the card menu, the selection and the task screen. The reversible
 * half (drag, reorder, filter, bulk move) lives in kanban-board-core.spec.ts.
 *
 * Every irreversible action here is first cancelled and shown to have done nothing, then done and
 * shown over the API to have happened — the board repaints optimistically on most of these paths,
 * so a card vanishing says nothing about the server having agreed.
 */

// seed() lays down four tasks and leaves taskCounter on the same number, so a copy is minted with this
const SEEDED_TASKS = 4;
const NEXT_TASK_NUMBER = 5;

const boardUrl = `/projects/${PROJECT_KEY}`;
const taskUrl = (taskNumber: number) => `/projects/${PROJECT_KEY}/tasks/${taskNumber}`;
const CARDS = "[data-column-body] a[href*='/tasks/']";

function boardColumn(page: Page, columnId: string): Locator {
  return page.getByTestId(`column-${columnId}`);
}

function card(page: Page, taskNumber: number): Locator {
  return page.locator(`[data-column-body] a[href="${taskUrl(taskNumber)}"]`);
}

function contextMenu(page: Page): Locator {
  return page.getByTestId("task-context-menu");
}

/** The list row j/k has focused, read back as the task number in its key. */
async function focusedRowTaskNumber(page: Page): Promise<number> {
  const focusedRow = page.locator("tr.ring-2");
  await expect(focusedRow).toHaveCount(1);
  return Number(/\b[A-Z]+-(\d+)\b/.exec((await focusedRow.innerText()) ?? "")?.[1]);
}

async function openBoard(page: Page, cards = SEEDED_TASKS) {
  await signIn(page);
  await page.goto(boardUrl);
  await expect(page.getByRole("heading", { name: PROJECT_NAME })).toBeVisible();
  // The heading comes from the project request and the cards from their own
  await expect(page.locator(CARDS)).toHaveCount(cards);
  await recordToasts(page);
}

async function openMenuOn(page: Page, taskNumber: number): Promise<Locator> {
  await card(page, taskNumber).click({ button: "right" });
  const menu = contextMenu(page);
  await expect(menu).toBeVisible();
  return menu;
}

test("the card menu is as wide as its longest line, not as all of its actions side by side", async ({ page }) => {
  await openBoard(page);
  const menu = await openMenuOn(page, SIBLING_TASK_NUMBER);
  expect(await menu.evaluate((el) => el.getBoundingClientRect().width)).toBeLessThanOrEqual(320);
  expect(await menu.getByRole("button").count()).toBeGreaterThan(5);

  await menu.getByRole("button").first().evaluate((el) => (el.textContent = "Release_2026_Q4_platform_stabilisation_and_hardening_wave_2"));
  expect(await menu.evaluate((el) => el.scrollWidth - el.clientWidth), "a name with no spaces runs past the edge").toBe(0);
});

/** Selection mode, with the named cards ticked. */
async function select(page: Page, taskNumbers: number[]) {
  await page.getByRole("button", { name: "Select", exact: true }).click();
  for (const n of taskNumbers) {
    await page.getByRole("button", { name: `Select ${PROJECT_KEY}-${n}` }).click();
  }
  await expect(page.getByRole("button", { name: `Select (${taskNumbers.length})` })).toBeVisible();
}

async function readTask(request: APIRequestContext, taskNumber: number) {
  const res = await request.get(`/api/projects/${PROJECT_KEY}/tasks/${taskNumber}`, {
    headers: ADMIN_AUTH,
  });
  return { status: res.status(), body: res.status() === 200 ? await res.json() : null };
}

/** A write on one task, registered before the click that causes it. */
function taskWrite(page: Page, method: string, taskId: { toString(): string }) {
  return page.waitForResponse(
    (res) => res.request().method() === method && res.url().endsWith(`/tasks/${taskId}`)
  );
}

function taskCreated(page: Page) {
  return page.waitForResponse(
    (res) => res.request().method() === "POST" && res.url().endsWith("/tasks")
  );
}

test.beforeEach(async () => {
  await seed();
});
test.beforeEach(({ page }) => cutBoardSignal(page));

test.describe("duplicate", () => {
  // What the copy has to carry, planted on the original first: every field the payload names is
  // set to something the seed does not default to, so a copy of the defaults could not pass
  async function dressTheOriginal(request: APIRequestContext) {
    const res = await request.put(`/api/projects/${PROJECT_ID}/tasks/${SIBLING_TASK_ID}`, {
      headers: ADMIN_AUTH,
      data: {
        description: "The work, described",
        priority: "high",
        category: "bug",
        dueDate: "2026-10-01T00:00:00.000Z",
        checklist: [
          { text: "Already done on the original", done: true },
          { text: "Still open on the original", done: false },
        ],
        assignee: MEMBER_USERNAME,
      },
    });
    expect(res.status(), await res.text()).toBe(200);
  }

  test("from the card's menu, the copy is the work and not the hand-over", async ({
    page,
    request,
  }) => {
    await dressTheOriginal(request);
    await openBoard(page);

    const posted = page.waitForRequest(
      (req) => req.method() === "POST" && req.url().endsWith("/tasks")
    );
    const created = taskCreated(page);
    const menu = await openMenuOn(page, SIBLING_TASK_NUMBER);
    await menu.getByRole("button", { name: "Duplicate", exact: true }).click();

    // The body is the contract (src/lib/task-duplicate.ts): what a copy carries, and what it
    // deliberately leaves out — a status would 400 on a renamed board, an assignee would hand
    // somebody work nobody offered them
    const body = (await posted).postDataJSON();
    expect(body).toMatchObject({
      title: `Copy of ${SIBLING_TASK_TITLE}`,
      description: "The work, described",
      priority: "high",
      category: "bug",
      dueDate: "2026-10-01T00:00:00.000Z",
      checklist: [
        { text: "Already done on the original", done: false },
        { text: "Still open on the original", done: false },
      ],
    });
    for (const left of ["status", "assignee", "sprint", "agent", "order"]) {
      expect(body, `a copy must not send ${left}`).not.toHaveProperty(left);
    }
    expect((await created).status()).toBe(201);
    await expectToast(page, "Task duplicated");

    // Minted with the next number and landing in the backlog column, not the original's.
    // Tight: the board's ten-second poll would show the copy anyway, and the reload the
    // duplicate makes is what this waits for
    const copy = card(page, NEXT_TASK_NUMBER);
    await expect(copy).toHaveCount(1, { timeout: 2_000 });
    await expect(boardColumn(page, "planned").locator(`a[href="${taskUrl(NEXT_TASK_NUMBER)}"]`)).toContainText(
      `Copy of ${SIBLING_TASK_TITLE}`
    );

    const stored = await readTask(request, NEXT_TASK_NUMBER);
    expect(stored.body).toMatchObject({
      status: "planned",
      priority: "high",
      category: "bug",
      assignee: null,
      sprint: null,
    });
    expect(stored.body.checklist.map((i: { done: boolean }) => i.done)).toEqual([false, false]);

    // The original is untouched: still ticked, still assigned, still where it was
    const original = await readTask(request, SIBLING_TASK_NUMBER);
    expect(original.body.status).toBe("in_progress");
    expect(original.body.assignee.username).toBe(MEMBER_USERNAME);
    expect(original.body.checklist.map((i: { done: boolean }) => i.done)).toEqual([true, false]);
  });

  test("from the task screen, the copy opens as its own task", async ({ page, request }) => {
    await dressTheOriginal(request);
    await signIn(page);
    await page.goto(taskUrl(SIBLING_TASK_NUMBER));
    await expect(page.getByLabel("Task title")).toHaveValue(SIBLING_TASK_TITLE);

    const posted = page.waitForRequest(
      (req) => req.method() === "POST" && req.url().endsWith("/tasks")
    );
    const created = taskCreated(page);
    await page.getByRole("button", { name: "Duplicate", exact: true }).click();
    // The same contract as the board's menu, from the other place that sends it
    const body = (await posted).postDataJSON();
    expect(body.title).toBe(`Copy of ${SIBLING_TASK_TITLE}`);
    for (const left of ["status", "assignee", "sprint", "agent"]) {
      expect(body, `a copy must not send ${left}`).not.toHaveProperty(left);
    }
    expect((await created).status()).toBe(201);

    await expect(page).toHaveURL(new RegExp(`${taskUrl(NEXT_TASK_NUMBER)}$`));
    // One editor, and no dialog over it: BP-521 turned the push into a document load, so the
    // intercepting modal is neither drawn on top of the copy nor left armed behind it.
    await expect(page.getByLabel("Task title")).toHaveCount(1);
    await expect(page.getByLabel("Task title")).toHaveValue(`Copy of ${SIBLING_TASK_TITLE}`);
    await expect(page.getByRole("dialog")).toHaveCount(0);

    const stored = await readTask(request, NEXT_TASK_NUMBER);
    expect(stored.body).toMatchObject({ status: "planned", priority: "high", assignee: null });
    expect(stored.body.checklist.map((i: { done: boolean }) => i.done)).toEqual([false, false]);
  });

  // BP-526: "Copy of " prepended with no clamp meant any original 193 characters or longer — a
  // length the product had already accepted on save — pushed the copy's title past the 200-char
  // cap, and the server refused the duplicate outright with a generic error.
  test("a title at the old cutoff still duplicates, clamped to the cap", async ({ page, request }) => {
    const longTitle = "A".repeat(193);
    const renamed = await request.put(`/api/projects/${PROJECT_ID}/tasks/${SIBLING_TASK_ID}`, {
      headers: ADMIN_AUTH,
      data: { title: longTitle },
    });
    expect(renamed.status(), await renamed.text()).toBe(200);

    await openBoard(page);
    const created = taskCreated(page);
    const menu = await openMenuOn(page, SIBLING_TASK_NUMBER);
    await menu.getByRole("button", { name: "Duplicate", exact: true }).click();
    expect((await created).status()).toBe(201);
    await expectToast(page, "Task duplicated");

    const stored = await readTask(request, NEXT_TASK_NUMBER);
    expect(stored.body.title).toHaveLength(200);
    expect(stored.body.title).toBe(`Copy of ${longTitle}`.slice(0, 200));
  });
});

test.describe("delete", () => {
  test("from the card's menu: Cancel keeps the task, Delete removes it", async ({
    page,
    request,
  }) => {
    await openBoard(page);

    await test.step("cancelling the dialog deletes nothing", async () => {
      const menu = await openMenuOn(page, FINISHED_TASK_NUMBER);
      await menu.getByRole("button", { name: "Delete", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: /^Delete [A-Z][A-Z0-9]*-\d+\?$/ });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("its comments and its history are removed. This can't be undone.");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toBeHidden();

      await expect(card(page, FINISHED_TASK_NUMBER)).toBeVisible();
      expect((await readTask(request, FINISHED_TASK_NUMBER)).status).toBe(200);
    });

    await test.step("confirming removes it from the board and from the API", async () => {
      const deleted = taskWrite(page, "DELETE", FINISHED_TASK_ID);
      const menu = await openMenuOn(page, FINISHED_TASK_NUMBER);
      await menu.getByRole("button", { name: "Delete", exact: true }).click();
      await page.getByRole("dialog", { name: /^Delete [A-Z][A-Z0-9]*-\d+\?$/ }).getByRole("button", { name: "Delete" }).click();
      expect((await deleted).status()).toBe(200);

      await expectToast(page, "Task deleted");
      // Tight, here and below: the ten-second poll would drop the card on its own, and the
      // board's own removal is what is under test
      await expect(card(page, FINISHED_TASK_NUMBER)).toHaveCount(0, { timeout: 1_000 });
      await expect(page.locator(CARDS)).toHaveCount(SEEDED_TASKS - 1, { timeout: 1_000 });
      expect((await readTask(request, FINISHED_TASK_NUMBER)).status).toBe(404);
    });
  });

  /**
   * BP-527. The dialog rendered without a `loading` prop, so the confirm button stayed clickable
   * for the whole round trip: a double click fired two DELETEs, the first succeeding and the
   * second landing on an already-gone task — answering 404 and toasting a failure right after the
   * success toast, reporting a failed delete for a task that no longer existed.
   */
  test("a double click sends one DELETE, not two, and no false failure toast", async ({
    page,
    request,
  }) => {
    await openBoard(page);

    let deleteRequests = 0;
    await page.route(`**/api/projects/*/tasks/${FINISHED_TASK_ID}`, async (route) => {
      if (route.request().method() !== "DELETE") return route.continue();
      deleteRequests += 1;
      // Held open long enough that the dialog is still disabled when the double click's second
      // half lands — without this margin a fast local response could close the window on its own
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.continue();
    });

    const menu = await openMenuOn(page, FINISHED_TASK_NUMBER);
    await menu.getByRole("button", { name: "Delete", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: /^Delete [A-Z][A-Z0-9]*-\d+\?$/ });

    const deleted = taskWrite(page, "DELETE", FINISHED_TASK_ID);
    await dialog.getByRole("button", { name: "Delete", exact: true }).dblclick();
    // The guard showing itself while the request is in flight — the same wiring as bulk delete
    await expect(dialog.getByRole("button", { name: "Deleting…" })).toBeDisabled();
    expect((await deleted).status()).toBe(200);

    expect(deleteRequests).toBe(1);
    await expect.poll(() => recordedToasts(page)).toEqual(["Task deleted"]);
    await expect(card(page, FINISHED_TASK_NUMBER)).toHaveCount(0, { timeout: 1_000 });
    expect((await readTask(request, FINISHED_TASK_NUMBER)).status).toBe(404);
  });

  /**
   * BP-556, found by the independent review of BP-527. The confirm button was gated on `loading`
   * but Cancel and the dialog's own close (backdrop/Escape) were not — a person could dismiss the
   * dialog while the DELETE was still in flight, and a failure landing afterwards toasted with
   * nothing on screen to connect it to.
   */
  test("Cancel and Escape are refused while the delete is in flight, so a later failure still has a dialog to land on", async ({
    page,
    request,
  }) => {
    await openBoard(page);

    await page.route(`**/api/projects/*/tasks/${FINISHED_TASK_ID}`, async (route) => {
      if (route.request().method() !== "DELETE") return route.continue();
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.fulfill({ status: 500, body: "{}" });
    });

    const requestSent = page.waitForRequest(
      (req) => req.method() === "DELETE" && req.url().endsWith(`/tasks/${FINISHED_TASK_ID}`)
    );
    const deleted = taskWrite(page, "DELETE", FINISHED_TASK_ID);
    const menu = await openMenuOn(page, FINISHED_TASK_NUMBER);
    await menu.getByRole("button", { name: "Delete", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: /^Delete [A-Z][A-Z0-9]*-\d+\?$/ });
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await requestSent;

    // In flight: neither the button nor the keyboard escape hatch can dismiss it
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();

    expect((await deleted).status()).toBe(500);
    // Settled on its own — the dialog closes itself once there is something to report
    await expect(dialog).toBeHidden();
    await expectToast(page, "Failed to delete task");
    await expect(card(page, FINISHED_TASK_NUMBER)).toBeVisible();
    expect((await readTask(request, FINISHED_TASK_NUMBER)).status).toBe(200);
  });

  test("from the task screen: the rail's button, naming the task", async ({ page, request }) => {
    await signIn(page);
    await page.goto(taskUrl(FINISHED_TASK_NUMBER));
    await expect(page.getByLabel("Task title")).toHaveValue(FINISHED_TASK_TITLE);

    await page.getByRole("button", { name: "Delete Task" }).click();
    const dialog = page.getByRole("dialog", { name: /^Delete [A-Z][A-Z0-9]*-\d+\?$/ });
    await expect(dialog).toHaveAccessibleName(`Delete ${PROJECT_KEY}-${FINISHED_TASK_NUMBER}?`);
    await expect(dialog).toContainText(`"${FINISHED_TASK_TITLE}", its comments and its history are removed.`);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`${taskUrl(FINISHED_TASK_NUMBER)}$`));
    expect((await readTask(request, FINISHED_TASK_NUMBER)).status).toBe(200);

    const deleted = taskWrite(page, "DELETE", FINISHED_TASK_ID);
    await page.getByRole("button", { name: "Delete Task" }).click();
    await dialog.getByRole("button", { name: "Delete" }).click();
    expect((await deleted).status()).toBe(200);

    // Gone, and the screen that showed it goes with it: the board loads without it
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_KEY}$`));
    await expect(page.locator(CARDS)).toHaveCount(SEEDED_TASKS - 1);
    await expect(card(page, FINISHED_TASK_NUMBER)).toHaveCount(0);
    expect((await readTask(request, FINISHED_TASK_NUMBER)).status).toBe(404);
  });

  test("from the task screen on a narrow window: the More actions menu", async ({
    page,
    request,
  }) => {
    // Below lg the property rail — and its Delete — is not on the screen; the top bar's menu
    // carries the action until there is room
    await page.setViewportSize({ width: 900, height: 800 });
    await signIn(page);
    await page.goto(taskUrl(DECOY_TASK_NUMBER));
    await expect(page.getByLabel("Task title")).toBeVisible();

    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("option", { name: "Delete Task" }).click();
    const dialog = page.getByRole("dialog", { name: /^Delete [A-Z][A-Z0-9]*-\d+\?$/ });
    await expect(dialog).toContainText(`${PROJECT_KEY}-${DECOY_TASK_NUMBER}`);

    const deleted = taskWrite(page, "DELETE", DECOY_TASK_ID);
    await dialog.getByRole("button", { name: "Delete" }).click();
    expect((await deleted).status()).toBe(200);
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_KEY}$`));
    await expect(page.locator(CARDS)).toHaveCount(SEEDED_TASKS - 1);
    expect((await readTask(request, DECOY_TASK_NUMBER)).status).toBe(404);
  });

  /**
   * BP-337. A delete takes strictly more off a worker than a move does — the task, not just the
   * column — so it asks separately, and "Delete Anyway" is the person's force. The first dialog
   * is the ordinary one; the server's 409 is what turns it into the second.
   */
  test("a task a worker holds is kept until a person says Delete anyway", async ({
    page,
    request,
  }) => {
    // The 2s window below is a fifth of the poll's period, not proof the board removed it (BP-712)
    await silenceBoardPoll(page);
    await openBoard(page);
    const heldWording = `${HELD_TASK_KEY} is being executed by ${WORKER_NAME} (phase ${RUN_PHASE}). Deleting it takes the task off that worker`;

    await test.step("the refusal becomes a second question, and Cancel keeps the task", async () => {
      const refused = taskWrite(page, "DELETE", HELD_TASK_ID);
      const menu = await openMenuOn(page, HELD_TASK_NUMBER);
      await menu.getByRole("button", { name: "Delete", exact: true }).click();
      await page.getByRole("dialog", { name: /^Delete [A-Z][A-Z0-9]*-\d+\?$/ }).getByRole("button", { name: "Delete" }).click();
      expect((await refused).status()).toBe(409);

      const held = page.getByRole("dialog", { name: "This Task Is Being Executed" });
      await expect(held).toContainText(heldWording);
      await held.getByRole("button", { name: "Cancel" }).click();
      await expect(held).toBeHidden();

      await expect(card(page, HELD_TASK_NUMBER)).toBeVisible();
      expect((await readTask(request, HELD_TASK_NUMBER)).status).toBe(200);
      // Still held, not merely still there
      expect((await storedExecution(HELD_TASK_ID))?.runId).toBe("e2e-run-0001");
    });

    await test.step("Delete anyway is the force, and the task is gone", async () => {
      const refused = taskWrite(page, "DELETE", HELD_TASK_ID);
      const menu = await openMenuOn(page, HELD_TASK_NUMBER);
      await menu.getByRole("button", { name: "Delete", exact: true }).click();
      await page.getByRole("dialog", { name: /^Delete [A-Z][A-Z0-9]*-\d+\?$/ }).getByRole("button", { name: "Delete" }).click();
      expect((await refused).status()).toBe(409);

      const forced = page.waitForResponse(
        (res) =>
          res.request().method() === "DELETE" &&
          res.url().endsWith(`/tasks/${HELD_TASK_ID}`) &&
          res.request().postDataJSON()?.force === true
      );
      await page
        .getByRole("dialog", { name: "This Task Is Being Executed" })
        .getByRole("button", { name: "Delete Anyway" })
        .click();
      expect((await forced).status()).toBe(200);

      await expectToast(page, "Task deleted");
      await expect(card(page, HELD_TASK_NUMBER)).toHaveCount(0, { timeout: 2_000 });
      expect((await readTask(request, HELD_TASK_NUMBER)).status).toBe(404);
    });
  });
});

test.describe("bulk delete", () => {
  test("names the count, and Cancel keeps every selected task", async ({ page, request }) => {
    await openBoard(page);
    await select(page, [SIBLING_TASK_NUMBER, FINISHED_TASK_NUMBER]);

    const menu = await openMenuOn(page, SIBLING_TASK_NUMBER);
    await expect(menu).toContainText("2 tasks selected");
    await menu.getByRole("button", { name: "Delete 2 Tasks", exact: true }).click();

    const dialog = page.getByRole("dialog", { name: /^Delete \d+ Tasks\?$/ });
    await expect(dialog).toHaveAccessibleName("Delete 2 Tasks?");
    await expect(dialog).toContainText("They are removed with their comments and history.");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    await expect(page.locator(CARDS)).toHaveCount(SEEDED_TASKS);
    expect((await readTask(request, SIBLING_TASK_NUMBER)).status).toBe(200);
    expect((await readTask(request, FINISHED_TASK_NUMBER)).status).toBe(200);

    // The control: confirmed, both go, and the selection is spent
    const deletes = [
      taskWrite(page, "DELETE", SIBLING_TASK_ID),
      taskWrite(page, "DELETE", FINISHED_TASK_ID),
    ];
    await (await openMenuOn(page, SIBLING_TASK_NUMBER))
      .getByRole("button", { name: "Delete 2 Tasks", exact: true })
      .click();
    await dialog.getByRole("button", { name: "Delete 2 Tasks", exact: true }).click();
    for (const res of await Promise.all(deletes)) expect(res.status()).toBe(200);

    await expectToast(page, "Deleted 2 tasks");
    await expect(page.locator(CARDS)).toHaveCount(SEEDED_TASKS - 2, { timeout: 1_000 });
    expect((await readTask(request, SIBLING_TASK_NUMBER)).status).toBe(404);
    expect((await readTask(request, FINISHED_TASK_NUMBER)).status).toBe(404);
    await expect(page.getByRole("button", { name: "Select", exact: true })).toBeVisible();
  });

  test("a held task in the selection is reported by name and kept", async ({ page, request }) => {
    await openBoard(page);
    await select(page, [HELD_TASK_NUMBER, DECOY_TASK_NUMBER]);

    const refused = taskWrite(page, "DELETE", HELD_TASK_ID);
    const deleted = taskWrite(page, "DELETE", DECOY_TASK_ID);
    await (await openMenuOn(page, DECOY_TASK_NUMBER))
      .getByRole("button", { name: "Delete 2 Tasks", exact: true })
      .click();
    await page
      .getByRole("dialog", { name: /^Delete \d+ Tasks\?$/ })
      .getByRole("button", { name: "Delete 2 Tasks", exact: true })
      .click();
    expect((await refused).status()).toBe(409);
    expect((await deleted).status()).toBe(200);

    await expectToast(page, `Deleted 1 of 2. ${HELD_TASK_KEY} being executed by a worker.`);
    await expect(card(page, HELD_TASK_NUMBER)).toBeVisible();
    await expect(card(page, DECOY_TASK_NUMBER)).toHaveCount(0, { timeout: 1_000 });
    expect((await readTask(request, HELD_TASK_NUMBER)).status).toBe(200);
    expect((await readTask(request, DECOY_TASK_NUMBER)).status).toBe(404);
    expect((await storedExecution(HELD_TASK_ID))?.runId).toBe("e2e-run-0001");
  });
});

test.describe("sprints from the card menu", () => {
  const PLANNED_CARDS = SEEDED_TASKS + 3;
  const scopedUrl = `${boardUrl}?sprint=${PLANNING_SPRINT_ID}`;

  test.beforeEach(async () => {
    await seedSprintPlanning();
  });

  test("bulk Move to sprint, and a single card in and out again", async ({ page, request }) => {
    await openBoard(page, PLANNED_CARDS);

    await test.step("two selected cards move together", async () => {
      await select(page, [SIBLING_TASK_NUMBER, FINISHED_TASK_NUMBER]);
      const writes = [
        taskWrite(page, "PUT", SIBLING_TASK_ID),
        taskWrite(page, "PUT", FINISHED_TASK_ID),
      ];
      const menu = await openMenuOn(page, SIBLING_TASK_NUMBER);
      await menu.getByRole("button", { name: new RegExp(`^${PLANNING_SPRINT_NAME}`) }).click();
      for (const res of await Promise.all(writes)) expect(res.status()).toBe(200);

      await expectToast(page, `Moved 2 tasks to ${PLANNING_SPRINT_NAME}`);
      expect((await readTask(request, SIBLING_TASK_NUMBER)).body.sprint).toBe(String(PLANNING_SPRINT_ID));
      expect((await readTask(request, FINISHED_TASK_NUMBER)).body.sprint).toBe(String(PLANNING_SPRINT_ID));
      await expect(page.getByRole("button", { name: "Select", exact: true })).toBeVisible();
    });

    await test.step("one card into the sprint", async () => {
      const written = taskWrite(page, "PUT", PLANNING_BACKLOG_TASK_ID);
      const menu = await openMenuOn(page, PLANNING_BACKLOG_TASK_NUMBER);
      await menu.getByRole("button", { name: new RegExp(`^${PLANNING_SPRINT_NAME}`) }).click();
      expect((await written).status()).toBe(200);
      await expectToast(page, `Moved to ${PLANNING_SPRINT_NAME}`);
      expect((await readTask(request, PLANNING_BACKLOG_TASK_NUMBER)).body.sprint).toBe(
        String(PLANNING_SPRINT_ID)
      );
    });

    await test.step("and out again", async () => {
      const written = taskWrite(page, "PUT", PLANNING_BACKLOG_TASK_ID);
      const menu = await openMenuOn(page, PLANNING_BACKLOG_TASK_NUMBER);
      await menu.getByRole("button", { name: "Remove From Sprint" }).click();
      expect((await written).status()).toBe(200);
      await expectToast(page, "Moved to backlog");
      expect((await readTask(request, PLANNING_BACKLOG_TASK_NUMBER)).body.sprint).toBeNull();
      // Unscoped, the card stays on the board
      await expect(card(page, PLANNING_BACKLOG_TASK_NUMBER)).toBeVisible();
    });
  });

  /**
   * BP-528. handleBulkSprint ran the per-task PUTs through Promise.all inside a try/catch: the
   * first rejection skipped applySprintChange and the toast entirely, even for the task whose PUT
   * had already landed server-side — and left the selection standing as if nothing had happened.
   */
  test("one task's PUT failing does not hide the other's success, and the selection clears", async ({
    page,
    request,
  }) => {
    await openBoard(page, PLANNED_CARDS);
    await select(page, [SIBLING_TASK_NUMBER, FINISHED_TASK_NUMBER]);

    await page.route(`**/api/projects/*/tasks/${FINISHED_TASK_ID}`, (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      return route.fulfill({ status: 500, body: "{}" });
    });

    const succeeded = taskWrite(page, "PUT", SIBLING_TASK_ID);
    const failed = taskWrite(page, "PUT", FINISHED_TASK_ID);
    const menu = await openMenuOn(page, SIBLING_TASK_NUMBER);
    await menu.getByRole("button", { name: new RegExp(`^${PLANNING_SPRINT_NAME}`) }).click();
    expect((await succeeded).status()).toBe(200);
    expect((await failed).status()).toBe(500);

    await expectToast(page, `Moved 1 of 2 to ${PLANNING_SPRINT_NAME}`);
    // The move that already landed is kept, not thrown away with the one that didn't
    expect((await readTask(request, SIBLING_TASK_NUMBER)).body.sprint).toBe(String(PLANNING_SPRINT_ID));
    expect((await readTask(request, FINISHED_TASK_NUMBER)).body.sprint).toBeNull();
    // Spent either way — a person is not left re-selecting the same two tasks to retry
    await expect(page.getByRole("button", { name: "Select", exact: true })).toBeVisible();
  });

  /**
   * BP-528, continued. The unscoped test above cannot tell whether applySprintChange received
   * the fulfilled ids or the rejected ones — an unscoped board renders identically either way.
   * Scoped to the sprint the two disagree: only a task that actually left it may vanish.
   */
  test("on a board scoped to the sprint, only the task whose PUT actually landed leaves it", async ({
    page,
    request,
  }) => {
    await signIn(page);
    await page.goto(scopedUrl);
    await expect(page.getByRole("heading", { name: PROJECT_NAME })).toBeVisible();
    await expect(page.locator(CARDS)).toHaveCount(2);
    await recordToasts(page);

    await select(page, [PLANNING_SPRINT_TASK_NUMBER, PLANNING_SPRINT_DONE_TASK_NUMBER]);
    await page.route(`**/api/projects/*/tasks/${PLANNING_SPRINT_DONE_TASK_ID}`, (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      return route.fulfill({ status: 500, body: "{}" });
    });

    const succeeded = taskWrite(page, "PUT", PLANNING_SPRINT_TASK_ID);
    const failed = taskWrite(page, "PUT", PLANNING_SPRINT_DONE_TASK_ID);
    const menu = await openMenuOn(page, PLANNING_SPRINT_DONE_TASK_NUMBER);
    await menu.getByRole("button", { name: "Remove From Sprint" }).click();
    expect((await succeeded).status()).toBe(200);
    expect((await failed).status()).toBe(500);

    await expectToast(page, "Moved 1 of 2 to backlog");
    // Tight on purpose: the board's own ten-second poll would eventually drop the succeeded
    // card too, which would let a wrong id slip past this assertion unnoticed
    await expect(card(page, PLANNING_SPRINT_TASK_NUMBER)).toHaveCount(0, { timeout: 1_000 });
    // A one-shot count, not toBeVisible/toHaveCount's retry: the failed task's card is only
    // ever removed optimistically, by the same code path a wrong id would also take — by the
    // time the assertion above resolves, that path has already run, so a retrying assertion here
    // would just wait out the ten-second poll putting a wrongly-removed card back and pass anyway
    expect(await card(page, PLANNING_SPRINT_DONE_TASK_NUMBER).count()).toBe(1);

    expect((await readTask(request, PLANNING_SPRINT_TASK_NUMBER)).body.sprint).toBeNull();
    expect((await readTask(request, PLANNING_SPRINT_DONE_TASK_NUMBER)).body.sprint).toBe(
      String(PLANNING_SPRINT_ID)
    );
    await expect(page.getByRole("button", { name: "Select", exact: true })).toBeVisible();
  });

  test("on a board scoped to the sprint, a card removed from it leaves the board", async ({
    page,
    request,
  }) => {
    // A third card in the sprint, so a single removal and a two-card selection can both happen
    const joined = await request.put(`/api/projects/${PROJECT_ID}/tasks/${SIBLING_TASK_ID}`, {
      headers: ADMIN_AUTH,
      data: { sprint: String(PLANNING_SPRINT_ID) },
    });
    expect(joined.status(), await joined.text()).toBe(200);

    await signIn(page);
    await page.goto(scopedUrl);
    await expect(page.getByRole("heading", { name: PROJECT_NAME })).toBeVisible();
    // Only the sprint's three tasks: the backlog one and the rest of the seed are elsewhere
    await expect(page.locator(CARDS)).toHaveCount(3);
    await recordToasts(page);

    await test.step("a single card", async () => {
      const written = taskWrite(page, "PUT", SIBLING_TASK_ID);
      const menu = await openMenuOn(page, SIBLING_TASK_NUMBER);
      await menu.getByRole("button", { name: "Remove From Sprint" }).click();
      expect((await written).status()).toBe(200);
      await expectToast(page, "Moved to backlog");

      // Tight on purpose: the board also polls every ten seconds and would drop the card on its
      // own, so a patient wait here would pass with the board's own removal deleted
      await expect(card(page, SIBLING_TASK_NUMBER)).toHaveCount(0, { timeout: 1_000 });
      await expect(page.locator(CARDS)).toHaveCount(2, { timeout: 1_000 });
      expect((await readTask(request, SIBLING_TASK_NUMBER)).body.sprint).toBeNull();
    });

    await test.step("a selection, through the bulk path", async () => {
      await select(page, [PLANNING_SPRINT_TASK_NUMBER, PLANNING_SPRINT_DONE_TASK_NUMBER]);
      const writes = [
        taskWrite(page, "PUT", PLANNING_SPRINT_TASK_ID),
        taskWrite(page, "PUT", PLANNING_SPRINT_DONE_TASK_ID),
      ];
      const menu = await openMenuOn(page, PLANNING_SPRINT_DONE_TASK_NUMBER);
      await expect(menu).toContainText("2 tasks selected");
      await menu.getByRole("button", { name: "Remove From Sprint" }).click();
      for (const res of await Promise.all(writes)) expect(res.status()).toBe(200);
      await expectToast(page, "Moved 2 tasks to backlog");

      await expect(page.locator(CARDS)).toHaveCount(0, { timeout: 1_000 });
      expect((await readTask(request, PLANNING_SPRINT_TASK_NUMBER)).body.sprint).toBeNull();
      expect((await readTask(request, PLANNING_SPRINT_DONE_TASK_NUMBER)).body.sprint).toBeNull();
    });

    // Back on the unscoped board, all three are still tasks
    await page.goto(boardUrl);
    await expect(card(page, SIBLING_TASK_NUMBER)).toBeVisible();
    await expect(card(page, PLANNING_SPRINT_TASK_NUMBER)).toBeVisible();
    await expect(card(page, PLANNING_SPRINT_DONE_TASK_NUMBER)).toBeVisible();
  });
});

// BP-529. The sibling scenario the block above never hits: a task whose sprint already closed,
// on a board with no open sprint left to pair it with. "Move to Sprint" has nothing to offer —
// that part is right — but that used to take "Remove From Sprint" down with it, which is exactly
// the button this task needs.
test.describe("a sprint that closed with the task still in it", () => {
  test.beforeEach(async () => {
    await seedTaskInCompletedSprint();
  });

  test("Remove from sprint is offered even though there is no open sprint to move to", async ({
    page,
    request,
  }) => {
    await openBoard(page, SEEDED_TASKS + 1);

    const menu = await openMenuOn(page, STRANDED_TASK_NUMBER);
    await expect(menu.getByText("Move to Sprint")).toHaveCount(0);
    const removeButton = menu.getByRole("button", { name: "Remove From Sprint" });
    await expect(removeButton).toBeVisible();

    const written = taskWrite(page, "PUT", STRANDED_TASK_ID);
    await removeButton.click();
    expect((await written).status()).toBe(200);
    await expectToast(page, "Moved to backlog");

    expect((await readTask(request, STRANDED_TASK_NUMBER)).body.sprint).toBeNull();
  });
});

test.describe("selecting without opening", () => {
  test("shift-click selects a card, and Escape lets it go", async ({ page }) => {
    await openBoard(page);

    await card(page, SIBLING_TASK_NUMBER).click({ modifiers: ["Shift"] });
    await expect(page.getByRole("button", { name: "Select (1)" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_KEY}$`));
    // Nor did the anchor open anywhere else
    expect(page.context().pages()).toHaveLength(1);

    await card(page, FINISHED_TASK_NUMBER).click({ modifiers: ["Shift"] });
    await expect(page.getByRole("button", { name: "Select (2)" })).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Select", exact: true })).toBeVisible();

    // The control: a plain click opens the task
    await card(page, SIBLING_TASK_NUMBER).click();
    await expect(page).toHaveURL(new RegExp(`${taskUrl(SIBLING_TASK_NUMBER)}$`));
  });

  test("ctrl-click selects a list row", async ({ page }) => {
    await openBoard(page);
    await page.getByRole("button", { name: "List", exact: true }).click();
    const row = page.locator("tr", { hasText: SIBLING_TASK_TITLE });
    await expect(row).toBeVisible();

    const title = row.getByText(SIBLING_TASK_TITLE);
    await title.click({ modifiers: ["ControlOrMeta"] });
    await expect(page.getByRole("button", { name: "Select (1)" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_KEY}$`));

    await title.click({ modifiers: ["ControlOrMeta"] });
    await expect(page.getByRole("button", { name: "Select", exact: true })).toBeVisible();

    // The control
    await title.click();
    await expect(page).toHaveURL(new RegExp(`${taskUrl(SIBLING_TASK_NUMBER)}$`));
  });
});

test.describe("keyboard", () => {
  test("the shortcuts the help dialog advertises do what it says", async ({ page }) => {
    await openBoard(page);

    await test.step("? opens the help, and ? closes it again", async () => {
      const help = page.getByRole("heading", { name: "Keyboard Shortcuts" });
      await page.keyboard.press("?");
      await expect(help).toBeVisible();
      await expect(page.getByText("Close dialogs / clear selection")).toBeVisible();
      await page.keyboard.press("?");
      await expect(help).toHaveCount(0);
    });

    await test.step("n opens the new task form", async () => {
      await page.keyboard.press("n");
      const dialog = page.getByRole("dialog", { name: "New Task" });
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Close dialog" }).click();
      await expect(dialog).toBeHidden();
    });

    await test.step("v switches the view, r reloads it", async () => {
      await page.keyboard.press("v");
      await expect(page.getByRole("button", { name: "List", exact: true })).toHaveAttribute("aria-current", "true");
      await expect(page.locator("tr", { hasText: SIBLING_TASK_TITLE })).toBeVisible();

      // Two seconds, not the default thirty: the board polls every ten, and a poll's response
      // is indistinguishable from the one the key is supposed to cause
      const reloaded = page.waitForResponse(
        (res) => res.request().method() === "GET" && /\/api\/projects\/[^/]+\/tasks/.test(res.url()),
        { timeout: 2_000 }
      );
      await page.keyboard.press("r");
      expect([200, 304]).toContain((await reloaded).status());

      await page.keyboard.press("v");
      await expect(page.getByRole("button", { name: "Board", exact: true })).toHaveAttribute("aria-current", "true");
      await expect(boardColumn(page, "in_progress")).toBeVisible();
    });
  });

  /**
   * The help lists "Esc — Close dialogs", and for a while it did not: the board's own Escape
   * handler re-rendered on every press and the help's listener was re-subscribed in the middle of
   * the dispatch, so it never saw the key. This test asserted that limit until BP-522 fixed it,
   * and going red is how the fix was noticed. `e2e/shortcut-help-escape.spec.ts` carries the rest
   * of that surface — the modal, the confirm, the context menu and `?`.
   */
  test("Escape closes the help", async ({ page }) => {
    await openBoard(page);
    const help = page.getByRole("heading", { name: "Keyboard Shortcuts" });
    await page.keyboard.press("?");
    await expect(help).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(help).toHaveCount(0);
  });

  test("Space opens the focused card, k walks back, and a modifier click opens a new tab", async ({
    page,
  }) => {
    await openBoard(page);

    await card(page, SIBLING_TASK_NUMBER).focus();
    await page.keyboard.press("Space");
    await expect(page).toHaveURL(new RegExp(`${taskUrl(SIBLING_TASK_NUMBER)}$`));

    await page.goto(boardUrl);
    await expect(page.locator(CARDS)).toHaveCount(SEEDED_TASKS);
    await page.keyboard.press("v");
    await page.keyboard.press("j");
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    await expect(page.locator("tr.ring-2")).toHaveCount(1);
    await expect(page.locator("tbody tr").first()).toHaveClass(/ring-2/);
    await page.keyboard.press("v");

    // Chromium sometimes drops a background tab's first frameNavigated, and Playwright then never
    // emits its "page" event (BP-823). The tab's document request is made by the browser either way.
    const fromBoard = (request: Request) => {
      try {
        return request.frame().page() === page;
      } catch {
        return false;
      }
    };
    const tabDocuments: Request[] = [];
    await page.context().route(`**${taskUrl(SIBLING_TASK_NUMBER)}`, (route) => {
      const request = route.request();
      if (request.resourceType() === "document" && !fromBoard(request)) tabDocuments.push(request);
      return route.continue();
    });

    // ⌘/Ctrl-click and a middle click leave the board where it is and open the card elsewhere
    const clicks = [{ modifiers: ["ControlOrMeta" as const] }, { button: "middle" as const }];
    for (const [i, how] of clicks.entries()) {
      await card(page, SIBLING_TASK_NUMBER).click(how);
      await expect.poll(() => tabDocuments.length).toBe(i + 1);
      await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_KEY}$`));
    }
  });

  /**
   * The board's Enter listens on `document` and opens whichever task j/k focused; a card's own
   * Enter opens that card. Both can be true at once — a card focused with Tab while j has focused
   * another — and TaskCard stops the native event so only its own wins. Removing that stop makes
   * this land on the j-focused task instead.
   */
  test("Enter on a focused card opens that card, not the one j focused", async ({ page }) => {
    await openBoard(page);

    // Which task j focuses first is the list's business; ask it
    await page.keyboard.press("v");
    await page.keyboard.press("j");
    const first = await focusedRowTaskNumber(page);
    expect([HELD_TASK_NUMBER, DECOY_TASK_NUMBER, SIBLING_TASK_NUMBER, FINISHED_TASK_NUMBER]).toContain(first);

    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`${taskUrl(first)}$`));

    await page.goto(boardUrl);
    // The view mode is remembered, so this comes back as the list; the seam is a card's
    await page.getByRole("button", { name: "Board", exact: true }).click();
    await expect(page.locator(CARDS)).toHaveCount(SEEDED_TASKS);
    await page.keyboard.press("j");

    const other = first === SIBLING_TASK_NUMBER ? FINISHED_TASK_NUMBER : SIBLING_TASK_NUMBER;
    await card(page, other).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`${taskUrl(other)}$`));

    // Shift+Enter is the keyboard's shift-click: the focused card joins the selection and nothing
    // opens. Last, because once a selection exists a plain Enter selects too, by design.
    await page.goto(boardUrl);
    await expect(page.locator(CARDS)).toHaveCount(SEEDED_TASKS);
    await card(page, other).focus();
    await page.keyboard.press("Shift+Enter");
    await expect(page.getByRole("button", { name: "Select (1)" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_KEY}$`));
  });

  /**
   * BP-544. j/k used to move `focusedTaskIndex` in either view, and Enter navigated to wherever
   * it landed — but only the list draws a ring around the focused row; the board drew nothing, so
   * j moved an invisible cursor and Enter jumped to whatever task it silently landed on.
   */
  test("j/k/Enter are inert on the board — the cursor they move is only ever drawn in the list", async ({
    page,
  }) => {
    await openBoard(page);
    await expect(page.getByRole("button", { name: "Board", exact: true })).toHaveAttribute(
      "aria-current",
      "true"
    );

    await page.keyboard.press("j");
    await page.keyboard.press("j");
    await page.keyboard.press("k");
    await page.keyboard.press("Enter");
    // A one-shot check after a settle, not a retrying matcher: the URL already matches before
    // Enter is even pressed, so toHaveURL would pass on its first poll and never see a
    // navigation that lands a tick later — measured at ~5ms, so 1s is a comfortable margin
    await page.waitForTimeout(1_000);
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_KEY}$`));
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator(CARDS)).toHaveCount(SEEDED_TASKS);

    // The control: the same keys, in the list, move a visible cursor and Enter opens it
    await page.getByRole("button", { name: "List", exact: true }).click();
    await page.keyboard.press("j");
    const focused = await focusedRowTaskNumber(page);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`${taskUrl(focused)}$`));
  });

  /**
   * BP-654. The PM chat is on screen without being a layer — deliberately, so the board underneath
   * stays usable — and `openLayerCount()` therefore does not see it. Measured before the fix, on
   * production code: with the chat open, `n` opened New Task over it and Escape cleared the board's
   * selection while the chat stayed put, which is a person losing a selection they cannot see go.
   *
   * The tag guard BP-477 pinned never applied here: the focus after clicking the launcher was on
   * the launcher, and clicking the panel's header lands on nothing focusable at all. Two separate
   * parts of the fix answer those two paths, so both are driven below — the first version of this
   * test only drove one of them, and a mutation proved it by staying green.
   */
  test("the chat owns its keys, and Escape dismisses it rather than the board's selection", async ({
    page,
  }) => {
    await openBoard(page);
    await select(page, [SIBLING_TASK_NUMBER]);

    await page.getByRole("button", { name: "Open PM chat" }).click();
    const panel = page.getByTestId("pm-chat-panel");
    await expect(panel).toBeVisible();

    // Straight after opening, with nothing clicked inside it: this is the panel's focus-on-open,
    // and without it the focus sits on the launcher, which is the board's
    await test.step("the panel has the focus, and n does nothing there", async () => {
      await expect(panel).toBeFocused();
      await page.keyboard.press("n");
      await page.waitForTimeout(1_000);
      await expect(page.getByRole("dialog", { name: "New Task" })).toHaveCount(0);
    });

    await test.step("v, r and n do nothing after a click that lands on nothing focusable", async () => {
      // The case the first version of this fix got wrong, and the one the bug was reported from:
      // the header is not focusable, so without the panel's own `tabIndex={-1}` this click leaves
      // the focus outside the panel and every key below is read as the board's again
      await page.locator("#pm-chat-panel-title").click();
      await expect(panel).toBeFocused();

      // `r` goes first so that no modal this step opens can be what silences it. What actually
      // stops a broken build reaching here is the step above — its `n` opens NewTaskModal, and the
      // click at the top of this step then times out on the overlay — so the order is insurance
      // for the day that changes, not today's guard. Measured both ways by a reviewer.
      // The window opens on a poll that has just landed: `usePollWhileVisible`
      // is a fixed 10s interval, so the next request is ~10s minus latency away, and 2s of
      // silence inside that gap means the key did nothing.
      const tasksRead = (res: Response) =>
        res.request().method() === "GET" && /\/api\/projects\/[^/]+\/tasks(\?|$)/.test(res.url());
      await page.waitForResponse(tasksRead);
      const reloaded = page
        .waitForResponse(tasksRead, { timeout: 2_000 })
        .then(() => "read")
        .catch(() => "silent");
      await page.keyboard.press("r");
      expect(await reloaded).toBe("silent");

      await page.keyboard.press("v");
      await page.keyboard.press("n");
      await page.waitForTimeout(1_000);
      await expect(page.locator("table")).toHaveCount(0);
      await expect(page.getByRole("dialog", { name: "New Task" })).toHaveCount(0);
    });

    // The keyboard way out of the panel, measured by a reviewer on the first version of this fix:
    // the panel has no focus trap on purpose, so Tab walks out of it onto the launcher, which sits
    // outside the panel. While the chat is open that button is still the chat's.
    await test.step("and Tab out of the panel lands somewhere that is still the chat's", async () => {
      const launcher = page.getByTestId("pm-chat-launcher");
      await expect(async () => {
        await page.keyboard.press("Tab");
        await expect(launcher).toBeFocused({ timeout: 250 });
      }).toPass({ timeout: 5_000 });

      await page.keyboard.press("n");
      await page.waitForTimeout(1_000);
      await expect(page.getByRole("dialog", { name: "New Task" })).toHaveCount(0);
      await expect(panel).toBeVisible();
    });

    await test.step("Escape closes the chat from there too, and the selection survives it", async () => {
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Select (1)" })).toBeVisible();
    });

    // The control, and a regression the first version of this fix introduced: the focus comes back
    // to the launcher, which is the board's page again — a shortcut pressed there must land
    await test.step("and the board has its keys back, on the launcher the focus returned to", async () => {
      await expect(page.getByTestId("pm-chat-launcher")).toBeFocused();
      await page.keyboard.press("n");
      await expect(page.getByRole("dialog", { name: "New Task" })).toBeVisible();
    });
  });

  /**
   * BP-477. The handler's first line returns for an `INPUT`, `TEXTAREA` or `SELECT` target, and
   * all three are reachable on this board, so all three are driven here: the search box
   * (`BoardFilters.tsx:397`), the sort dropdown inline in the toolbar (`:634`) and the PM chat
   * composer (`PmChat.tsx:654`), which this fixture reaches because `seed()` enables the agent.
   * None of them is a registered layer, so the *next* line of the handler refuses none of them —
   * measured, twice, after twice guessing the opposite.
   *
   * Nothing in the suite covered this already. `fill()` sets a value without dispatching a key at
   * all, and of the three specs that do type character by character, one types into the ⌘K palette
   * over a board — refused by that next line, on a different ground — and the other two type on
   * `/projects/:key/tasks/1` and `/search`, where this handler is not mounted at all.
   *
   * `v` leads the four keys, and the order is load-bearing under mutation rather than decoration:
   * `n` opens NewTaskModal, which *is* a registered layer, so a run that let `n` through would
   * have the next line refuse everything after it and the view would never flip. Measured — with
   * `v` last, the table assertion below passed against the very mutation it is here to catch.
   */
  test("the shortcuts are inert while a field has focus", async ({ page }) => {
    const KEYS = ["v", "r", "n", "?"] as const;
    const TYPED = KEYS.join("");

    await openBoard(page);

    await test.step("typed into the search box, the letters type", async () => {
      const search = page.getByPlaceholder(/^Search tasks/);
      for (const key of KEYS) await search.press(key);

      // The typed value is what proves the keys were delivered — without it a selector that found
      // nothing would report the same silence as a working guard. It is also why nothing settles
      // here, and the reason is a happens-after rather than a race: `keydown` finishes dispatching
      // before the browser inserts the character and fires `input`, which is the event React turns
      // into the change. So any shortcut these four keys could fire has already run by the time
      // the box reads them back. Two properties hold that up — the field is controlled, and every
      // branch these four keys can reach calls preventDefault (Escape's does not, which is why
      // the claim is scoped to them), so in a broken build the character never arrives at all and
      // this assertion fails on its own.
      await expect(search).toHaveValue(TYPED);
      await expect(page.getByRole("dialog", { name: "New Task" })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Keyboard Shortcuts" })).toHaveCount(0);
      await expect(page.locator("table")).toHaveCount(0);
      await search.fill("");
    });

    await test.step("held by the sort dropdown, they do nothing at all", async () => {
      const sortBy = page.getByLabel("Sort tasks by");
      await sortBy.focus();
      const before = await sortBy.inputValue();

      for (const key of KEYS) await page.keyboard.press(key);

      // A select has no typed value to watch, so this one settles instead. No option on this
      // dropdown begins with any of those letters, so the browser's own type-ahead moves nothing
      // either — the value is a control against the keys having gone somewhere else entirely.
      await page.waitForTimeout(1_000);
      expect(await sortBy.inputValue()).toBe(before);
      // `v` leads, and this is where it would show: the list renders a table, the board does not.
      // First of the three, so a run that lets the keys through says so in the failure rather than
      // naming whatever the key after it opened.
      await expect(page.locator("table")).toHaveCount(0);
      await expect(page.getByRole("dialog", { name: "New Task" })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Keyboard Shortcuts" })).toHaveCount(0);
    });

    await test.step("held by the PM chat composer, they type there too", async () => {
      // Asserted rather than merely clicked: the launcher is withheld when a project has no PM
      // agent (`PmChatWidget.tsx:33`), so a seed or an env that turned it off would take this step
      // with it — loudly here, instead of leaving a tag untested behind a green tick
      const launcher = page.getByRole("button", { name: "Open PM chat" });
      await expect(launcher).toBeVisible();
      await launcher.click();
      const composer = page.getByTestId("pm-chat-panel").locator("textarea");
      await expect(composer).toBeVisible();

      for (const key of KEYS) await composer.press(key);

      // The composer is React-controlled like the search box, so its value is the delivered-key
      // signal here as well — no settle needed
      await expect(composer).toHaveValue(TYPED);
      await expect(page.getByRole("dialog", { name: "New Task" })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Keyboard Shortcuts" })).toHaveCount(0);
      await expect(page.locator("table")).toHaveCount(0);

      await page.getByRole("button", { name: "Close PM chat" }).click();
      await expect(page.getByTestId("pm-chat-panel")).toHaveCount(0);
    });

    // The control for both: the same key, with no field holding it
    await page.getByRole("heading", { name: PROJECT_NAME }).click();
    await page.keyboard.press("?");
    await expect(page.getByRole("heading", { name: "Keyboard Shortcuts" })).toBeVisible();
  });
});

test.describe("a board with nothing on it, and one that would not load", () => {
  test("an empty board offers the first task, and the empty state goes with it", async ({
    page,
    request,
  }) => {
    await seedSecondProject();
    // Otherwise the poll draws the new card with the board's reload after a create deleted (BP-712)
    await silenceBoardPoll(page);
    await signIn(page);
    await page.goto(`/projects/${SECOND_PROJECT_KEY}`);
    await expect(page.getByRole("heading", { name: SECOND_PROJECT_NAME })).toBeVisible();
    await expect(page.getByText("No tasks yet")).toBeVisible();

    await page.getByRole("button", { name: "Create Task" }).click();
    const dialog = page.getByRole("dialog", { name: "New Task" });
    await dialog.getByLabel("Title").fill("First on this board");
    const created = taskCreated(page);
    await dialog.getByRole("button", { name: "Create Task" }).click();
    expect((await created).status()).toBe(201);

    await expect(page.locator(CARDS)).toHaveCount(1);
    await expect(page.locator(CARDS)).toContainText("First on this board");
    await expect(page.getByText("No tasks yet")).toHaveCount(0);

    const listed = await request.get(`/api/projects/${SECOND_PROJECT_KEY}/tasks`, { headers: ADMIN_AUTH });
    expect((await listed.json()).map((t: { title: string }) => t.title)).toEqual(["First on this board"]);
  });

  test("when the board cannot load, Retry loads it", async ({ page }) => {
    await signIn(page);

    // The project request fails until Retry is pressed. The board polls every ten seconds, so a
    // failure that cleared itself would let the poll do Retry's job and leave the button unproven.
    let failing = true;
    await page.route(`**/api/projects/${PROJECT_KEY}`, (route) =>
      failing ? route.fulfill({ status: 500, body: "{}" }) : route.continue()
    );

    await page.goto(boardUrl);
    await expect(page.getByText("Failed to load this board.")).toBeVisible();
    await expect(page.getByRole("heading", { name: PROJECT_NAME })).toHaveCount(0);

    failing = false;
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByRole("heading", { name: PROJECT_NAME })).toBeVisible();
    await expect(page.locator(CARDS)).toHaveCount(SEEDED_TASKS);
    await expect(page.getByText("Failed to load this board.")).toHaveCount(0);
  });
});
