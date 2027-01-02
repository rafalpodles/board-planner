import { test, expect, type Locator, type Page, type Response } from "@playwright/test";
import { ADMIN_AUTH, SAME_ORIGIN } from "./api";
import {
  ADMIN_PASSWORD,
  ADMIN_USERNAME,
  LIFECYCLE_BACKLOG_DONE_TASK_NUMBER,
  LIFECYCLE_BACKLOG_DONE_TASK_TITLE,
  LIFECYCLE_CURRENT_GOAL,
  LIFECYCLE_CURRENT_ID,
  LIFECYCLE_CURRENT_NAME,
  LIFECYCLE_FINISHED_TASK_NUMBER,
  LIFECYCLE_PAST_ONE_DELIVERED,
  LIFECYCLE_OLDEST_CLOSED_NAME,
  LIFECYCLE_PAST_ONE_ID,
  LIFECYCLE_PAST_ONE_NAME,
  LIFECYCLE_PAST_TWO_DELIVERED,
  LIFECYCLE_PAST_TWO_NAME,
  LIFECYCLE_PLANNED_ID,
  LIFECYCLE_PLANNED_NAME,
  LIFECYCLE_UNFINISHED_TASK_NUMBER,
  PROJECT_KEY,
  demoteDoneColumn,
  seed,
  seedOlderCompletedSprints,
  seedSprintLifecycle,
  storedSprint,
  storedTaskSprint,
} from "./seed";
import { signIn as arriveSignedIn } from "./session";
import { expectToast, recordToasts } from "./toasts";
import { cutBoardSignal } from "./board-poll";

/**
 * BP-389. Sprints away from the planning drag, which is e2e/sprint-planning.spec.ts: creating,
 * editing, activating, closing and deleting one through the screens, the velocity chart on totals
 * a real aggregation produced, and the selected sprint surviving a reload.
 *
 * `column-roles.spec.ts` already closes a sprint **by API**, including on a board whose done-role
 * column is called something else. Nothing here repeats that. What does belong here is the case
 * the two tickets meet on: a board with no done-role column at all, closed from the screen — every
 * task counts as unfinished then, the one sitting in the column still labelled Done included.
 *
 * That case leans on the planning backlog rather than on the header's counts, and deliberately: the
 * counts agree with `GET /sprints` whatever the browser thinks, so a page that stopped reasoning
 * about roles and echoed the server would satisfy them. Which backlog tasks are *offered* is the one
 * thing on that board only the browser decides (BP-441).
 *
 * Give this run its own database and port block; the fixture empties whatever it is pointed at:
 *   E2E_PORT=4060 PM_STUB_PORT=4061 WEBHOOK_RECEIVER_PORT=4063 \
 *   E2E_MONGODB_URI=mongodb://localhost:27017/bp389_e2e npx playwright test e2e/sprints-ui.spec.ts
 *
 * Every assertion about a write is taken from the database rather than from the screen it was made
 * on: a name that only ever existed in React state would look identical to one that was saved.
 * The one describe that does not is the last, on the board's keyboard shortcuts: what it watches
 * is a browser preference and a dialog, and neither reaches the server at all.
 */

const sprintsUrl = `/projects/${PROJECT_KEY}/sprints`;
const tasksPath = `/api/projects/${PROJECT_KEY}/tasks`;
const boardApiPrefix = `/api/projects/${PROJECT_KEY}/`;

const signIn = arriveSignedIn;

function sprintList(page: Page): Locator {
  return page.getByRole("navigation", { name: "Sprint list" });
}

/** A row in the sprint list; its accessible name carries the counts too ("Sprint 7 1/2"). */
function sprintRow(page: Page, name: string): Locator {
  return sprintList(page).getByRole("button", { name: new RegExp(`^${name}\\b`) });
}

function selectedSprintName(page: Page): Locator {
  return page.getByTestId("sprint-name");
}

function statusBadge(page: Page): Locator {
  return page.getByTestId("sprint-status");
}

function progress(page: Page): Locator {
  return page.getByTestId("sprint-progress");
}

function planningBacklog(page: Page): Locator {
  return page.getByTestId("planning-pane-backlog");
}

/** The planning view, which a completed sprint does not offer — hence always on a live one. */
async function openPlanning(page: Page, sprintId: string) {
  await page.goto(`${sprintsUrl}?sprint=${sprintId}&view=planning`);
  await expect(planningBacklog(page)).toBeVisible();
  await expect(planningBacklog(page).getByText("Loading…")).toHaveCount(0);
}

/** The board's own GET /sprints poll is constant, so a write is matched by method. */
function sprintWrite(page: Page, method: "POST" | "PUT" | "DELETE"): Promise<Response> {
  return page.waitForResponse(
    (r) =>
      r.request().method() === method &&
      new URL(r.url()).pathname.startsWith(`/api/projects/${PROJECT_KEY}/sprints`)
  );
}

async function openSprints(page: Page, query = "") {
  await page.goto(`${sprintsUrl}${query}`);
  await expect(selectedSprintName(page)).toBeVisible();
}

test.beforeEach(async () => {
  await seed();
  await seedSprintLifecycle();
});
test.beforeEach(({ page }) => cutBoardSignal(page));

