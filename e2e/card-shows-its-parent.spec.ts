import { test, expect, type APIRequestContext } from "@playwright/test";
import { ADMIN_AUTH } from "./api";
import {
  FINISHED_TASK_ID,
  FINISHED_TASK_NUMBER,
  PLANNING_BACKLOG_TASK_ID,
  PLANNING_BACKLOG_TASK_NUMBER,
  PLANNING_BACKLOG_TASK_TITLE,
  PLANNING_SPRINT_ID,
  PLANNING_SPRINT_TASK_ID,
  PLANNING_SPRINT_TASK_NUMBER,
  PLANNING_SPRINT_TASK_TITLE,
  seedSprintPlanning,
  HELD_TASK_ID,
  HELD_TASK_NUMBER,
  HELD_TASK_TITLE,
  PROJECT_ID,
  PROJECT_KEY,
  SIBLING_TASK_ID,
  SIBLING_TASK_NUMBER,
  SIBLING_TASK_TITLE,
  seed,
} from "./seed";
import { signIn } from "./session";

/**
 * A `parent_of` link is stored on the **parent's** document. The board derives the reverse side of
 * a relation in the browser, but only across the tasks it loaded — so on a sprint-scoped board an
 * epic left in the backlog is invisible to that derivation. The server resolves it over the whole
 * project instead, which is what these tests drive.
 *
 * The parent is named rather than counted: "Parent (1)" would be true of every child and useful to
 * nobody. A key alone does not say what the epic is about either, so the card carries the parent's
 * title in a line above its own, and the assertion is on both, on the child's card, on the board.
 */

test.beforeEach(seed);

const boardUrl = `/projects/${PROJECT_KEY}`;
// Every card locator goes through a column body: the same href also appears in the sidebar and in
// a task panel, so a page-wide match is one rendered surface away from a strict-mode violation.
// That includes the one absence assertion built from this — which is what it wants anyway, since
// the claim it makes is that the parent is not among the tasks this board LOADED, and the column
// bodies are where those are rendered. A link to it elsewhere on the page would not disprove that.
const cardFor = (taskNumber: number) =>
  `[data-column-body] a[href="/projects/${PROJECT_KEY}/tasks/${taskNumber}"]`;

const LONG_TITLE =
  "An epic whose title runs well past the width of any board column, so the card has to cut it to a single line";

async function link(
  request: APIRequestContext,
  fromId: string,
  toId: string,
  type: "parent_of" | "relates"
) {
  const response = await request.post(`/api/projects/${PROJECT_ID}/tasks/${fromId}/links`, {
    // ADMIN_AUTH already carries Sec-Fetch-Site
    headers: ADMIN_AUTH,
    data: { taskId: toId, type },
  });
  expect(response.status(), await response.text()).toBe(200);
}

test("a child's card names its parent, and the parent's own card does not", async ({
  page,
  request,
}) => {
  await link(request, HELD_TASK_ID.toString(), SIBLING_TASK_ID.toString(), "parent_of");

  await signIn(page);
  await page.goto(boardUrl);

  const child = page.locator(cardFor(SIBLING_TASK_NUMBER));
  await expect(child).toBeVisible();
  const crumb = child.getByTestId("card-parent");
  await expect(crumb).toContainText(`${PROJECT_KEY}-${HELD_TASK_NUMBER}`);
  await expect(crumb).toContainText(HELD_TASK_TITLE);
  await expect(crumb).toHaveAttribute(
    "title",
    `Parent: ${PROJECT_KEY}-${HELD_TASK_NUMBER} ${HELD_TASK_TITLE}`
  );
  await expect(child.getByText(/^Parent [A-Z]+-\d+$/)).toHaveCount(0);

  // The control, and the direction: the link is the same one document, and it must not read as a
  // parent from the end that holds it
  const parent = page.locator(cardFor(HELD_TASK_NUMBER));
  await expect(parent).toBeVisible();
  await expect(parent.getByTestId("card-parent")).toHaveCount(0);
});

