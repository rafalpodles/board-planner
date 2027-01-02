import { test, expect, type Locator, type Page } from "@playwright/test";
import mongoose from "mongoose";
import {
  ADMIN_ID,
  ADMIN_PASSWORD,
  ADMIN_USERNAME,
  E2E_MONGODB_URI,
  HELD_TASK_ID,
  PROJECT_ID,
  PROJECT_KEY,
  HELD_TASK_NUMBER,
  HELD_TASK_TITLE,
  SIBLING_TASK_NUMBER,
  SIBLING_TASK_TITLE,
  MENTION_CAP_USERNAME_PREFIX,
  seed,
  seedManyMentionCandidates,
} from "./seed";
import { signIn as arriveSignedIn } from "./session";
import { slowFrames, typeFast } from "./slow-frames";

/**
 * BP-254, the rendering half. A task key written in prose becomes a link to that task, and nothing
 * is stored as a link — the text keeps saying `BP-12`.
 *
 * That choice is why the former key matters here: this board renamed itself from CP to BP, so
 * everything written before that still says CP and would otherwise be a dead reference. A stored
 * URL would have needed migrating through every description and comment instead.
 */

const TASK_URL = `/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`;

async function db() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  const handle = mongoose.connection.db;
  if (!handle) throw new Error("no database handle");
  return handle;
}