test.describe("creating and editing a sprint from the form", () => {
  test("creates the sprint that was typed, and the board it lands on is the server's", async ({
    page,
    request,
  }) => {
    await signIn(page);
    await openSprints(page);

    await page.getByRole("button", { name: "New Sprint" }).click();
    const form = page.getByRole("dialog", { name: "New Sprint" });

    // Computed in the browser from the sprints it just fetched: "Sprint 8" is the latest-ending
    // one, and "Sprint 12" is the highest-numbered. Reading 13 here would mean the suggestion
    // follows whichever number is biggest rather than whichever sprint runs last.
    await expect(form.getByLabel("Name")).toHaveValue("Sprint 9");

    const startInput = form.locator('input[type="date"]').first();
    const endInput = form.locator('input[type="date"]').nth(1);
    const suggestedEnd = await endInput.inputValue();

    await test.step("choosing a duration moves the end date, without touching the start", async () => {
      const suggestedStart = await startInput.inputValue();
      await form.locator("select").selectOption("7");
      await expect(endInput).not.toHaveValue(suggestedEnd);
      expect(await startInput.inputValue()).toBe(suggestedStart);
      const span =
        (Date.parse(`${await endInput.inputValue()}T00:00:00Z`) -
          Date.parse(`${suggestedStart}T00:00:00Z`)) /
        86_400_000;
      expect(span).toBe(7);
      await expect(form.getByText("7 days")).toBeVisible();
    });

    const startDate = await startInput.inputValue();
    const endDate = await endInput.inputValue();
    await form.getByLabel("Name").fill("Sprint Zeppelin");
    await form.getByLabel("Goal (Optional)").fill("Moor the airship");

    const created = sprintWrite(page, "POST");
    await form.getByRole("button", { name: "Create" }).click();
    expect((await created).status()).toBe(201);

    await test.step("it joins the planned sprints in the list", async () => {
      await expect(
        sprintList(page).getByRole("group", { name: "Planned" }).getByRole("button", {
          name: /^Sprint Zeppelin/,
        })
      ).toBeVisible();
    });

    await test.step("the server holds the name, goal and both dates", async () => {
      const response = await request.get(`/api/projects/${PROJECT_KEY}/sprints`, {
        headers: ADMIN_AUTH,
      });
      expect(response.status()).toBe(200);
      const stored = (await response.json()).find(
        (s: { name: string }) => s.name === "Sprint Zeppelin"
      );
      expect(stored, "the new sprint is missing from the server's own list").toBeTruthy();
      expect(stored.goal).toBe("Moor the airship");
      expect(stored.status).toBe("planned");
      expect(String(stored.startDate)).toContain(startDate);
      expect(String(stored.endDate)).toContain(endDate);
    });

    await test.step("and a reload finds it there, not only in this tab's state", async () => {
      await page.reload();
      await expect(sprintRow(page, "Sprint Zeppelin")).toBeVisible();
    });
  });

  /**
   * BP-565, the shape BP-556 fixed one dialog at a time. `saving` reached the submit button and
   * nothing else, so the scrim, Escape and the header × could dismiss the form mid-POST — and the
   * failure toast then landed with no dialog on screen, and the typed sprint gone with it.
   *
   * Driven here rather than in the unit test because the gap was never in Modal alone: it was that
   * no caller could reach the three ways out Modal owns.
   */
  test("the form cannot be dismissed while its save is in flight, and comes back when it fails", async ({
    page,
  }) => {
    await signIn(page);
    await openSprints(page);
    await recordToasts(page);

    // Held long enough to click at, then refused: a save that succeeds closes the form on its own,
    // which would hide whether the refusal ever lifted.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(`**/api/projects/${PROJECT_KEY}/sprints`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await held;
      await route.fulfill({ status: 500, body: "{}" });
    });

    await page.getByRole("button", { name: "New Sprint" }).click();
    const form = page.getByRole("dialog", { name: "New Sprint" });
    await form.getByLabel("Name").fill("Sprint Hindenburg");

    const sent = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === `/api/projects/${PROJECT_KEY}/sprints`
    );
    await form.getByRole("button", { name: "Create" }).click();
    await sent;

    // A dismissal is a React state update from a native listener, so asserting "still there" in the
    // same tick would pass on its first poll even if the gate were gone. Two frames is where that
    // update has landed if it is going to.
    const painted = () =>
      page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          )
      );

    await test.step("all three of the dialog's own ways out refuse", async () => {
      // Playwright reads aria-disabled on a button as disabled, which is also why the click below
      // has to be dispatched rather than performed: a plain click() waits for it to become enabled.
      await expect(form.getByRole("button", { name: "Close dialog" })).toBeDisabled();
      await expect(form).toHaveAttribute("aria-busy", "true");
      await expect(form.getByRole("button", { name: "Cancel" })).toBeDisabled();

      await page.keyboard.press("Escape");
      await painted();
      await expect(form).toBeVisible();

      // Beside the dialog, which is the one nothing but Modal could ever have gated
      await page.mouse.click(5, 5);
      await painted();
      await expect(form).toBeVisible();

      await form.getByRole("button", { name: "Close dialog" }).dispatchEvent("click");
      await painted();
      await expect(form).toBeVisible();
      await expect(form.getByLabel("Name")).toHaveValue("Sprint Hindenburg");
    });

    release();
    await expectToast(page, "Failed to save sprint");

    await test.step("and the failure leaves a dialog to land on, still dismissable", async () => {
      await expect(form).toBeVisible();
      await expect(form.getByRole("button", { name: "Close dialog" })).toBeEnabled();
      await page.keyboard.press("Escape");
      await expect(form).toBeHidden();
    });
  });

  test("editing renames the sprint on the server, goal included, and leaves its dates alone", async ({
    page,
  }) => {
    await signIn(page);
    await openSprints(page);
    await expect(selectedSprintName(page)).toHaveText(LIFECYCLE_CURRENT_NAME);
    const before = await storedSprint(LIFECYCLE_CURRENT_ID);

    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Edit Sprint" });
    await expect(form.getByLabel("Name")).toHaveValue(LIFECYCLE_CURRENT_NAME);
    await expect(form.getByLabel("Goal (Optional)")).toHaveValue(LIFECYCLE_CURRENT_GOAL);

    await form.getByLabel("Name").fill("Sprint 7 — mast week");
    await form.getByLabel("Goal (Optional)").fill("Raise the mast");
    const saved = sprintWrite(page, "PUT");
    await form.getByRole("button", { name: "Update" }).click();
    expect((await saved).status()).toBe(200);

    await expect(selectedSprintName(page)).toHaveText("Sprint 7 — mast week");

    const after = await storedSprint(LIFECYCLE_CURRENT_ID);
    expect(after?.name).toBe("Sprint 7 — mast week");
    expect(after?.goal).toBe("Raise the mast");
    // The form re-submits both dates on every edit, through a round trip that drops the time of
    // day. The day itself must survive: a rename that walks a sprint's dates is a real bug.
    const day = (value: unknown) => new Date(String(value)).toISOString().substring(0, 10);
    expect(day(after?.startDate)).toBe(day(before?.startDate));
    expect(day(after?.endDate)).toBe(day(before?.endDate));

    await page.reload();
    await expect(selectedSprintName(page)).toHaveText("Sprint 7 — mast week");
  });

  test("activating a planned sprint closes the one that was running", async ({ page }) => {
    await signIn(page);
    await openSprints(page, `?sprint=${LIFECYCLE_PLANNED_ID}`);

    await expect(selectedSprintName(page)).toHaveText(LIFECYCLE_PLANNED_NAME);
    await expect(statusBadge(page)).toHaveText("Planned");

    const activated = sprintWrite(page, "PUT");
    await page.getByRole("button", { name: "Activate" }).click();
    expect((await activated).status()).toBe(200);

    await expect(statusBadge(page)).toHaveText("Active");
    // Only one sprint runs at a time, and the server says so by *completing* the other one — a
    // side effect nothing on this screen announces, so the list is where a person meets it
    await expect(
      sprintList(page)
        .getByRole("group", { name: "Completed" })
        .getByRole("button", { name: new RegExp(`^${LIFECYCLE_CURRENT_NAME}\\b`) })
    ).toBeVisible();
    // Three closed sprints is OLDER_COMPLETED_THRESHOLD exactly; a fourth would hide one of them
    // behind this disclosure and the assertion above would read as a product bug
    await expect(sprintList(page).getByRole("button", { name: /^Show \d+ Older/ })).toHaveCount(0);

    expect((await storedSprint(LIFECYCLE_PLANNED_ID))?.status).toBe("active");
    expect((await storedSprint(LIFECYCLE_CURRENT_ID))?.status).toBe("completed");
  });

  test("deleting a sprint asks first, and returns its tasks to the backlog", async ({ page }) => {
    await signIn(page);
    await openSprints(page);

    await test.step("cancelling leaves the sprint and its tasks exactly where they were", async () => {
      await page.getByRole("button", { name: `Delete sprint ${LIFECYCLE_CURRENT_NAME}` }).click();
      const confirm = page.getByRole("dialog", { name: "Delete Sprint" });
      await expect(confirm).toHaveAccessibleName(`Delete Sprint "${LIFECYCLE_CURRENT_NAME}"?`);
      await expect(confirm).toContainText("Its tasks stay where they are, outside any sprint.");
      await confirm.getByRole("button", { name: "Cancel" }).click();
      await expect(confirm).toHaveCount(0);
      expect((await storedSprint(LIFECYCLE_CURRENT_ID))?.name).toBe(LIFECYCLE_CURRENT_NAME);
      expect(await storedTaskSprint(LIFECYCLE_UNFINISHED_TASK_NUMBER)).toBe(
        String(LIFECYCLE_CURRENT_ID)
      );
    });

    await page.getByRole("button", { name: `Delete sprint ${LIFECYCLE_CURRENT_NAME}` }).click();
    const deleted = sprintWrite(page, "DELETE");
    await page
      .getByRole("dialog", { name: "Delete Sprint" })
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    expect((await deleted).status()).toBe(200);

    expect(await storedSprint(LIFECYCLE_CURRENT_ID)).toBeNull();
    // Both of them, done and undone alike: a deleted sprint keeps nobody's work
    expect(await storedTaskSprint(LIFECYCLE_FINISHED_TASK_NUMBER)).toBeNull();
    expect(await storedTaskSprint(LIFECYCLE_UNFINISHED_TASK_NUMBER)).toBeNull();

    await page.reload();
    await expect(sprintRow(page, LIFECYCLE_CURRENT_NAME)).toHaveCount(0);
  });

  // BP-247: deleting a sprint is the board owner's, as deleting a field, category or template is
  test("a member is offered Edit but no Delete, and the server refuses the delete anyway", async ({ page }) => {
    await signIn(page, "member");
    await openSprints(page);

    await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: `Delete sprint ${LIFECYCLE_CURRENT_NAME}` })).toHaveCount(0);

    const refused = await page.request.delete(`/api/projects/${PROJECT_KEY}/sprints/${LIFECYCLE_CURRENT_ID}`, {
      headers: SAME_ORIGIN,
    });
    expect(refused.status()).toBe(403);
    expect(await refused.json()).toEqual({ error: "Forbidden" });
    expect((await storedSprint(LIFECYCLE_CURRENT_ID))?.name).toBe(LIFECYCLE_CURRENT_NAME);
  });
});