test("a long parent title stays on one line and leaves the card's own title readable", async ({
  page,
  request,
}) => {
  await link(request, HELD_TASK_ID.toString(), SIBLING_TASK_ID.toString(), "parent_of");
  const renamed = await request.put(`/api/projects/${PROJECT_KEY}/tasks/${HELD_TASK_ID}`, {
    headers: ADMIN_AUTH,
    data: { title: LONG_TITLE },
  });
  expect(renamed.status(), await renamed.text()).toBe(200);

  await signIn(page);
  await page.goto(boardUrl);

  const child = page.locator(cardFor(SIBLING_TASK_NUMBER));
  const crumb = child.getByTestId("card-parent");
  await expect(crumb).toHaveAttribute("title", `Parent: ${PROJECT_KEY}-${HELD_TASK_NUMBER} ${LONG_TITLE}`);
  await expect(child.getByRole("heading", { name: SIBLING_TASK_TITLE })).toBeVisible();

  const box = await crumb.boundingBox();
  const column = await child.locator("xpath=ancestor::*[@data-column-body][1]").boundingBox();
  expect(box && column).toBeTruthy();
  expect(box!.height).toBeLessThan(20);
  expect(box!.x + box!.width).toBeLessThanOrEqual(column!.x + column!.width);
  const title = await crumb.locator("span.truncate").evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      overflowing: el.scrollWidth > el.clientWidth,
      overflowX: style.overflowX,
      textOverflow: style.textOverflow,
    };
  });
  expect(title).toEqual({ overflowing: true, overflowX: "hidden", textOverflow: "ellipsis" });
});

test("a parent's other relations do not become parents of their own", async ({ page, request }) => {
  // One parent carrying two entries: `parent_of` to the sibling, `relates` to the finished task.
  // `$elemMatch` selects the DOCUMENT, so this parent is fetched either way — what keeps the
  // second entry from reading as a parent is the per-entry type check, and this is the only
  // arrangement in which that check is load-bearing.
  await link(request, HELD_TASK_ID.toString(), SIBLING_TASK_ID.toString(), "parent_of");
  await link(request, HELD_TASK_ID.toString(), FINISHED_TASK_ID.toString(), "relates");

  await signIn(page);
  await page.goto(boardUrl);

  // The one that really is a child
  const child = page.locator(cardFor(SIBLING_TASK_NUMBER));
  await expect(child.getByTestId("card-parent")).toContainText(`${PROJECT_KEY}-${HELD_TASK_NUMBER}`);

  // The one that is merely related. The positive first — the relation that WAS stored — so a board
  // that failed to load cannot satisfy the absence on its own.
  const related = page.locator(cardFor(FINISHED_TASK_NUMBER));
  await expect(related.getByText("Relates (1)")).toBeVisible();
  await expect(related.getByTestId("card-parent")).toHaveCount(0);
});

/**
 * The case the browser's own derivation cannot reach, and therefore the reason this lookup is on
 * the server at all: the board scoped to a sprint loads only that sprint's tasks, so an epic left
 * in the backlog is not among them and there is nothing to derive a parent from.
 *
 * Without the server lookup this test fails while every other one here still passes — which is
 * what stops the justification and the coverage from drifting apart.
 */
test("a child in a sprint names the epic that is not in it", async ({ page, request }) => {
  await seedSprintPlanning();
  await link(
    request,
    PLANNING_BACKLOG_TASK_ID.toString(),
    PLANNING_SPRINT_TASK_ID.toString(),
    "parent_of"
  );

  await signIn(page);
  await page.goto(`${boardUrl}?sprint=${PLANNING_SPRINT_ID}`);

  const child = page.locator(cardFor(PLANNING_SPRINT_TASK_NUMBER));
  await expect(child.getByText(PLANNING_SPRINT_TASK_TITLE)).toBeVisible();
  const crumb = child.getByTestId("card-parent");
  await expect(crumb).toContainText(`${PROJECT_KEY}-${PLANNING_BACKLOG_TASK_NUMBER}`);
  await expect(crumb).toContainText(PLANNING_BACKLOG_TASK_TITLE);

  // The parent really is absent from this view — otherwise the browser could have derived it and
  // the test would prove nothing about the server
  await expect(page.locator(cardFor(PLANNING_BACKLOG_TASK_NUMBER))).toHaveCount(0);
});