async function addComment(body: string) {
  const handle = await db();
  await handle.collection("comments").insertOne({
    task: HELD_TASK_ID,
    author: ADMIN_ID,
    body,
    reactions: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

const signIn = arriveSignedIn;

// toBeVisible() retries; boundingBox() does not. If React replaces the node in the gap between
// the two calls, boundingBox() returns null, and a bare `!` turns that into a width/height
// TypeError two lines away from anything naming the race. Retry the read itself instead of
// waiting harder before it.
async function measured(locator: Locator) {
  let box: Awaited<ReturnType<Locator["boundingBox"]>> = null;
  await expect(async () => {
    box = await locator.boundingBox();
    expect(box, "element went away between the visibility check and the measurement").not.toBeNull();
  }).toPass();
  return box!;
}

test.beforeEach(async () => {
  await seed();
  const handle = await db();
  await handle.collection("comments").deleteMany({});
  await handle
    .collection("projects")
    .updateOne({ _id: PROJECT_ID }, { $set: { formerKeys: ["CP"] } });
});

test.afterEach(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
});

test("a key written in a description links to that task, and reaches it", async ({ page }) => {
  const handle = await db();
  await handle
    .collection("tasks")
    .updateOne(
      { _id: HELD_TASK_ID },
      { $set: { description: `Blocked by ${PROJECT_KEY}-${SIBLING_TASK_NUMBER} until it lands.` } }
    );

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

  const link = page.getByRole("link", { name: `${PROJECT_KEY}-${SIBLING_TASK_NUMBER}` });
  await expect(link).toBeVisible();

  // The link has to actually arrive, not merely look like one. Asserting the URL alone was not
  // enough: the address changed while a modal drew the linked task on top of the page still
  // showing the old one, and the test passed.
  await link.click();
  await expect(page).toHaveURL(new RegExp(`${TASK_URL}$`));

  await expect(page.getByText(SIBLING_TASK_TITLE).first()).toBeVisible();
  // One task on screen, not the destination stacked over where the reader came from
  await expect(page.getByText(HELD_TASK_TITLE)).toHaveCount(0);
});

// The path the report came from: the task opened as a modal over the board, which is what the
// board's own cards do. A reference there opens the destination the way Linked work does — in the
// modal, replacing the task being read, with the board still underneath and no page load.
test("a reference clicked inside the task modal opens that task in the modal, not stacked", async ({
  page,
}) => {
  const handle = await db();
  await handle
    .collection("tasks")
    .updateOne(
      { _id: HELD_TASK_ID },
      { $set: { description: `Duplicate of ${PROJECT_KEY}-${SIBLING_TASK_NUMBER}.` } }
    );

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);

  // Open it the way a person does, so the modal route is the one rendering
  await page.getByText(HELD_TASK_TITLE).first().click();
  await expect(page).toHaveURL(/\/tasks\/1$/);

  const modal = page.getByRole("dialog");
  await expect(modal.getByText("Duplicate of")).toBeVisible();
  const reference = modal.getByRole("link", { name: `${PROJECT_KEY}-${SIBLING_TASK_NUMBER}` });
  await expect(reference).toBeVisible();

  // A document load would clear this; a soft navigation keeps it
  await page.evaluate(() => {
    (window as unknown as { __stayedOnPage: boolean }).__stayedOnPage = true;
  });
  await reference.click();

  await expect(page).toHaveURL(new RegExp(`${TASK_URL}$`));
  await expect(modal).toHaveCount(1);
  await expect(modal.getByText(SIBLING_TASK_TITLE).first()).toBeVisible();
  await expect(modal.getByText(HELD_TASK_TITLE)).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as unknown as { __stayedOnPage?: boolean }).__stayedOnPage)
  ).toBe(true);

  // Closing returns to the task the reader came from, still in the modal, and closing that one
  // leaves nothing parked over the board (a soft navigation keeps an unmatched slot's state)
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/tasks\/1$/);
  await expect(modal).toHaveCount(1);
  await expect(modal.getByText("Duplicate of")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_KEY}$`));
  await expect(modal).toHaveCount(0);
  await expect(page.getByText(HELD_TASK_TITLE).first()).toBeVisible();
});

// What the click must not take away: a new tab for a reader who asked for one
test("a reference clicked with the new-tab modifier opens a tab and leaves the modal alone", async ({
  page,
  context,
}) => {
  const handle = await db();
  await handle
    .collection("tasks")
    .updateOne(
      { _id: HELD_TASK_ID },
      { $set: { description: `Duplicate of ${PROJECT_KEY}-${SIBLING_TASK_NUMBER}.` } }
    );

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);
  await page.getByText(HELD_TASK_TITLE).first().click();

  const modal = page.getByRole("dialog");
  const reference = modal.getByRole("link", { name: `${PROJECT_KEY}-${SIBLING_TASK_NUMBER}` });
  await expect(reference).toBeVisible();

  const [tab] = await Promise.all([
    context.waitForEvent("page"),
    reference.click({ modifiers: ["ControlOrMeta"] }),
  ]);
  await expect(tab).toHaveURL(new RegExp(`${TASK_URL}$`));
  await expect(page).toHaveURL(/\/tasks\/1$/);
  await expect(modal.getByText("Duplicate of")).toBeVisible();
});

test("a key from before the board was renamed still reaches the task", async ({ page }) => {
  await addComment(`Originally raised as CP-${SIBLING_TASK_NUMBER}.`);

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

  const link = page.getByRole("link", { name: `CP-${SIBLING_TASK_NUMBER}` });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", TASK_URL);
});

test("a key inside code stays text, and another project's key is left alone", async ({ page }) => {
  await addComment(
    `Branch prefix is \`${PROJECT_KEY}-9\`, and this waits on ACME-4.\n\n` +
      "```\ngit checkout bp-9/slug\n```"
  );

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

  await expect(page.getByText(`${PROJECT_KEY}-9`).first()).toBeVisible();
  await expect(page.getByRole("link", { name: `${PROJECT_KEY}-9` })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "ACME-4" })).toHaveCount(0);
});