// BP-1028. Three native date fields in a phone's dialog were about a hundred pixels each, and a
// date that reads "/12/2030" is a date nobody can check. The width a date needs is what it gets on
// a desktop, so that is the measure, not a number written down here.
test.describe("the sprint form at phone width", () => {
  test("shows each date at least as wide as it is on a desktop, stacked inside the dialog", async ({
    page,
  }) => {
    await signIn(page);
    await openSprints(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole("button", { name: "New Sprint" }).click();
    const form = page.getByRole("dialog", { name: "New Sprint" });
    await expect(form).toBeVisible();

    const boxes = async () => {
      const start = (await form.getByLabel("Start Date").boundingBox())!;
      const end = (await form.getByLabel("End Date").boundingBox())!;
      const duration = (await form.getByLabel("Duration").boundingBox())!;
      const dialog = (await form.boundingBox())!;
      return { start, end, duration, dialog };
    };
    const desktop = await boxes();
    // The control for the rule below: on a desktop the two dates share a row
    expect(Math.abs(desktop.start.y - desktop.end.y)).toBeLessThan(2);
    // And the three controls of that row are one height: the dates are the same field as the
    // dialog's others, not a bare input a third shorter than the select beside it
    expect(Math.abs(desktop.start.height - desktop.duration.height)).toBeLessThan(1);
    expect(Math.abs(desktop.end.height - desktop.duration.height)).toBeLessThan(1);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(async () => {
      const phone = await boxes();
      expect(phone.start.width).toBeGreaterThanOrEqual(desktop.start.width);
      expect(phone.end.width).toBeGreaterThanOrEqual(desktop.end.width);
      for (const box of [phone.start, phone.end]) {
        expect(box.x).toBeGreaterThanOrEqual(phone.dialog.x);
        expect(box.x + box.width).toBeLessThanOrEqual(phone.dialog.x + phone.dialog.width + 1);
      }
      expect(phone.end.y).toBeGreaterThan(phone.start.y);
    }).toPass({ timeout: 5_000 });
  });
});

test.describe("closing a sprint from the header", () => {
  test("the dialog counts what is unfinished, and Move to Backlog leaves the finished task behind", async ({
    page,
  }) => {
    await signIn(page);
    await openSprints(page);
    await expect(progress(page)).toHaveText("1/2");
    // The control for the two absences asserted after the close
    await expect(page.getByRole("button", { name: "Planning", exact: true })).toHaveCount(1);

    await page.getByRole("button", { name: "Complete", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Complete Sprint" });
    await expect(dialog).toContainText(`Completing ${LIFECYCLE_CURRENT_NAME}`);
    await expect(dialog).toContainText("There is 1 incomplete task");

    const closed = sprintWrite(page, "PUT");
    await dialog.getByRole("button", { name: "Move to Backlog" }).click();
    expect((await closed).status()).toBe(200);

    await test.step("the sprint reads as finished and offers nothing further to do to it", async () => {
      await expect(statusBadge(page)).toHaveText("Completed");
      await expect(page.getByRole("button", { name: "Complete", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Planning", exact: true })).toHaveCount(0);
    });

    await test.step("only the unfinished task went back to the backlog", async () => {
      expect(await storedTaskSprint(LIFECYCLE_UNFINISHED_TASK_NUMBER)).toBeNull();
      expect(await storedTaskSprint(LIFECYCLE_FINISHED_TASK_NUMBER)).toBe(
        String(LIFECYCLE_CURRENT_ID)
      );
      expect((await storedSprint(LIFECYCLE_CURRENT_ID))?.status).toBe("completed");
    });

    await page.reload();
    await expect(statusBadge(page)).toHaveText("Completed");
  });

  test("Keep in Sprint closes it without moving anything", async ({ page }) => {
    await signIn(page);
    await openSprints(page);

    const closed = sprintWrite(page, "PUT");
    await page.getByRole("button", { name: "Complete", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Complete Sprint" })
      .getByRole("button", { name: "Keep in Sprint" })
      .click();
    expect((await closed).status()).toBe(200);

    await expect(statusBadge(page)).toHaveText("Completed");
    // The control for the test above: the same close, the other button, and the unfinished task
    // that moved there stays where it was
    expect(await storedTaskSprint(LIFECYCLE_UNFINISHED_TASK_NUMBER)).toBe(
      String(LIFECYCLE_CURRENT_ID)
    );
    expect(await storedTaskSprint(LIFECYCLE_FINISHED_TASK_NUMBER)).toBe(
      String(LIFECYCLE_CURRENT_ID)
    );
    expect((await storedSprint(LIFECYCLE_CURRENT_ID))?.status).toBe("completed");
  });

  test("a task in a done column is kept out of the planning backlog", async ({ page }) => {
    await signIn(page);
    await openPlanning(page, String(LIFECYCLE_CURRENT_ID));

    // The control for the board below. The server hands the browser every task with no sprint,
    // this one included; leaving it out is PlanningView's own reading of the column's role.
    await expect(planningBacklog(page)).not.toContainText(LIFECYCLE_BACKLOG_DONE_TASK_TITLE);
    await expect(
      planningBacklog(page).locator(
        `a[href="/projects/${PROJECT_KEY}/tasks/${LIFECYCLE_BACKLOG_DONE_TASK_NUMBER}"]`
      )
    ).toHaveCount(0);
    // Not an empty pane mistaken for a filtered one
    await expect(planningBacklog(page).locator("a[href*='/tasks/']").first()).toBeVisible();
  });

  test("on a board with no done column, nothing counts as finished and everything is swept out", async ({
    page,
  }) => {
    await demoteDoneColumn();
    await signIn(page);

    await test.step("the planning backlog offers the task in the column labelled Done", async () => {
      await openPlanning(page, String(LIFECYCLE_CURRENT_ID));
      await expect(
        planningBacklog(page).locator(
          `a[href="/projects/${PROJECT_KEY}/tasks/${LIFECYCLE_BACKLOG_DONE_TASK_NUMBER}"]`
        )
      ).toBeVisible();
    });

    await openSprints(page);
    // Since BP-311 the header says why it cannot count rather than printing 0/2, which was a
    // statement about the sprint where the truth is about the board
    await expect(page.getByTestId("sprint-progress-unmeasurable")).toHaveText(
      /no Done column/i
    );
    await expect(progress(page)).toHaveCount(0);

    await page.getByRole("button", { name: "Complete", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Complete Sprint" });
    await expect(dialog).toContainText("There are 2 incomplete tasks");

    const closed = sprintWrite(page, "PUT");
    await dialog.getByRole("button", { name: "Move to Backlog" }).click();
    expect((await closed).status()).toBe(200);

    expect(await storedTaskSprint(LIFECYCLE_UNFINISHED_TASK_NUMBER)).toBeNull();
    expect(await storedTaskSprint(LIFECYCLE_FINISHED_TASK_NUMBER)).toBeNull();
    expect((await storedSprint(LIFECYCLE_CURRENT_ID))?.status).toBe("completed");
  });
});

test.describe("velocity", () => {
  test("plots what each completed sprint delivered, oldest first", async ({ page }) => {
    await signIn(page);
    await openSprints(page);

    await page.getByRole("button", { name: "Velocity" }).click();
    const chart = page.getByRole("img", { name: /^Velocity across completed sprints/ });
    // Sprint 5 also carries an unfinished task worth 4, so 8 here is *delivered* points rather
    // than committed ones — the aggregation's $cond, which no fixture of one task can tell apart
    await expect(chart).toHaveAttribute(
      "aria-label",
      `Velocity across completed sprints: ${LIFECYCLE_PAST_ONE_NAME} ${LIFECYCLE_PAST_ONE_DELIVERED}, ${LIFECYCLE_PAST_TWO_NAME} ${LIFECYCLE_PAST_TWO_DELIVERED}`
    );

    await test.step("and the bars are drawn to those numbers, not to equal heights", async () => {
      const bars = chart.locator("rect");
      await expect(bars).toHaveCount(2);
      const heights = await bars.evaluateAll((nodes) =>
        nodes.map((node) => Number(node.getAttribute("height")))
      );
      // Measured against each other rather than against BAR_TRACK_PX, which is a cosmetic choice
      expect(heights[0] / heights[1]).toBe(
        LIFECYCLE_PAST_ONE_DELIVERED / LIFECYCLE_PAST_TWO_DELIVERED
      );
    });
  });

  test("with a single completed sprint the button is still offered and says why there is no chart", async ({
    page,
    request,
  }) => {
    // Reopened through the API rather than reseeded: this is the same board, one sprint short
    const reopened = await request.put(
      `/api/projects/${PROJECT_KEY}/sprints/${LIFECYCLE_PAST_ONE_ID}`,
      { headers: ADMIN_AUTH, data: { status: "planned" } }
    );
    expect(reopened.status()).toBe(200);

    await signIn(page);
    await openSprints(page);

    // One completed sprint is enough for the page to offer the chart, and not enough to draw one
    await page.getByRole("button", { name: "Velocity" }).click();
    await expect(
      page.getByText("Velocity appears once there are two completed sprints.")
    ).toBeVisible();
    await expect(page.getByRole("img", { name: /^Velocity across/ })).toHaveCount(0);
  });
});

test.describe("which sprint the page opens on", () => {
  test("a picked sprint survives a reload; an unpicked page opens on the active one", async ({
    page,
  }) => {
    await signIn(page);
    await page.goto(sprintsUrl);

    await test.step("with nothing asked for, the running sprint is the one shown", async () => {
      await expect(selectedSprintName(page)).toHaveText(LIFECYCLE_CURRENT_NAME);
      await expect(page).toHaveURL(new RegExp(`sprint=${LIFECYCLE_CURRENT_ID}`));
    });

    await sprintRow(page, LIFECYCLE_PAST_ONE_NAME).click();
    await expect(selectedSprintName(page)).toHaveText(LIFECYCLE_PAST_ONE_NAME);
    await expect(page).toHaveURL(new RegExp(`sprint=${LIFECYCLE_PAST_ONE_ID}`));

    await page.reload();
    await expect(selectedSprintName(page)).toHaveText(LIFECYCLE_PAST_ONE_NAME);
    await expect(sprintRow(page, LIFECYCLE_PAST_ONE_NAME)).toHaveAttribute("aria-current", "true");
  });

  test("a malformed sprint id in the URL is never asked for, and falls back", async ({ page }) => {
    await signIn(page);

    // Two guards stand between a bad bookmark and the database: this page validates the id against
    // the sprints it fetched before it scopes anything to it, and the tasks endpoint refuses a
    // value that is not an ObjectId with a 400. The second is why nothing here watches for a 500 —
    // what is watched instead is the first: any refusal at all means the page asked anyway.
    const answered: string[] = [];
    const refused: string[] = [];
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (!url.pathname.startsWith(boardApiPrefix)) return;
      answered.push(`${response.status()} ${url.pathname}${url.search}`);
      if (response.status() >= 400) refused.push(`${response.status()} ${url.pathname}${url.search}`);
    });

    await openSprints(page, "?sprint=not-a-real-sprint");

    await expect(selectedSprintName(page)).toHaveText(LIFECYCLE_CURRENT_NAME);
    await expect(page).toHaveURL(new RegExp(`sprint=${LIFECYCLE_CURRENT_ID}`));

    // The positive control: the page did fetch this board's tasks, and it asked for the sprint it
    // fell back to. Without it an empty `refused` would also be what a listener watching the wrong
    // path, or a page that fetched nothing at all, looks like.
    const taskFetches = answered.filter((entry) => entry.includes(tasksPath));
    expect(taskFetches.length).toBeGreaterThan(0);
    for (const entry of taskFetches) {
      expect(entry).toContain(`sprint=${LIFECYCLE_CURRENT_ID}`);
    }
    expect(refused).toEqual([]);
  });

  test("a well-formed id for a sprint that is gone falls back to the active one", async ({
    page,
  }) => {
    // The other half of a stale bookmark: this one passes every validation and simply is not on
    // the board any more, so nothing refuses it — resolveSelectedSprint is the only thing that can
    const deleted = String(LIFECYCLE_PAST_ONE_ID).replace(/.$/, "9");
    expect(deleted).not.toBe(String(LIFECYCLE_PAST_ONE_ID));

    await signIn(page);
    // Not through openSprints: a page that accepted the id renders a spinner for ever, and the
    // helper would time out on a locator instead of naming the fallback that failed
    await page.goto(`${sprintsUrl}?sprint=${deleted}`);

    await expect(page).toHaveURL(new RegExp(`sprint=${LIFECYCLE_CURRENT_ID}`));
    await expect(selectedSprintName(page)).toHaveText(LIFECYCLE_CURRENT_NAME);
  });
});

/**
 * BP-477. This page pins the view mode (`pinViewMode="board"`) and turns the board read-only once
 * the sprint has completed, and both are read inside the board's keyboard handler rather than by
 * any control — so pressing the key is the only way to watch them here.
 *
 * What each of these two tests is worth differs, and the difference is worth stating. The V test
 * pins the handler's `!pinViewMode` branch and nothing else does. The N test does **not** pin the
 * handler's `!readOnly` branch: readOnly withholds the modal at the render too
 * (`ProjectBoardView.tsx:452`), so this test stays green with that branch deleted — measured. It
 * is here for what a person meets, whichever of the two refusals produces it; the branch itself is
 * pinned by "does not even ask for the new-task modal on the n shortcut" in
 * `ProjectBoardView.test.tsx`, which watches the call.
 *
 * `e2e/board-irreversible.spec.ts` covers what these keys do on an ordinary board. This is the
 * screen on which they must not. `e2e/shortcut-help-a11y.spec.ts` covers the other half of the
 * same pair — that the help dialog stops *advertising* both keys here — and it builds the screen
 * from `seedTaskInCompletedSprint()`, which leaves no open sprint. This fixture is the lifecycle
 * one because the refusal is only worth anything beside the control: the same key, the same
 * screen, a sprint that is still running.
 */
test.describe("the board shortcuts on a pinned, sometimes read-only board", () => {
  const boardUrl = `/projects/${PROJECT_KEY}`;
  const storedViewMode = (page: Page) =>
    page.evaluate((key) => localStorage.getItem(`view-mode:${key}`), PROJECT_KEY);

  test("V leaves the project board's stored view alone", async ({ page }) => {
    await signIn(page);
    await openSprints(page, `?sprint=${LIFECYCLE_CURRENT_ID}`);
    await expect(page.getByTestId("column-in_progress")).toBeVisible();

    await page.locator("body").press("v");

    // This page renders the same either way — what the unguarded branch writes is the *project
    // board's* stored preference, and that is invisible until the board is opened again. Read
    // once after a settle rather than with a retrying matcher: the value is already what this
    // asserts before the key is pressed, so a matcher would pass on its first poll.
    await page.waitForTimeout(1_000);
    expect(await storedViewMode(page)).not.toBe("list");

    await page.goto(boardUrl);
    await expect(page.getByRole("button", { name: "Board", exact: true })).toHaveAttribute(
      "aria-current",
      "true"
    );

    // The control: the same key, on the board that pins nothing
    await page.locator("body").press("v");
    await expect(page.getByRole("button", { name: "List", exact: true })).toHaveAttribute(
      "aria-current",
      "true"
    );
    expect(await storedViewMode(page)).toBe("list");
  });

  test("N is refused on a completed sprint and offered on a live one", async ({ page }) => {
    await signIn(page);
    await openSprints(page, `?sprint=${LIFECYCLE_PAST_ONE_ID}`);
    await expect(statusBadge(page)).toHaveText("Completed");
    // The badge is SprintHeader's and is painted before the board behind the `tasksLoaded` gate
    // (`sprints/page.tsx:172`); waiting for a column is waiting for the handler to be listening,
    // without which the silence below would prove nothing
    await expect(page.getByTestId("column-done")).toBeVisible();

    await page.locator("body").press("n");
    await page.waitForTimeout(1_000);
    await expect(page.getByRole("dialog", { name: "New Task" })).toHaveCount(0);

    // The first control, for the silence: the handler is mounted on this board and did see the
    // key. `?` is the one shortcut neither guard on this page touches.
    await page.locator("body").press("?");
    await expect(page.getByRole("heading", { name: "Keyboard Shortcuts" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("heading", { name: "Keyboard Shortcuts" })).toHaveCount(0);

    // The second control, for the guard: the same key on the same screen, with a sprint that is
    // still open — so the refusal above is readOnly and not the sprints page as such
    await openSprints(page, `?sprint=${LIFECYCLE_CURRENT_ID}`);
    await expect(statusBadge(page)).toHaveText("Active");
    await page.locator("body").press("n");
    await expect(page.getByRole("dialog", { name: "New Task" })).toBeVisible();
  });
});

/**
 * BP-475. The states a board reaches once and then lives in, and the controls a person uses to get
 * there. `sprints-ui` covered the lifecycle thoroughly and left these: a completed sprint is
 * half-asserted (Complete and Planning are withheld, the rest of read-only was not), the
 * Board/Planning toggle was navigated around rather than clicked, and three surfaces — the overlap
 * warning, the empty state and "Show N Older" — had only ever been asserted as *absent*.
 */
test.describe("a sprint that has closed for good", () => {
  test("offers no Create Task, and refuses a stale planning bookmark", async ({ page }) => {
    await signIn(page);
    await openSprints(page, `?sprint=${LIFECYCLE_PAST_ONE_ID}`);
    await expect(statusBadge(page)).toHaveText("Completed");

    // The control first: the same button is there on the sprint that is still running, so its
    // absence below is read-only and not the page having no such button at all
    await expect(page.getByRole("button", { name: "Create Task" })).toHaveCount(0);
    await openSprints(page, `?sprint=${LIFECYCLE_CURRENT_ID}`);
    await expect(page.getByRole("button", { name: "Create Task" })).toBeVisible();

    // A bookmark from when this sprint was open. The page keeps the board rather than honouring it.
    await page.goto(`${sprintsUrl}?sprint=${LIFECYCLE_PAST_ONE_ID}&view=planning`);
    await expect(statusBadge(page)).toHaveText("Completed");
    await expect(page.getByTestId("planning-pane-backlog")).toHaveCount(0);
    await expect(page.getByTestId("column-done")).toBeVisible();
  });
});

test.describe("the controls, used rather than navigated around", () => {
  test("the Board and Planning toggle switches the view both ways", async ({ page }) => {
    await signIn(page);
    await openSprints(page, `?sprint=${LIFECYCLE_CURRENT_ID}`);
    await expect(page.getByTestId("column-in_progress")).toBeVisible();

    await page.getByRole("button", { name: "Planning", exact: true }).click();
    await expect(planningBacklog(page)).toBeVisible();
    await expect(page.getByTestId("column-in_progress")).toHaveCount(0);
    await expect(page).toHaveURL(/view=planning/);

    await page.getByRole("button", { name: "Board", exact: true }).click();
    await expect(page.getByTestId("column-in_progress")).toBeVisible();
    await expect(planningBacklog(page)).toHaveCount(0);
  });

  test("the form warns about an overlap and still lets the sprint be saved", async ({ page }) => {
    await signIn(page);
    await openSprints(page);

    await page.getByRole("button", { name: "New Sprint" }).click();
    const form = page.getByRole("dialog", { name: "New Sprint" });
    // Both ends inside the running sprint, which this fixture starts three days ago and ends in
    // eleven. Filling only the start leaves the suggested end months later, which overlaps the
    // *planned* sprint instead and makes the warning name a different one.
    const day = 86_400_000;
    const iso = (offset: number) => new Date(Date.now() + offset * day).toISOString().slice(0, 10);
    await form.locator('input[type="date"]').first().fill(iso(-1));
    await form.locator('input[type="date"]').nth(1).fill(iso(2));

    const warning = form.getByText(/^Overlaps/);
    await expect(warning).toBeVisible();
    await expect(warning).toContainText(LIFECYCLE_CURRENT_NAME);
    await expect(warning).toContainText("You can still save");

    // It is a warning, not a refusal — the sprint saves and the server keeps it
    const written = sprintWrite(page, "POST");
    await form.getByRole("button", { name: "Create", exact: true }).click();
    expect((await written).ok()).toBe(true);
  });

  // BP-1021: the server refuses an end before the start, and a refused save is only a generic
  // toast, so the form stops it first
  test("an end before the start is stopped in the form and nothing is sent", async ({ page, request }) => {
    await signIn(page);
    await openSprints(page);

    await page.getByRole("button", { name: "New Sprint" }).click();
    const form = page.getByRole("dialog", { name: "New Sprint" });
    const start = form.locator('input[type="date"]').first();
    const end = form.locator('input[type="date"]').nth(1);
    const sprintCount = async () =>
      (await (await request.get(`/api/projects/${PROJECT_KEY}/sprints`, { headers: ADMIN_AUTH })).json()).length;
    const before = await sprintCount();

    await start.fill("2030-12-10");
    await end.fill("2030-12-20");
    await expect(end).toHaveAttribute("min", "2030-12-10");

    await end.fill("2030-12-01");
    const posts: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && new URL(r.url()).pathname === `/api/projects/${PROJECT_KEY}/sprints`) posts.push(r.url());
    });
    await form.getByRole("button", { name: "Create", exact: true }).click();
    await expect.poll(() => end.evaluate((el: HTMLInputElement) => el.validity.rangeUnderflow)).toBe(true);
    await page.waitForTimeout(1_000);
    expect(posts).toHaveLength(0);
    expect(await sprintCount()).toBe(before);

    await end.fill("2030-12-20");
    const written = sprintWrite(page, "POST");
    await form.getByRole("button", { name: "Create", exact: true }).click();
    expect((await written).ok()).toBe(true);
    expect(await sprintCount()).toBe(before + 1);
  });
});

test.describe("the sprint list once there are more closed sprints than it shows", () => {
  test.beforeEach(seedOlderCompletedSprints);

  test("folds the oldest away and gives it back on Show N Older", async ({ page }) => {
    await signIn(page);
    await openSprints(page);

    const older = sprintList(page).getByRole("button", { name: /^Show \d+ Older/ });
    await expect(older).toBeVisible();
    await expect(sprintRow(page, LIFECYCLE_OLDEST_CLOSED_NAME)).toHaveCount(0);

    await older.click();

    await expect(sprintRow(page, LIFECYCLE_OLDEST_CLOSED_NAME)).toBeVisible();
    await expect(older).toHaveCount(0);
  });
});

test.describe("a board with no sprints at all", () => {
  // Re-seeds over the lifecycle fixture the file installs, leaving the board this page greets a
  // new project with — a state every project passes through exactly once
  test.beforeEach(seed);

  test("says so, and offers the way out of it", async ({ page }) => {
    await signIn(page);
    await page.goto(sprintsUrl);

    await expect(page.getByText("No sprints yet")).toBeVisible();
    await expect(selectedSprintName(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "New Sprint" })).toBeVisible();
  });
});

/**
 * BP-475 review. The ticket listed this under "never driven" and I answered that it was already
 * covered — which was true of the *project* board (`board-irreversible.spec.ts`) and not of this
 * page, which renders its own copy of the message and its own Retry (`sprints/page.tsx`, the
 * `!board.project` branch). A reviewer pointed at the grep I should have run:
 * `grep -rn "Retry" e2e/*.spec.ts | grep -i sprint` came back empty.
 */
test.describe("when the sprints page cannot load its board", () => {
  test("it says so and Retry brings it back", async ({ page }) => {
    await signIn(page);

    // Failing until Retry is pressed, deliberately: the page polls, and a failure that healed on
    // its own would let the poll do the button's job and leave it unproven
    let failing = true;
    await page.route(`**/api/projects/${PROJECT_KEY}`, (route) =>
      failing ? route.fulfill({ status: 500, body: "{}" }) : route.continue()
    );

    await page.goto(sprintsUrl);
    await expect(page.getByText("Failed to load this board.")).toBeVisible();
    await expect(selectedSprintName(page)).toHaveCount(0);

    failing = false;
    await page.getByRole("button", { name: "Retry" }).click();

    // Two seconds, not the default: the page polls every ten, so a generous window would let the
    // poll do the button's job — measured, with the handler stubbed out the test still passed
    await expect(selectedSprintName(page)).toHaveText(LIFECYCLE_CURRENT_NAME, { timeout: 2_000 });
    await expect(page.getByText("Failed to load this board.")).toHaveCount(0);
  });
});
