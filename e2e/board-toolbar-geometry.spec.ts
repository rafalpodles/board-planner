import { test, expect, type Page } from "@playwright/test";
import { FIELDS, PROJECT_KEY, PROJECT_NAME, seed, seedCustomFields, seedSecondPlanningSprint, makeFieldFilterable } from "./seed";
import { signIn as arriveSignedIn } from "./session";

/**
 * BP-492. The board's toolbar controls disagreed on height, and two of them changed height at a
 * breakpoint the others did not have — `Button`'s `sm` size carries `min-h-11 sm:min-h-[36px]`.
 * So the row grew and shrank as the window resized, which is what a person actually sees.
 *
 * BP-1129 made the row 36px on desktop and kept 44px touch targets on a phone, by decision: the
 * row changes height at exactly one breakpoint, as a whole, so every control still agrees.
 *
 * Heights are the one thing here the server cannot answer, so they are measured in the browser.
 */

test.beforeEach(seed);

const signIn = arriveSignedIn;

/** Every control in the board's two header rows, by the name a person would use for it. */
async function controlHeights(page: Page, which: "phone" | "desktop") {
  return page.evaluate((which) => {
    const box = (el: Element | null | undefined) =>
      el ? Math.round(el.getBoundingClientRect().height) : null;
    const labelled = (label: string) => document.querySelector(`[aria-label="${label}"]`);
    const named = (text: string) =>
      [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);

    const header = {
      viewToggle: box(named("Board")?.parentElement),
      refresh: box(labelled("Refresh board")),
      newTask: box(labelled("New Task")),
    };
    const folded = {
      sort: box(document.querySelector('select[aria-label="Sort tasks by"]')?.closest("div")),
      direction: box(document.querySelector('button[aria-label^="Sort "]')),
      select: box(named("Select")),
    };
    return which === "phone"
      ? { filters: box(named("Filters")), view: box(named("View")), ...header }
      : { filters: box(named("Filters")), ...folded, ...header };
  }, which);
}

/** What the open View panel holds, measured the same way */
async function viewPanelHeights(page: Page) {
  return page.getByRole("group", { name: "View options" }).evaluate((panel) => {
    const box = (el: Element | null | undefined) =>
      el ? Math.round(el.getBoundingClientRect().height) : null;
    return {
      group: box(panel.querySelector('select[aria-label="Group tasks by"]')?.parentElement),
      sort: box(panel.querySelector('select[aria-label="Sort tasks by"]')?.parentElement),
      direction: box(panel.querySelector('button[aria-label^="Sort "]')),
      select: box([...panel.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Select")),
    };
  });
}

const PHONE = { width: 390, height: 780 };
const BETWEEN_SM_AND_MD = { width: 700, height: 900 };
const DESKTOP = { width: 1280, height: 900 };

function oneHeight(heights: Record<string, number | null>, where: string) {
  // Without this, a renamed control would drop out of the map and `every` would agree
  // with itself over an empty list.
  expect(Object.entries(heights).filter(([, h]) => h === null), where).toEqual([]);
  const distinct = [...new Set(Object.values(heights))];
  expect(distinct, `${where}: ${JSON.stringify(heights)}`).toHaveLength(1);
  return distinct[0];
}

test("every board toolbar control is the same height, at each width", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize(PHONE);
  await page.goto(`/projects/${PROJECT_KEY}`);
  await expect(page.getByRole("heading", { name: PROJECT_NAME })).toBeVisible();
  await expect(page.getByRole("button", { name: "Filters", exact: true })).toBeVisible();

  const phone = oneHeight(await controlHeights(page, "phone"), "phone heights");
  await page.getByRole("button", { name: "View", exact: true }).click();
  const inPanel = oneHeight(await viewPanelHeights(page), "View panel heights");
  await page.keyboard.press("Escape");

  // The shared controls shrink at sm by default; this row does it at md, all of it at once (BP-1223)
  await page.setViewportSize(BETWEEN_SM_AND_MD);
  await page.getByRole("button", { name: "View", exact: true }).click();
  const between = oneHeight(
    { ...(await controlHeights(page, "phone")), ...(await viewPanelHeights(page)) },
    "heights between sm and md",
  );
  await page.keyboard.press("Escape");

  await page.setViewportSize(DESKTOP);
  // The row re-lays out on resize; the search input only exists at this width, which is the
  // control that proves the viewport change actually reached the page
  await expect(page.getByPlaceholder(/^Search tasks/)).toBeVisible();

  const desktop = oneHeight(await controlHeights(page, "desktop"), "desktop heights");

  // The list adds Columns to the row, which kept its 44px on a desktop until BP-1211
  await page.getByRole("button", { name: "List", exact: true }).click();
  const columns = await page.getByRole("button", { name: "Choose columns" }).evaluate((el) =>
    Math.round(el.getBoundingClientRect().height),
  );
  expect(columns, "Columns matches the desktop row").toBe(desktop);

  expect(phone, "a phone keeps 44px touch targets").toBe(44);
  expect(inPanel, "and so does everything folded into View").toBe(44);
  expect(between, "the row has not shrunk yet between sm and md").toBe(44);
  expect(desktop, "the desktop row is the compact one").toBe(36);
});

/**
 * BP-1211. At 375px the toolbar wrapped into three rows above the first column. It is one row now,
 * in both layouts, and with a filter set — the count badge on Filters is what widens it most.
 */
test.describe("at 375px", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  /** The tops of the visible items in the row that holds Filters */
  async function rowTops(page: Page) {
    return page
      .getByRole("button", { name: /^Filters/ })
      .evaluate((filters) => {
        const row = filters.parentElement!.parentElement!;
        return [...row.children]
          .map((el) => el.getBoundingClientRect())
          .filter((r) => r.width > 0 && r.height > 0)
          .map((r) => Math.round(r.top));
      });
  }

  for (const layout of ["Board", "List"] as const) {
    test(`the ${layout.toLowerCase()} toolbar is one row, and nothing in it is lost`, async ({ page }) => {
      await signIn(page);
      await page.goto(`/projects/${PROJECT_KEY}`);
      await page.getByRole("button", { name: layout, exact: true }).click();
      await expect(page.getByRole("button", { name: layout, exact: true })).toHaveAttribute(
        "aria-current",
        "true",
      );

      const dialog = page.getByRole("dialog", { name: "Filters" });
      await page.getByRole("button", { name: "Filters", exact: true }).click();
      await dialog.getByLabel("Priority").selectOption({ label: "High" });
      await expect(page.getByRole("button", { name: /^Filters/ })).toContainText("1");
      await page.getByRole("heading", { name: PROJECT_NAME }).click();
      await expect(dialog).toBeHidden();

      const tops = await rowTops(page);
      // Filters, Views and View: fewer means one of them went missing, not that the row fits
      expect(tops.length, `items in the row: ${tops}`).toBeGreaterThanOrEqual(3);
      expect([...new Set(tops)], `tops: ${tops}`).toHaveLength(1);

      const view = page.getByRole("button", { name: "View", exact: true });
      await view.click();
      const panel = page.getByRole("group", { name: "View options" });
      await expect(panel.getByLabel("Sort tasks by")).toBeVisible();
      await expect(panel.getByRole("button", { name: /^Sort (ascending|descending)$/ })).toBeVisible();
      await expect(panel.getByLabel("Group tasks by")).toBeVisible();
      await expect(panel.getByRole("button", { name: "Select", exact: true })).toBeVisible();
      if (layout === "List") {
        await expect(panel.getByRole("button", { name: "Choose columns" })).toBeVisible();
      }
      const box = await panel.boundingBox();
      expect(box!.x, "the View panel starts on the screen").toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width, "and ends on it").toBeLessThanOrEqual(375);

      await panel.getByRole("button", { name: "Select", exact: true }).click();
      await expect(panel).toBeHidden();
      await expect(view, "selection is on, and the button that hides Select says so").toHaveClass(
        /border-primary/,
      );
    });
  }
});