test.describe("picking a task from the list", () => {
  test("typing the board key offers tasks, and Enter puts the key in the text", async ({ page }) => {
    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

    const box = page.getByPlaceholder(/comment/i).first();
    await box.fill(`blocked by ${PROJECT_KEY}-`);

    const list = page.getByRole("listbox");
    await expect(list).toBeVisible();
    await expect(list.getByRole("option").first()).toBeVisible();
    // The ticket asks for at most ten, and the seeded board has fewer
    expect(await list.getByRole("option").count()).toBeLessThanOrEqual(10);

    const first = (await list.getByRole("option").first().innerText()).split("\n")[0].trim();
    await box.press("Enter");

    // Plain text, not a markdown link — that is the whole of approach (A)
    await expect(box).toHaveValue(`blocked by ${first} `);
  });

  // BP-1337: the caret was put behind the picked text a frame later, and what came before that frame went to the end
  for (const [what, trigger] of [["a task", `${PROJECT_KEY}-`], ["a person", `@${ADMIN_USERNAME.slice(0, 3)}`]] as const) {
    test(`what is typed straight after picking ${what} follows it`, async ({ page }) => {
      await slowFrames(page);
      await signIn(page);
      await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);
      const box = page.getByPlaceholder(/comment/i).first();
      await box.fill("see  and the rest");
      await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(4, 4));
      await box.pressSequentially(trigger);
      const option = page.getByRole("listbox").getByRole("option").first();
      await expect(option).toBeVisible();
      const picked = (await option.innerText()).split("\n")[0].trim();

      await page.keyboard.press("Enter");
      await typeFast(page, "soon", "er");

      await expect(box).toHaveValue(new RegExp(`^see @?${picked} sooner and the rest$`));
    });
  }

  test("arrows move the selection and Escape puts the list away", async ({ page }) => {
    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

    const box = page.getByPlaceholder(/comment/i).first();
    await box.fill(`see ${PROJECT_KEY}-`);
    const list = page.getByRole("listbox");
    await expect(list).toBeVisible();

    await box.press("ArrowDown");
    await expect(list.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");

    await box.press("Escape");
    await expect(list).toBeHidden();
    // Escape dismisses the list, it does not edit what was written
    await expect(box).toHaveValue(`see ${PROJECT_KEY}-`);
  });

  test("offers nothing for another project's key", async ({ page }) => {
    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);
    const asked: string[] = [];
    page.on("request", (req) => {
      if (new URL(req.url()).pathname.endsWith("/tasks/suggest")) asked.push(req.url());
    });

    await page.getByPlaceholder(/comment/i).first().fill("blocked by ACME-");

    // The list arrives after a request, so "hidden" right after typing holds whatever the trigger
    // matched. Settled first, and the request it would have needed counted (BP-712)
    await page.waitForTimeout(1_000);
    expect(asked).toEqual([]);
    await expect(page.getByRole("listbox")).toBeHidden();
  });
});

// Pasting is the same feature as picking from a list, which is the point of storing plain text
test("a key typed into a new comment is a link once posted", async ({ page }) => {
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

  await page
    .getByPlaceholder(/comment/i)
    .first()
    .fill(`See ${PROJECT_KEY}-${SIBLING_TASK_NUMBER} for the rest`);
  await page.getByRole("button", { name: /^(Comment|Post|Add comment)$/ }).first().click();

  await expect(
    page.getByRole("link", { name: `${PROJECT_KEY}-${SIBLING_TASK_NUMBER}` })
  ).toBeVisible();
});


