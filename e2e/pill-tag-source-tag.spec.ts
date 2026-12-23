import { test, expect, type Locator, type Page } from "@playwright/test";
import { ADMIN_AUTH } from "./api";
import {
  DECOY_TASK_ID,
  PROJECT_ID,
  PROJECT_KEY,
  SIBLING_TASK_ID,
  SIBLING_TASK_NUMBER,
  seed,
} from "./seed";
import { signIn } from "./session";

/**
 * BP-1204. Seven hand-made labels became three components, each drawn from the theme: a Tag
 * (`rounded-badge`, `bg-bg-input`) for a card's metadata, a Pill (`rounded-full`) for a state or a
 * count, and a SourceTag (`rounded-tag`, uppercase) for who wrote something. The unit tests check
 * the class names; this checks what those names compile to in a browser, since a token missing from
 * `@theme` leaves the class in place and the label square and transparent.
 */

test.beforeEach(async ({ request }) => {
  await seed();
  const linked = await request.post(`/api/projects/${PROJECT_ID}/tasks/${SIBLING_TASK_ID}/links`, {
    headers: ADMIN_AUTH,
    data: { taskId: DECOY_TASK_ID.toString(), type: "relates" },
  });
  expect(linked.status(), await linked.text()).toBe(200);
  const commented = await request.post(`/api/projects/${PROJECT_ID}/tasks/${SIBLING_TASK_ID}/comments`, {
    headers: ADMIN_AUTH,
    data: { body: "Through a token, not the web app." },
  });
  expect(commented.status(), await commented.text()).toBe(201);
});

const styleOf = (el: Locator) =>
  el.evaluate((node) => {
    const style = getComputedStyle(node);
    return {
      radius: parseFloat(style.borderTopLeftRadius),
      background: style.backgroundColor,
      colour: style.color,
      fontSize: style.fontSize,
      transform: style.textTransform,
    };
  });

async function token(page: Page, property: "color" | "backgroundColor", variable: string) {
  return page.evaluate(
    ([prop, name]) => {
      const probe = document.createElement("span");
      probe.style[prop as "color"] = `var(${name})`;
      document.body.appendChild(probe);
      const resolved = getComputedStyle(probe)[prop as "color"];
      probe.remove();
      return resolved;
    },
    [property, variable]
  );
}

test("a card's relation is a Tag and the board's count is a Pill, both from the theme", async ({ page }) => {
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);

  const card = page.locator(`[data-column-body] a[href="/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}"]`);
  const relates = card.getByText("Relates (1)", { exact: true });
  await expect(relates).toBeVisible();
  const tag = await styleOf(relates);
  expect(tag.radius).toBe(6);
  expect(tag.fontSize).toBe("11px");
  expect(tag.background).toBe(await token(page, "backgroundColor", "--color-bg-input"));
  expect(tag.colour).toBe(await token(page, "color", "--color-text-muted"));

  const count = page.locator('nav [data-tone="count"]').first();
  await expect(count).toBeVisible();
  const pill = await styleOf(count);
  expect(pill.radius).toBeGreaterThan(100);
  expect(pill.fontSize).toBe("10px");
});

test("where a comment came from is an uppercase SourceTag named by its whole sentence", async ({ page }) => {
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);

  const source = page.getByRole("img", { name: /^Through the API/ }).first();
  await expect(source).toHaveText("API");
  await expect(source).toHaveAttribute("data-testid", "source-badge");
  const tag = await styleOf(source);
  expect(tag.radius).toBe(4);
  expect(tag.fontSize).toBe("10px");
  expect(tag.transform).toBe("uppercase");
  expect(tag.colour).toBe(await token(page, "color", "--color-primary-on-tint"));
});