test("a date range filter keeps both of its dates inside the Filters panel on a phone", async ({ page }) => {
  await seedCustomFields();
  await makeFieldFilterable(FIELDS.target._id);
  await signIn(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/projects/${PROJECT_KEY}`);
  await page.getByRole("button", { name: "Filters", exact: true }).click();

  const panel = page.getByRole("dialog", { name: "Filters" });
  const to = panel.getByLabel(`${FIELDS.target.name} to`, { exact: true });
  await expect(to).toBeVisible();
  const panelBox = (await panel.boundingBox())!;
  const fromBox = (await panel.getByLabel(`${FIELDS.target.name} from`, { exact: true }).boundingBox())!;
  const toBox = (await to.boundingBox())!;
  expect(fromBox.x + fromBox.width).toBeLessThanOrEqual(toBox.x);
  expect(toBox.x + toBox.width).toBeLessThanOrEqual(panelBox.x + panelBox.width);
  // Half a column each cuts the date off behind its own picker icon
  expect(fromBox.width, "room for a whole date").toBeGreaterThan(130);
  expect(toBox.width, "room for a whole date").toBeGreaterThan(130);
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

test("a long sprint name leaves the whole Board switch to a finger on a phone", async ({ page }) => {
  const sprint = "Sprint 2026-Q3 hardening and cleanup";
  await seedSecondPlanningSprint(sprint);
  await signIn(page);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(`/projects/${PROJECT_KEY}`);
  await page.getByRole("button", { name: "Change sprint scope" }).click();
  await page.getByRole("menu", { name: "Sprint scope" }).getByText(sprint).click();
  await expect(page.getByRole("button", { name: "Change sprint scope" })).toHaveText(sprint);

  const covered = await page.getByRole("button", { name: "Board", exact: true }).evaluate((board) => {
    const { left, right, top, bottom } = board.getBoundingClientRect();
    const points = [left + 3, (left + right) / 2, right - 3].flatMap((x) =>
      [top + 3, (top + bottom) / 2, bottom - 3].map((y) => [x, y]),
    );
    return points.filter(([x, y]) => !board.contains(document.elementFromPoint(x, y)));
  });
  expect(covered, "points of Board that another control takes").toEqual([]);
});

test("the board's text search is a desktop-only control", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize(DESKTOP);
  await page.goto(`/projects/${PROJECT_KEY}`);

  const search = page.getByPlaceholder(/^Search tasks/);
  await expect(search).toBeVisible();

  await page.setViewportSize(PHONE);
  await expect(search).toBeHidden();
});