// A phone comments through a bar pinned to the bottom of the task and never sees the wide
// composer, so wiring the autocomplete only there left the feature — and the @mention that
// predates it — missing from mobile entirely. Reported from a phone, not caught by any test here.
// Reported from the product: on a 400px description the list hung at the top of the screen while
// the caret was at the bottom. It is measured from the caret now, not pinned to the field's edge.
test.describe("where the list appears", () => {
  test("follows the caret down a tall description", async ({ page }) => {
    const handle = await db();
    // Long enough that the caret ends up well below the top of the box
    await handle
      .collection("tasks")
      .updateOne({ _id: HELD_TASK_ID }, { $set: { description: "line\n".repeat(20) } });

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);
    await page.getByRole("button", { name: "Edit" }).first().click();

    const editor = page.getByPlaceholder(/Markdown supported/);
    await expect(editor).toBeVisible();
    // fill leaves the caret at the end; Control+End dropped it mid-text, and the key then glued
    // itself to the previous word — where the trigger correctly refuses to fire
    await editor.fill("line\n".repeat(20));
    // Key by key, so React sees each change and the trigger fires the way it does for a person
    await editor.pressSequentially(`${PROJECT_KEY}-`);

    const list = page.getByRole("listbox");
    await expect(list).toBeVisible();

    const box = await measured(editor);
    const where = await measured(list);
    // Below where the typing is, not floating above the whole field
    expect(where.y).toBeGreaterThan(box.y + box.height / 2);
  });

  // Wrapping a field to hold the list moved its `flex-1 min-w-0` off the flex row's direct child,
  // and the criteria collapsed to a column a few characters wide. Every test here passed: they
  // asked whether the list appears, never how wide anything is.
  test("wrapping the field for the list does not narrow it", async ({ page }) => {
    const handle = await db();
    await handle.collection("tasks").updateOne(
      { _id: HELD_TASK_ID },
      {
        $set: {
          checklist: [
            { text: "A criterion long enough that a narrow column would wrap it many times", done: false },
          ],
        },
      }
    );

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

    const criterion = page.getByLabel("Criterion 1").first();
    await expect(criterion).toBeVisible();
    const field = await measured(criterion);
    // Against the comment box, which sits in the same column and always fills it. The first version
    // of this compared against the words "Acceptance criteria" — a 140px label — so the collapsed
    // 147px field cleared the bar and the mutation passed.
    const composer = page.getByPlaceholder(/@mention someone/);
    // Measured only once it is on screen. Without the wait this raced the comments load and read a
    // null box — latent since it was written, and surfaced by /api/* going no-store.
    await expect(composer).toBeVisible();
    const reference = await measured(composer);

    expect(field.width).toBeGreaterThan(reference.width * 0.8);
  });

  // A criterion was a textarea, and a textarea can only ever show a key as text — which is what
  // made this the one place the reference did not work. It renders until somebody asks to edit it.
  test("a key in a criterion is a link, and reaches the task", async ({ page }) => {
    const handle = await db();
    await handle.collection("tasks").updateOne(
      { _id: HELD_TASK_ID },
      {
        $set: {
          checklist: [
            { text: `Depends on ${PROJECT_KEY}-${SIBLING_TASK_NUMBER} landing first`, done: false },
          ],
        },
      }
    );

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

    const link = page.getByRole("link", { name: `${PROJECT_KEY}-${SIBLING_TASK_NUMBER}` });
    await expect(link).toBeVisible();
    await link.click();

    await expect(page).toHaveURL(new RegExp(`${TASK_URL}$`));
  });

  test("clicking the words edits the criterion, clicking the link does not", async ({ page }) => {
    const handle = await db();
    await handle.collection("tasks").updateOne(
      { _id: HELD_TASK_ID },
      { $set: { checklist: [{ text: `Depends on ${PROJECT_KEY}-3 landing first`, done: false }] } }
    );

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

    // The words, not the link: this is the reader asking to change the text
    await page.getByText("landing first").click();
    await expect(page.getByRole("textbox", { name: "Criterion 1" })).toBeFocused();

    // Blur returns it to the rendered view, links and all
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: `${PROJECT_KEY}-3` })).toBeVisible();
  });

  // The source guards the click so a link does not also open the editor. There is deliberately no
  // test for it: the click navigates away either way, so whether the editor opened first is not
  // observable, and an assertion here passed with the guard deleted. The guard stays because
  // mutating the page on the way out is wrong, not because a test can see it.

  // Editing an existing criterion is a different field from adding one, and the rendered view now
  // stands between them — so it needs its own check that the trigger survived the round trip
  test("editing an existing criterion still offers tasks", async ({ page }) => {
    const handle = await db();
    await handle.collection("tasks").updateOne(
      { _id: HELD_TASK_ID },
      { $set: { checklist: [{ text: "Something to change", done: false }] } }
    );

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);
    await page.getByText("Something to change").click();

    const field = page.getByRole("textbox", { name: "Criterion 1" });
    await expect(field).toBeFocused();
    await field.pressSequentially(` ${PROJECT_KEY}-`);

    await expect(page.getByRole("listbox")).toBeVisible();
  });

  test("acceptance criteria offer tasks too", async ({ page }) => {
    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

    const criterion = page.getByLabel("Add criterion");
    await expect(criterion).toBeVisible();
    await criterion.fill(`depends on ${PROJECT_KEY}-`);

    await expect(page.getByRole("listbox")).toBeVisible();
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the bottom bar offers tasks too", async ({ page }) => {
    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

    const bar = page.getByLabel("Add a comment");
    await expect(bar).toBeVisible();
    await bar.fill(`blocked by ${PROJECT_KEY}-`);

    const list = page.getByRole("listbox");
    await expect(list).toBeVisible();

    const first = (await list.getByRole("option").first().innerText()).split("\n")[0].trim();
    await bar.press("Enter");

    await expect(bar).toHaveValue(`blocked by ${first} `);
  });

  test("the bottom bar offers people too", async ({ page }) => {
    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

    await page.getByLabel("Add a comment").fill(`thanks @${ADMIN_USERNAME.slice(0, 3)}`);

    await expect(page.getByRole("listbox")).toBeVisible();
  });

  // useEditorTriggers matches a person against username OR full name; every other mention test
  // here matches by username prefix, which never exercises the full-name half of that filter.
  // The trigger pattern itself is space-free (`[a-zA-Z0-9_-]*`), so the query has to be one word:
  // "E2E" is the shared first word of every seeded full name and appears in no seeded username —
  // dropping the fullName clause empties this list entirely.
  test("offers a person matched by full name, not username", async ({ page }) => {
    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

    await page.getByLabel("Add a comment").fill("thanks @E2E");

    const list = page.getByRole("listbox");
    await expect(list).toBeVisible();
    await expect(list.getByRole("option", { name: /E2E Admin/ })).toBeVisible();
  });

  test("offers at most five matching people", async ({ page }) => {
    await seedManyMentionCandidates();
    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

    await page.getByLabel("Add a comment").fill(`thanks @${MENTION_CAP_USERNAME_PREFIX}`);

    const list = page.getByRole("listbox");
    await expect(list.getByRole("option").first()).toBeVisible();
    expect(await list.getByRole("option").count()).toBe(5);
  });

  // Enter picks a suggestion while the list is open; it must not also send the comment
  test("picking a suggestion does not post the comment", async ({ page }) => {
    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}/tasks/1`);

    const bar = page.getByLabel("Add a comment");
    await bar.fill(`see ${PROJECT_KEY}-`);
    await expect(page.getByRole("listbox")).toBeVisible();
    await bar.press("Enter");

    await expect(bar).not.toHaveValue("");
  });
});

/**
 * BP-329. The board's own key is interpolated into a RegExp so that typing it offers the board's
 * tasks. BP-401 constrained what a key may be, but only on the way in and with no migration, so a
 * key made of regex punctuation stored before it is still there. Unescaped it threw inside a
 * useMemo, which is a render, which is the whole task page.
 *
 * By id, deliberately: `resolveProjectId` refuses a key that fails PROJECT_KEY_PATTERN, so such a
 * board answers 404 to its own key and is reachable only by its ObjectId — which every route
 * accepts first, and which is the URL this page renders under.
 */
test.describe("a board whose key is regex punctuation", () => {
  // A key that fails to COMPILE, not merely one that over-matches: `A.C` unescaped is a valid
  // regex and the page survives it, so it could not tell the fix from its absence.
  //
  // Written straight into the collection, which is the point rather than a shortcut: BP-401 refuses
  // this key at every route that writes one, and explicitly migrated nothing — so a board keyed
  // this way is one that predates that check, and the driver is what such a row looks like.
  const AWKWARD = "C(";

  test.beforeEach(async () => {
    const handle = await db();
    await handle.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { key: AWKWARD } });
  });

  test("opens its tasks, and still offers them by key", async ({ page }) => {
    await signIn(page);
    await page.goto(`/projects/${PROJECT_ID}/tasks/${HELD_TASK_NUMBER}`);

    // The page rendering at all is the fix: unescaped, this threw before anything was drawn
    await expect(page.getByText(HELD_TASK_TITLE).first()).toBeVisible();

    // And the trigger still does its job — escaped, not stripped
    const box = page.getByPlaceholder("Write a comment, @mention someone");
    await box.click();
    await box.pressSequentially(`Blocked by ${AWKWARD}-`);

    // This board's own tasks, not merely a listbox: escaped, not stripped
    await expect(
      page.getByRole("option", { name: SIBLING_TASK_TITLE, exact: false })
    ).toBeVisible();
  });
});
