import { test, expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { ADMIN_AUTH, MEMBER_AUTH } from "./api";
import {
  ADMIN_PASSWORD,
  ADMIN_USERNAME,
  DECOY_TASK_ID,
  DOTTED_FULL_NAME,
  DOTTED_ID,
  DOTTED_USERNAME,
  DECOY_TASK_NUMBER,
  FINISHED_TASK_ID,
  FINISHED_TASK_NUMBER,
  FINISHED_TASK_TITLE,
  MEMBER_ID,
  MEMBER_USERNAME,
  mentionsStoredFor,
  PROJECT_ID,
  PROJECT_KEY,
  PROJECT_NAME,
  SIBLING_TASK_ID,
  SIBLING_TASK_NUMBER,
  SIBLING_TASK_TITLE,
  storedActivity,
  TARGET_COLUMN,
  seed,
  seedDottedUser,
} from "./seed";
import { signIn as arriveSignedIn } from "./session";
import { typeAheadOfFrames } from "./held-frames";
import { TASK_TITLE_MAX_LENGTH } from "@/lib/identifiers";

/**
 * BP-385: the task detail surface — comments, mentions, watching, acceptance criteria,
 * dependency links, uploads and the history those actions write. The board-side effects of
 * these features are other specs' subject; this one lives where a person works on a task.
 *
 * Every server-side assertion waits for the write it checks: this view repaints optimistically
 * all over (autosaved fields especially), so what is on screen says nothing about the server.
 * Notifications are written fire-and-forget by design, so their assertions poll.
 */

test.beforeEach(seed);

/** The shape the server stores per checklist row, minus its own bookkeeping fields. */
interface ChecklistItem {
  text: string;
  done: boolean;
}

const boardUrl = `/projects/${PROJECT_KEY}`;
const taskUrl = (taskNumber: number) => `/projects/${PROJECT_KEY}/tasks/${taskNumber}`;

// A 1×1 transparent PNG; small enough to pass the upload limit, real enough to preview
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64"
);

async function signIn(page: Page) {
  await arriveSignedIn(page);
  await page.goto(boardUrl);
  await expect(page.getByRole("heading", { name: PROJECT_NAME })).toBeVisible();
}

/** Asserts the exact contract: creation answers 201, mutations of existing rows answer 200. */
async function expectWritten(write: Promise<{ status(): number }>, status: number) {
  expect((await write).status()).toBe(status);
}

/**
 * Every test seeds from scratch, and seeding empties the sessions too — so each one signs
 * in for itself before walking to the task. Direct navigation renders the full-page detail;
 * opening from the board is the modal's own test.
 */
async function openTask(page: Page, taskNumber: number) {
  await signIn(page);
  await page.goto(taskUrl(taskNumber));
  await expect(page.getByText(`${PROJECT_KEY}-${taskNumber}`).first()).toBeVisible();
}

function composer(page: Page): Locator {
  return page.getByPlaceholder("Write a comment, @mention someone");
}

/** The write this view is about, registered before the action that triggers it. */
function taskWrite(page: Page, method: string, urlPart: string) {
  return page.waitForResponse(
    (res) => res.request().method() === method && res.url().includes(urlPart)
  );
}

/**
 * BP-595. Adding a criterion is `fill` + Enter, and when no write follows, a bare
 * `waitForResponse` timeout says only that. Three causes need three different fixes: React never
 * saw the fill, so `add()` read an empty draft; the key was swallowed by the suggestion list; or
 * the write was made and lost.
 *
 * The criterion's own row is the one signal only React can produce — an empty box is not, because
 * a controlled `<textarea>` whose state never changed is reset to "" on the next commit, which
 * looks exactly like a handled Enter. When the row does not arrive, the box separates the first
 * two: still holding the text means the key never reached `add()`.
 */
async function addCriterion(page: Page, taskId: string, text: string) {
  const addBox = page.getByLabel("Add criterion");
  const saved = taskWrite(page, "PUT", `/tasks/${taskId}`);
  // An abandoned waitForResponse rejects when the page closes, on top of the message below
  void saved.catch(() => {});

  await addBox.fill(text);
  await addBox.press("Enter");

  // `exact`: a name matches on substring, and this helper is shared — "the build" would pass on
  // the row "the build passes". 5s is not a network budget: the row and the cleared box come out
  // of the same React commit as `add()`.
  const row = page.getByRole("checkbox", { name: text, exact: true });
  try {
    await expect(row).toBeVisible({ timeout: 5_000 });
  } catch (cause) {
    // Only "the row never arrived" is diagnosable here. Two rows, a closed page or the test's own
    // deadline must keep their own message rather than be retold as a story about React.
    if ((await row.count()) !== 0) throw cause;
    const held = await addBox.inputValue();
    throw new Error(
      held === ""
        ? `no criterion "${text}" was added and the box is empty: React never took the fill, so add() saw an empty draft and no write was attempted`
        : `no criterion "${text}" was added and the box still holds "${held}": the key never reached add()`,
      { cause }
    );
  }

  expect((await saved).status()).toBe(200);
}

async function readTask(request: APIRequestContext, taskNumber: number) {
  const res = await request.get(`/api/projects/${PROJECT_KEY}/tasks/${taskNumber}`, {
    headers: ADMIN_AUTH,
  });
  expect(res.status()).toBe(200);
  return res.json();
}

test("a card opened from the board opens as a dialog and closes back to it", async ({ page }) => {
  await signIn(page);
  await page.locator(`[data-column-body] a[href="${taskUrl(SIBLING_TASK_NUMBER)}"]`).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(`${PROJECT_KEY}-${SIBLING_TASK_NUMBER}`)).toBeVisible();
  // The title is an editable field here, not a heading
  await expect(dialog.getByLabel("Task title")).toHaveValue(SIBLING_TASK_TITLE);

  await dialog.getByRole("button", { name: "Close task" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_KEY}$`));
});

test("comments can be posted, edited and deleted, and say so while they last", async ({
  page,
}) => {
  await openTask(page, FINISHED_TASK_NUMBER);

  const posted = taskWrite(page, "POST", `/tasks/${FINISHED_TASK_ID}/comments`);

  await test.step("an empty composer cannot post", async () => {
    await expect(page.getByText("No comments yet")).toBeVisible();
    await expect(page.getByRole("button", { name: "Comment" })).toBeDisabled();
  });

  await test.step("posting shows the comment under its author", async () => {
    await composer(page).fill("First observation");
    await page.getByRole("button", { name: "Comment" }).click();
    await expectWritten(posted, 201);

    // Scoped to the comment's own card: the detail names its reporter and creator elsewhere
    const panel = page.locator("#main-content");
    const card = panel.locator("div.bg-bg-input", { hasText: "First observation" });
    await expect(card).toBeVisible();
    await expect(card.getByText("E2E Admin")).toBeVisible();
    await expect(panel.getByText("(edited)")).toHaveCount(0);
  });

  await test.step("editing marks the comment as edited", async () => {
    const card = page
      .locator("#main-content div.bg-bg-input", { hasText: "First observation" })
      .first();

    const saved = taskWrite(page, "PUT", `/tasks/${FINISHED_TASK_ID}/comments`);
    await card.getByRole("button", { name: "Edit" }).click();
    await card.locator("textarea").fill("First observation, revised");
    await card.getByRole("button", { name: "Save" }).click();
    await expectWritten(saved, 200);

    await expect(page.locator("#main-content").getByText("First observation, revised")).toBeVisible();
    await expect(page.locator("#main-content").getByText("(edited)")).toBeVisible();
  });

  await test.step("deleting asks once and then the thread is empty again", async () => {
    const card = page
      .locator("#main-content div.bg-bg-input", { hasText: "First observation, revised" })
      .first();
    await card.getByRole("button", { name: "Delete" }).click();

    const dialog = page.getByRole("dialog", { name: "Delete Comment?" });
    const deleted = taskWrite(page, "DELETE", `/tasks/${FINISHED_TASK_ID}/comments`);
    await dialog.getByRole("button", { name: "Delete" }).click();
    await expectWritten(deleted, 200);

    const panel = page.locator("#main-content");
    await expect(panel.getByText("No comments yet")).toBeVisible();
    await expect(panel.getByText(/First observation/)).toHaveCount(0);
  });
});

test("a mention lands in the mentioned user's feed", async ({ page, request }) => {
  await openTask(page, FINISHED_TASK_NUMBER);

  const posted = taskWrite(page, "POST", `/tasks/${FINISHED_TASK_ID}/comments`);
  await composer(page).fill("@member could you take a look at this?");
  await page.getByRole("button", { name: "Comment" }).click();
  await expectWritten(posted, 201);

  // The notification is dispatched without blocking the reply, so the feed is polled until
  // the write lands rather than read once on a clock
  await expect
    .poll(async () => {
      const res = await request.get("/api/notifications", { headers: MEMBER_AUTH });
      expect(res.status()).toBe(200);
      const feed = await res.json();
      return feed.some(
        (n: { type: string; task?: { taskNumber?: number } }) =>
          n.type === "mentioned" && n.task?.taskNumber === FINISHED_TASK_NUMBER
      );
    })
    .toBe(true);
});

// The typography plugin fences inline code with a backtick on each side and bolds it, so inline code
// read `npm test`, unstyled (BP-1064). A mention used to be bold code; it is a pill now (BP-1105)
test("inline code is a badge and a mention a pill naming the person, neither fenced in backticks", async ({ page }) => {
  await openTask(page, FINISHED_TASK_NUMBER);

  const posted = taskWrite(page, "POST", `/tasks/${FINISHED_TASK_ID}/comments`);
  await composer(page).fill("@member could you run `npm test` on this?\n\n```\nnpm run build\n```");
  await page.getByRole("button", { name: "Comment" }).click();
  await expectWritten(posted, 201);

  const look = (element: Locator) =>
    element.evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        fences: [getComputedStyle(node, "::before").content, getComputedStyle(node, "::after").content],
        background: style.backgroundColor,
        radius: parseFloat(style.borderTopLeftRadius),
        weight: style.fontWeight,
        mono: /mono|courier/i.test(style.fontFamily),
      };
    });
  const clear = "rgba(0, 0, 0, 0)";

  const mention = page.locator("span.mention", { hasText: "@E2E Member" });
  await expect(mention).toBeVisible();
  await expect(mention).toHaveAttribute("title", "@member");
  const pill = await look(mention);
  expect(pill.background).not.toBe(clear);
  expect(pill.radius).toBeGreaterThan(8);
  expect(pill.mono).toBe(false);

  const code = page.locator("p > code", { hasText: "npm test" });
  await expect(code).toBeVisible();
  const inline = await look(code);
  expect(inline).toMatchObject({ fences: ["none", "none"], weight: "400", mono: true });
  expect(inline.background).not.toBe(clear);

  const block = page.locator("pre > code", { hasText: "npm run build" });
  await expect(block).toBeVisible();
  expect(await look(block)).toMatchObject({ fences: ["none", "none"], background: clear });
});

// BP-1112. The pill read `@member`, the account's username, and a mention of the reader looked like
// anybody else's
test("a mention names the person, and the reader's own stands apart from the others", async ({ page }) => {
  await openTask(page, FINISHED_TASK_NUMBER);

  const posted = taskWrite(page, "POST", `/tasks/${FINISHED_TASK_ID}/comments`);
  await composer(page).fill(`@${ADMIN_USERNAME} and @member, both of you please`);
  await page.getByRole("button", { name: "Comment" }).click();
  await expectWritten(posted, 201);

  const comment = page.locator(".prose", { hasText: "both of you please" });
  const own = comment.locator("span.mention", { hasText: "@E2E Admin" });
  const other = comment.locator("span.mention", { hasText: "@E2E Member" });
  await expect(own).toHaveAttribute("title", `@${ADMIN_USERNAME}`);
  await expect(other).toHaveAttribute("title", "@member");
  await expect(comment).not.toContainText(`@${ADMIN_USERNAME} `);

  await expect(own).toHaveClass(/\bmention-self\b/);
  await expect(other).not.toHaveClass(/\bmention-self\b/);
  const paint = (element: Locator) =>
    element.evaluate((node) => {
      const style = getComputedStyle(node);
      return { background: style.backgroundColor, color: style.color };
    });
  const [ownPaint, otherPaint] = [await paint(own), await paint(other)];
  expect(ownPaint.background).not.toBe(otherPaint.background);
  expect(ownPaint.color).not.toBe(otherPaint.color);
});

// BP-1113. The pill shows the name, and a copy of it pasted into another comment mentioned nobody
test("copying a comment puts back the username each pill was written as", async ({ page, browserName }) => {
  test.skip(browserName === "webkit", "WebKit refuses to read the clipboard back here, with clipboard-read granted");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await openTask(page, FINISHED_TASK_NUMBER);

  const posted = taskWrite(page, "POST", `/tasks/${FINISHED_TASK_ID}/comments`);
  await composer(page).fill(`@${ADMIN_USERNAME}, I typed @E2E Member by hand, the pill is @member`);
  await page.getByRole("button", { name: "Comment" }).click();
  await expectWritten(posted, 201);

  const body = page.locator(".prose p", { hasText: "the pill is" });
  await expect(body).toHaveText("@E2E Admin, I typed @E2E Member by hand, the pill is @E2E Member");

  const copy = async (fromOffsetInFirstPill: number) => {
    await page.evaluate(() => navigator.clipboard.writeText(""));
    await body.evaluate((p, offset) => {
      const range = document.createRange();
      range.setStart(p.querySelector("span.mention")!.firstChild!, offset);
      range.setEndAfter(p.lastChild!);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    }, fromOffsetInFirstPill);
    await page.keyboard.press("ControlOrMeta+c");
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).not.toBe("");
    return page.evaluate(async () => {
      const [item] = await navigator.clipboard.read();
      return {
        text: await (await item.getType("text/plain")).text(),
        html: await (await item.getType("text/html")).text(),
      };
    });
  };

  await test.step("a whole comment comes back as it was typed, the hand-typed name included", async () => {
    const whole = await copy(0);
    expect(whole.text).toBe(`@${ADMIN_USERNAME}, I typed @E2E Member by hand, the pill is @member`);
    expect(whole.html).toContain(`@${ADMIN_USERNAME}, I typed @E2E Member by hand, the pill is @member`);
    expect(whole.html).not.toContain("data-username");
  });

  await test.step("a pill cut in half is copied as the part of the name that was selected", async () => {
    const half = await copy(5);
    expect(half.text).toBe("Admin, I typed @E2E Member by hand, the pill is @member");
    expect(half.html).toContain("Admin, I typed");
    expect(half.html).not.toContain(`@${ADMIN_USERNAME}`);
    expect(half.html).not.toContain("@E2E Admin");
  });
});

// BP-1113. History stores an assignee as a username, and read it out as one beside everybody's name
test("the history tab names the person a task was assigned to", async ({ page }) => {
  await openTask(page, FINISHED_TASK_NUMBER);

  const saved = taskWrite(page, "PUT", `/tasks/${FINISHED_TASK_ID}`);
  await page.getByRole("combobox", { name: "Assignee" }).click();
  await page.getByRole("option", { name: "E2E Member" }).click();
  await expectWritten(saved, 200);

  await expect
    .poll(async () => (await storedActivity(FINISHED_TASK_ID)).find((a) => a.field === "assignee")?.newValue)
    .toBe("member");
  await page.reload();

  await page.getByRole("tab", { name: /History/ }).click();
  const row = page.getByText(/changed assignee from .+ to E2E Member$/);
  await expect(row).toBeVisible();
  await expect(page.getByText(/changed assignee from .+ to member$/)).toHaveCount(0);
});

// BP-1105. A username may hold a dot, and the mention stopped at it: `@jan.kowalski` asked for
// `jan` and told nobody. The domain of an e-mail address read as a mention of whoever had its name.
test("a dotted username is offered, mentioned and told whole, and an e-mail address mentions nobody", async ({
  page,
}) => {
  await seedDottedUser();
  await openTask(page, FINISHED_TASK_NUMBER);

  const box = composer(page);
  await box.click();
  await box.pressSequentially("@jan.k");
  const option = page.getByRole("option", { name: new RegExp(DOTTED_USERNAME.replace(".", "\\.")) });
  await expect(option).toBeVisible();
  await expect(option).toContainText(DOTTED_FULL_NAME);
  await page.keyboard.press("Enter");
  await expect(box).toHaveValue(`@${DOTTED_USERNAME} `);
  // In emphasis, which the server read as the raw text `_@jan…_` and so mentioned nobody; and an
  // address with no dot in its domain, which GFM does not make a link of. Filled rather than typed
  // around: Home and End scroll a textarea on macOS instead of moving its caret
  await box.fill(`_@${DOTTED_USERNAME}_ please write to me@member or ops@member.example.`);

  const posted = taskWrite(page, "POST", `/tasks/${FINISHED_TASK_ID}/comments`);
  await page.getByRole("button", { name: "Comment" }).click();
  await expectWritten(posted, 201);

  const comment = page.locator(".prose", { hasText: "ops@member.example" });
  await expect(comment.locator("em span.mention")).toHaveText([`@${DOTTED_FULL_NAME}`]);
  await expect(comment.locator("span.mention")).toHaveAttribute("title", `@${DOTTED_USERNAME}`);

  await expect.poll(() => mentionsStoredFor(DOTTED_ID)).toBe(1);
  // Dispatched with the first, so it has landed by now if it was ever going to
  expect(await mentionsStoredFor(MEMBER_ID)).toBe(0);
});

// BP-1106: the modal closed on the same Escape that closed the comment's suggestion list
test("Escape in a comment over the board closes the suggestions, not the task", async ({ page }) => {
  await arriveSignedIn(page);
  await page.goto(boardUrl);
  await page.getByRole("link", { name: new RegExp(SIBLING_TASK_TITLE) }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Task title")).toHaveValue(SIBLING_TASK_TITLE);

  const box = dialog.getByPlaceholder("Write a comment, @mention someone");
  await box.click();
  await box.pressSequentially("ask @mem");
  await expect(dialog.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("Escape");

  await expect(dialog.getByRole("listbox")).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(box).toHaveValue("ask @mem");

  // The control: with nothing left to close, Escape is the modal's again
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

// BP-1107. react-markdown parses while it renders: 6,000 `>` stalled the tab, then threw out of the
// tree and took the task page down for everyone who opened it, until the comment was deleted
test("a comment and a description nested past what the parser can follow are shown as text, and the task still opens", async ({
  page,
  request,
}) => {
  const base = `/api/projects/${PROJECT_ID}/tasks/${FINISHED_TASK_ID}`;
  const nested = (end: string) => `${">".repeat(6000)}${end}`;
  expect((await request.post(`${base}/comments`, { headers: ADMIN_AUTH, data: { body: nested("c") } })).status()).toBe(201);
  expect((await request.put(base, { headers: ADMIN_AUTH, data: { description: nested("d") } })).status()).toBe(200);
  // The control, posted after: an ordinary comment is still read as markdown
  expect(
    (await request.post(`${base}/comments`, { headers: ADMIN_AUTH, data: { body: "an *ordinary* comment" } })).status()
  ).toBe(201);

  await openTask(page, FINISHED_TASK_NUMBER);

  await expect(page.getByLabel("Task title")).toHaveValue(FINISHED_TASK_TITLE);
  const raw = page.locator("[data-markdown=raw]");
  await expect(raw).toHaveCount(2);
  expect(await raw.evaluateAll((nodes) => nodes.map((n) => n.textContent))).toEqual([nested("d"), nested("c")]);
  await expect(page.locator("[data-markdown=note]")).toHaveCount(2);
  await expect(page.locator(".prose em", { hasText: "ordinary" })).toBeVisible();
});

// The parser is quadratic in the shape of a body, and 100,000 characters of the wrong shape froze a
// tab for 40 seconds. Past the longest comment a description is shown as text, and says so
test("a description longer than a comment may be is shown as text, with a note, and the task opens", async ({
  page,
  request,
}) => {
  const description = `# Spec\n\n${"word ".repeat(5000)}`;
  const base = `/api/projects/${PROJECT_ID}/tasks/${FINISHED_TASK_ID}`;
  expect((await request.put(base, { headers: ADMIN_AUTH, data: { description } })).status()).toBe(200);

  await openTask(page, FINISHED_TASK_NUMBER);

  await expect(page.getByLabel("Task title")).toHaveValue(FINISHED_TASK_TITLE);
  await expect(page.locator("[data-markdown=note]")).toHaveText(/plain text/);
  expect(await page.locator("[data-markdown=raw]").evaluate((n) => n.textContent)).toBe(description);
  await expect(page.locator(".prose h1", { hasText: "Spec" })).toHaveCount(0);
});

test("watching puts a person on the list and their feed keeps following the task", async ({
  page,
  request,
}) => {
  await openTask(page, DECOY_TASK_NUMBER);

  await test.step("watching registers and says so", async () => {
    const watched = taskWrite(page, "POST", `/tasks/${DECOY_TASK_ID}/watch`);
    await page.getByRole("button", { name: "Watch", exact: true }).click();
    await expect((await watched).json()).resolves.toMatchObject({ watching: true });

    await expect(page.getByRole("button", { name: /Watching\s*\(1\)/ })).toBeVisible();
    const task = await readTask(request, DECOY_TASK_NUMBER);
    expect(task.watchers).toHaveLength(1);
  });

  await test.step("a second watcher joins through the API", async () => {
    const joined = await request.post(
      `/api/projects/${PROJECT_KEY}/tasks/${DECOY_TASK_ID}/watch`,
      { headers: MEMBER_AUTH, data: {} }
    );
    expect(joined.status()).toBe(200);

    const task = await readTask(request, DECOY_TASK_NUMBER);
    expect(task.watchers).toHaveLength(2);

    // The join happened behind this page's back, so its counter learns on a reload
    await page.reload();
    await expect(page.getByRole("button", { name: /Watching\s*\(2\)/ })).toBeVisible();
  });

  await test.step("a change reaches the watcher who never had the page open", async () => {
    const moved = taskWrite(page, "PATCH", `/tasks/${DECOY_TASK_ID}/status`);
    await page.getByRole("combobox", { name: "Status" }).click();
    await page.getByRole("option", { name: "In Progress" }).click();
    expect((await moved).status()).toBe(200);

    await expect
      .poll(async () => {
        const res = await request.get("/api/notifications", { headers: MEMBER_AUTH });
        expect(res.status()).toBe(200);
        const feed = await res.json();
        return feed.some(
          (n: { type: string; task?: { taskNumber?: number } }) =>
            n.type === "status_changed" && n.task?.taskNumber === DECOY_TASK_NUMBER
        );
      })
      .toBe(true);
  });

  await test.step("unwatching takes the person off again", async () => {
    const unwatched = taskWrite(page, "POST", `/tasks/${DECOY_TASK_ID}/watch`);
    await page.getByRole("button", { name: /Watching\s*\(2\)/ }).click();
    await expect((await unwatched).json()).resolves.toMatchObject({ watching: false });

    await expect(page.getByRole("button", { name: /^Watch(?!ing)/ })).toBeVisible();
    const task = await readTask(request, DECOY_TASK_NUMBER);
    expect(task.watchers).toHaveLength(1);
  });
});

test("a read of the task that was in flight when someone unwatches does not put them back on the list", async ({ page }) => {
  await openTask(page, DECOY_TASK_NUMBER);
  const watched = taskWrite(page, "POST", `/tasks/${DECOY_TASK_ID}/watch`);
  await page.getByRole("button", { name: "Watch", exact: true }).click();
  await expectWritten(watched, 200);
  await expect(page.getByRole("button", { name: /Watching\s*\(1\)/ })).toBeVisible();

  // The status change ends in a re-read of the task. Hold that read after the server has answered
  // it, so what it carries is the task as it was before the unwatch.
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held: () => void = () => {};
  const heldRead = new Promise<void>((resolve) => (held = resolve));
  const taskRead = new RegExp(`/api/projects/[^/]+/tasks/${DECOY_TASK_NUMBER}$`);
  await page.route(taskRead, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const answered = await route.fetch();
    held();
    await gate;
    return route.fulfill({ response: answered });
  });

  await page.getByRole("combobox", { name: "Status" }).click();
  await page.getByRole("option", { name: "In Progress" }).click();
  await heldRead;

  const unwatched = taskWrite(page, "POST", `/tasks/${DECOY_TASK_ID}/watch`);
  await page.getByRole("button", { name: /Watching\s*\(1\)/ }).click();
  await expectWritten(unwatched, 200);
  await expect(page.getByRole("button", { name: /^Watch(?!ing)/ })).toBeVisible();

  release();
  await expect(page.getByRole("combobox", { name: "Status" })).toContainText("In Progress");
  await expect(page.getByRole("button", { name: /^Watch(?!ing)/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Watching/ })).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/**
 * BP-1122. A REST or MCP client that reads a task and PUTs the whole object back resends its
 * assignee. That echo used to tell the holder "assigned to you" again and put them back on the
 * watch list they had just left.
 */
test("an edit that resends the holder neither tells them again nor re-watches them", async ({ page, request }) => {
  const assigned = `${PROJECT_KEY}-${SIBLING_TASK_NUMBER} assigned to you`;
  const memberFeed = async () => {
    const res = await request.get("/api/notifications", { headers: MEMBER_AUTH });
    expect(res.status()).toBe(200);
    return ((await res.json()) as { type: string; title: string }[]).filter((n) =>
      n.title.includes(`${PROJECT_KEY}-${SIBLING_TASK_NUMBER}`)
    );
  };
  const ofType = async (type: string) => (await memberFeed()).filter((n) => n.type === type).length;

  await test.step("a real hand-over tells the member once and watches for them", async () => {
    const handed = await request.put(`/api/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_ID}`, {
      headers: ADMIN_AUTH,
      data: { assignee: MEMBER_USERNAME },
    });
    expect(handed.status(), await handed.text()).toBe(200);
    await expect.poll(() => ofType("task_assigned")).toBe(1);
    expect((await readTask(request, SIBLING_TASK_NUMBER)).watchers).toEqual([String(MEMBER_ID)]);
  });

  await test.step("the member stops watching it", async () => {
    await arriveSignedIn(page, "member");
    await page.goto(taskUrl(SIBLING_TASK_NUMBER));
    const unwatched = taskWrite(page, "POST", `/tasks/${SIBLING_TASK_ID}/watch`);
    await page.getByRole("button", { name: /Watching\s*\(1\)/ }).click();
    await expect((await unwatched).json()).resolves.toMatchObject({ watching: false });
    await expect(page.getByRole("button", { name: /^Watch(?!ing)/ })).toBeVisible();
  });

  await test.step("a client sends the whole task back, renamed and moved, holder included", async () => {
    const read = await readTask(request, SIBLING_TASK_NUMBER);
    const resent = await request.put(`/api/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_ID}`, {
      headers: ADMIN_AUTH,
      data: {
        title: `${read.title} (renamed)`,
        description: read.description,
        priority: read.priority,
        status: TARGET_COLUMN.id,
        assignee: read.assignee.username,
      },
    });
    expect(resent.status(), await resent.text()).toBe(200);
    const after = await resent.json();
    expect(after.assignee?.username).toBe(MEMBER_USERNAME);
    expect(after.status).toBe(TARGET_COLUMN.id);
  });

  await test.step("the member's feed and watch list are as they left them", async () => {
    // Notifications are written after the answer, so wait for one sent a whole request later
    const mention = await request.post(`/api/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_ID}/comments`, {
      headers: ADMIN_AUTH,
      data: { body: `@${MEMBER_USERNAME} renamed it` },
    });
    expect(mention.status(), await mention.text()).toBe(201);
    await expect.poll(() => ofType("mentioned")).toBe(1);

    expect(await ofType("task_assigned")).toBe(1);
    expect((await readTask(request, SIBLING_TASK_NUMBER)).watchers).not.toContain(String(MEMBER_ID));

    await page.reload();
    await expect(page.getByRole("button", { name: /^Watch(?!ing)/ })).toBeVisible();
    await page.goto("/notifications");
    await expect(page.getByText(/mentioned you in/).first()).toBeVisible();
    await expect(page.getByText(assigned, { exact: true })).toHaveCount(1);
  });
});

test("acceptance criteria tick, count, persist and reach the card", async ({ page, request }) => {
  await openTask(page, FINISHED_TASK_NUMBER);

  const detail = page.locator("#main-content");

  await test.step("adding two criteria starts both unticked", async () => {
    await addCriterion(page, String(FINISHED_TASK_ID), "the build passes");
    await addCriterion(page, String(FINISHED_TASK_ID), "the docs mention it");

    await expect(detail.getByText("0/2")).toBeVisible();
  });

  await test.step("ticking one moves the counter", async () => {
    const ticked = taskWrite(page, "PUT", `/tasks/${FINISHED_TASK_ID}`);
    await page.getByRole("checkbox", { name: "the build passes" }).click();
    await ticked;

    await expect(detail.getByText("1/2")).toBeVisible();
    const task = await readTask(request, FINISHED_TASK_NUMBER);
    expect(task.checklist.map(({ text, done }: ChecklistItem) => ({ text, done }))).toEqual([
      { text: "the build passes", done: true },
      { text: "the docs mention it", done: false },
    ]);
  });

  await test.step("what the counter says survives a reload", async () => {
    await page.reload();
    await expect(detail.getByText("1/2")).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "the build passes" })).toBeChecked();
  });

  await test.step("removing one leaves the other", async () => {
    const removed = taskWrite(page, "PUT", `/tasks/${FINISHED_TASK_ID}`);
    await page.getByRole("button", { name: "Remove criterion 2" }).click();
    await removed;

    await expect(detail.getByText("1/1")).toBeVisible();
    const task = await readTask(request, FINISHED_TASK_NUMBER);
    expect(task.checklist.map(({ text, done }: ChecklistItem) => ({ text, done }))).toEqual([
      { text: "the build passes", done: true },
    ]);
  });

  await test.step("the card carries the progress onto the board", async () => {
    await page.goto(boardUrl);
    const card = page
      .locator(`[data-column-body] a[href="${taskUrl(FINISHED_TASK_NUMBER)}"]`)
      .first();
    await expect(card).toBeVisible();
    await expect(card.getByText("1/1")).toBeVisible();
  });
});

test("dependencies: a blocker is linked by key, shown, and removable", async ({
  page,
  request,
}) => {
  await openTask(page, DECOY_TASK_NUMBER);

  await test.step("picking a task by its key links it as a blocker", async () => {
    await page.getByRole("button", { name: "+ Add Dependency" }).click();

    await page.getByPlaceholder(/search tasks/i).fill(`${PROJECT_KEY}-${SIBLING_TASK_NUMBER}`);

    const linked = taskWrite(page, "POST", `/tasks/${DECOY_TASK_ID}/links`);
    await page.getByRole("button", { name: SIBLING_TASK_TITLE }).click();
    expect((await linked).status()).toBe(200);

    await expect(page.getByText("Dependency added")).toBeVisible(); // toast
    // The section's own heading, not any text containing the phrase. Since BP-658 the history
    // panel on this same page says "marked this task as blocked by TP-3", and `getByText` is a
    // case-insensitive substring match — so the unscoped locator could resolve to the history row
    // as well. Intermittently: that panel refetches asynchronously after the write, so whether it
    // already holds the row depends on which lands first.
    const blockedBy = page.getByRole("heading", { name: "Blocked by" }).locator("..");
    await expect(blockedBy.getByText(`${PROJECT_KEY}-${SIBLING_TASK_NUMBER}`)).toBeVisible();
    await expect(blockedBy.getByText(SIBLING_TASK_TITLE)).toBeVisible();

    const task = await readTask(request, DECOY_TASK_NUMBER);
    expect(task.blockedBy.map((b: { _id: string }) => b._id)).toContain(String(SIBLING_TASK_ID));
  });

  await test.step("removing it clears the list and the server", async () => {
    const removed = taskWrite(page, "DELETE", `/tasks/${DECOY_TASK_ID}/links`);
    await page.getByRole("button", { name: `Unlink ${PROJECT_KEY}-${SIBLING_TASK_NUMBER}` }).click();
    await expectWritten(removed, 200);

    await expect(page.getByRole("heading", { name: "Blocked by" })).toHaveCount(0);
    const task = await readTask(request, DECOY_TASK_NUMBER);
    expect(task.blockedBy).toEqual([]);
  });
});

test("uploads: an image attaches into the description, an oversized one is refused", async ({
  page,
  request,
}) => {
  await openTask(page, FINISHED_TASK_NUMBER);

  // The description renders read-only until somebody asks to change it
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const descriptionField = page
    .locator("section")
    // By its heading exactly: hasText is a case-insensitive substring, and the History panel below
    // now says "edited the description" in a section of its own that also holds a textarea
    .filter({ has: page.getByText("Description", { exact: true }) })
    .locator("textarea");
  const fileInput = page.locator('input[type="file"]');

  await test.step("attaching inserts markdown and persists it", async () => {
    const uploaded = taskWrite(page, "POST", "/api/uploads");
    await fileInput.setInputFiles({ name: "proof.png", mimeType: "image/png", buffer: TINY_PNG });
    await expectWritten(uploaded, 200);

    await expect(descriptionField).toHaveValue(/!\[.*\]\(.+\)/);

    const saved = taskWrite(page, "PUT", `/tasks/${FINISHED_TASK_ID}`);
    await descriptionField.blur();
    await saved;
    const task = await readTask(request, FINISHED_TASK_NUMBER);
    expect(task.description).toMatch(/!\[.*\]\(.+\)/);
  });

  await test.step("a file past the size limit answers 413 and inserts nothing", async () => {
    const before = await descriptionField.inputValue();

    const refused = taskWrite(page, "POST", "/api/uploads");
    await fileInput.setInputFiles({
      name: "too-big.png",
      mimeType: "image/png",
      buffer: Buffer.alloc(6 * 1024 * 1024, 0),
    });
    // 413 specifically: the route answers 400 for a missing file, a missing projectId and a
    // disallowed type, all before it ever reaches the size check this step is about
    const response = await refused;
    expect(response.status()).toBe(413);
    expect(await response.text()).toMatch(/Maximum size is 5MB/);

    // A one-shot check after a settle, not a retrying matcher: the value is already `before`, so
    // toHaveValue would pass on its first poll and never see an insert landing a tick later
    await page.waitForTimeout(1_000);
    expect(await descriptionField.inputValue()).toBe(before);
    // BP-921: the refusal used to reach the console and nobody else
    await expect(page.getByTestId("upload-error")).toHaveText("File too large. Maximum size is 5MB.");
  });

  await test.step("the stored file answers only to somebody carrying credentials", async () => {
    const markdown = (await readTask(request, FINISHED_TASK_NUMBER)).description;
    const fileId = markdown.match(/\((.+)\)/)?.[1] ?? "";
    const bare = await request.get(fileId); // no Authorization header at all
    expect([401, 403]).toContain(bare.status());

    // The control: without it a route refusing everybody reads exactly like a working guard
    const carried = await request.get(fileId, { headers: ADMIN_AUTH });
    expect(carried.status()).toBe(200);
    expect(carried.headers()["content-type"]).toContain("image/png");
  });
});

// BP-1337
test("uploads: what is typed straight after a file is attached follows it", async ({ page }) => {
  await openTask(page, FINISHED_TASK_NUMBER);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const field = page
    .locator("section")
    .filter({ has: page.getByText("Description", { exact: true }) })
    .locator("textarea");
  await field.fill("before after");
  await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(7, 7));

  const attach = async () => {
    await page.locator('input[type="file"]').setInputFiles({ name: "proof.png", mimeType: "image/png", buffer: TINY_PNG });
    await expect(field).toHaveValue(/!\[.*\]\(.+\)/);
  };
  await typeAheadOfFrames(page, attach, "soon", "er");

  await expect(field).toHaveValue(/^before !\[.*\]\(.+\)\nsoonerafter$/);
});

test("uploads: an HTML file attaches as a link and is served as a download, never rendered", async ({
  page,
  request,
}) => {
  await openTask(page, FINISHED_TASK_NUMBER);

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const descriptionField = page
    .locator("section")
    .filter({ has: page.getByText("Description", { exact: true }) })
    .locator("textarea");

  const uploaded = taskWrite(page, "POST", "/api/uploads");
  await page.locator('input[type="file"]').setInputFiles({
    name: "report.html",
    mimeType: "text/html",
    buffer: Buffer.from("<h1>report</h1><script>document.title = 'ran'</script>"),
  });
  await expectWritten(uploaded, 200);
  // A link, not the ![image](…) an image gets
  await expect(descriptionField).toHaveValue(/(?<!!)\[report\.html\]\(.+\)/);

  const saved = taskWrite(page, "PUT", `/tasks/${FINISHED_TASK_ID}`);
  await descriptionField.blur();
  await expectWritten(saved, 200);

  const fileId = (await readTask(request, FINISHED_TASK_NUMBER)).description.match(/\[report\.html\]\((.+?)\)/)?.[1] ?? "";
  const bare = await request.get(fileId);
  expect([401, 403]).toContain(bare.status());

  const carried = await request.get(fileId, { headers: ADMIN_AUTH });
  expect(carried.status()).toBe(200);
  expect(carried.headers()["content-type"]).toContain("text/html");
  expect(carried.headers()["content-disposition"]).toBe("attachment");
  expect(carried.headers()["x-content-type-options"]).toBe("nosniff");
});

test("the history tab narrates a status change with both columns named", async ({ page }) => {
  await openTask(page, FINISHED_TASK_NUMBER);

  await test.step("a status change is announced with both columns named", async () => {
    const moved = taskWrite(page, "PATCH", `/tasks/${FINISHED_TASK_ID}/status`);
    await page.getByRole("combobox", { name: "Status" }).click();
    await page.getByRole("option", { name: "In Progress" }).click();
    await expectWritten(moved, 200);
  });

  // The activity log is written fire-and-forget beside the status write, so the reload is
  // gated on the entry actually existing — reloading sooner hands the History tab's one-shot
  // fetch a board that does not know yet what just happened
  await expect.poll(async () => {
    const activity = await storedActivity(FINISHED_TASK_ID);
    return activity[0] && {
      ...activity[0],
    };
  }).toMatchObject({
    action: "status_changed",
    field: "status",
    oldValue: "todo",
    newValue: "in_progress",
  });

  await page.reload();

  await test.step("the timeline tells the story", async () => {
    await page.getByRole("tab", { name: /History/ }).click();
    await expect(
      page.getByText("changed status from To Do to In Progress")
    ).toBeVisible();
  });

  await test.step("and the server agrees with the telling", async () => {
    const activity = await storedActivity(FINISHED_TASK_ID);
    expect(activity[0]).toMatchObject({
      action: "status_changed",
      field: "status",
      oldValue: "todo",
      newValue: "in_progress",
    });
  });
});

/**
 * BP-437. `title` is `required` on the schema, so a blank one used to be refused by Mongoose's
 * updateValidators rather than by the route, and the ValidationError nobody catches left as a 500.
 *
 * Driven as the gesture that finds it: this field saves on change, so selecting the title and
 * deleting it — what a person does on the way to typing a new one — sends the empty value. The
 * status is the whole subject, so it is read off the response rather than inferred from the screen.
 */
test("clearing the title is refused rather than crashing, and the stored one survives", async ({
  page,
  request,
}) => {
  await openTask(page, SIBLING_TASK_NUMBER);
  const field = page.getByLabel("Task title");
  await expect(field).toHaveValue(SIBLING_TASK_TITLE);

  await test.step("emptying it answers 400, not 500", async () => {
    const refused = taskWrite(page, "PUT", `/tasks/${SIBLING_TASK_ID}`);
    await field.fill("");
    expect((await refused).status()).toBe(400);
  });

  await test.step("and the title on the server is untouched", async () => {
    // Read from the API, not from the field: what the field holds is the text this test typed,
    // which is true whether the write was refused or lost.
    expect((await readTask(request, SIBLING_TASK_NUMBER)).title).toBe(SIBLING_TASK_TITLE);
  });

  // The control. Without it, "the write was refused" is equally consistent with a guard that
  // refuses every title, and this screen would be broken rather than fixed.
  await test.step("an ordinary rename still saves", async () => {
    const saved = taskWrite(page, "PUT", `/tasks/${SIBLING_TASK_ID}`);
    await field.fill("Renamed after the refusal");
    expect((await saved).status()).toBe(200);
    expect((await readTask(request, SIBLING_TASK_NUMBER)).title).toBe("Renamed after the refusal");
  });
});

/**
 * BP-440. BP-437 refuses the titles `trim()` empties; a zero-width space is not one of them, so a
 * title of a single U+200B was stored and painted an entirely blank heading here and on the board —
 * the outcome that change exists to prevent, one paste further along. Nothing capped the length at
 * any layer either, and the title is interpolated into a Slack payload downstream.
 */
test("an invisible title is refused, and one past the cap never reaches the database", async ({
  page,
  request,
}) => {
  await openTask(page, SIBLING_TASK_NUMBER);
  const field = page.getByLabel("Task title");
  await expect(field).toHaveValue(SIBLING_TASK_TITLE);

  await test.step("a title of one zero-width space answers 400", async () => {
    const refused = taskWrite(page, "PUT", `/tasks/${SIBLING_TASK_ID}`);
    // Built from its code point rather than pasted: the character is as invisible in this file as
    // it is on the board, and a diff cannot show what it does not paint.
    await field.fill(String.fromCodePoint(0x200b));
    expect((await refused).status()).toBe(400);
  });

  await test.step("and the blank one is reported in the server's own words", async () => {
    await expect(saveStatus(page).getByRole("button")).toHaveText("⚠ Title is required. Retry");
  });

  await test.step("the title on the server is untouched", async () => {
    // Read from the API, not from the field: what the field holds is the text this test typed,
    // which is true whether the write was refused or lost.
    expect((await readTask(request, SIBLING_TASK_NUMBER)).title).toBe(SIBLING_TASK_TITLE);
  });

  /**
   * The cap asserted on the outcome rather than on the status code, because two defences stand in
   * front of it and either one is a pass: the field's own maxLength may cut the paste to the cap
   * before a request exists, and the server refuses whatever survives that. What must not happen —
   * what nothing prevented before — is a stored title longer than the cap.
   */
  await test.step("a title past the cap never reaches the database", async () => {
    // The write is awaited rather than the read polled: reading before it lands would pass against
    // a server that stores anything, which is the state this test was written from.
    const write = taskWrite(page, "PUT", `/tasks/${SIBLING_TASK_ID}`);
    await field.fill("a".repeat(TASK_TITLE_MAX_LENGTH + 1));
    await write;

    const stored = (await readTask(request, SIBLING_TASK_NUMBER)).title as string;
    expect(stored.length).toBeLessThanOrEqual(TASK_TITLE_MAX_LENGTH);
  });

  // The control, at the boundary: without it a guard refusing every title would pass everything
  // above, and a cap off by one would look identical to a cap that works. A different character
  // from the step before, so the field's value genuinely changes and the autosave genuinely fires.
  await test.step("a title of visible characters, exactly at the cap, still saves", async () => {
    const atTheCap = "b".repeat(TASK_TITLE_MAX_LENGTH);
    const saved = taskWrite(page, "PUT", `/tasks/${SIBLING_TASK_ID}`);
    await field.fill(atTheCap);
    expect((await saved).status()).toBe(200);
    expect((await readTask(request, SIBLING_TASK_NUMBER)).title).toBe(atTheCap);
  });
});

/**
 * The autosave line under the title. Filtered rather than taken by position: the top bar has a
 * live region of its own, and this one has to be found in every state it reports — including the
 * failure, which is the state that used to have no live region at all.
 */
function saveStatus(page: Page): Locator {
  return page
    .locator("#main-content [aria-live='polite']")
    .filter({ hasText: /All changes saved|Saving|Retry/ });
}

/**
 * BP-439. BP-437 turned the blank title's 500 into a 400 that says "Title is required", and the
 * screen went on printing "Save failed" — the same nothing, in the scenario that justified the
 * change. Driven the way a person meets it: the refused title stays in the draft, so the next edit
 * to a DIFFERENT field goes out beside it and is refused for the same reason, which is precisely
 * when being told the reason decides whether the screen is recoverable.
 */
test("a refused autosave says what the server refused, and keeps saying it", async ({ page }) => {
  await openTask(page, SIBLING_TASK_NUMBER);
  const field = page.getByLabel("Task title");
  await expect(field).toHaveValue(SIBLING_TASK_TITLE);
  await expect(saveStatus(page)).toHaveText("All changes saved");

  await test.step("clearing the title is reported in the server's own words", async () => {
    const refused = taskWrite(page, "PUT", `/tasks/${SIBLING_TASK_ID}`);
    await field.fill("");
    expect((await refused).status()).toBe(400);

    await expect(saveStatus(page).getByRole("button")).toHaveText("⚠ Title is required. Retry");
  });

  await test.step("and so is the next edit, which the refused title takes down with it", async () => {
    const refused = taskWrite(page, "PUT", `/tasks/${SIBLING_TASK_ID}`);
    await page.getByRole("combobox", { name: "Priority", exact: true }).click();
    await page
      .getByRole("listbox", { name: "Priority", exact: true })
      .getByRole("option", { name: "High", exact: true })
      .click();
    expect((await refused).status()).toBe(400);

    await expect(saveStatus(page).getByRole("button")).toHaveText("⚠ Title is required. Retry");
  });

  // The control. Without it, a line that always reads "Title is required" would pass every
  // assertion above while telling the reader the same one thing forever.
  await test.step("a title the server accepts puts the line back", async () => {
    const saved = taskWrite(page, "PUT", `/tasks/${SIBLING_TASK_ID}`);
    await field.fill("Renamed after the refusal");
    expect((await saved).status()).toBe(200);

    await expect(saveStatus(page)).toHaveText("All changes saved");
  });
});

/**
 * BP-437, the same mine one section lower. `checklist[].text` is `required` too, so emptying a
 * criterion sent `text: ""` and got the identical escaped ValidationError as a blank title.
 *
 * Adding one is the control that matters most here: `CriteriaSection` refuses to append a blank,
 * so the guard must never be reachable by the constructive gesture — only by the destructive one.
 */
test("emptying an acceptance criterion is refused, and the stored one survives", async ({
  page,
  request,
}) => {
  await openTask(page, FINISHED_TASK_NUMBER);

  await test.step("a criterion is added the ordinary way", async () => {
    await addCriterion(page, String(FINISHED_TASK_ID), "the build passes");
  });

  await test.step("clearing it answers 400, not 500", async () => {
    await page.getByRole("button", { name: "Criterion 1", exact: true }).click();

    // The edit-mode render settled, read off React's own state rather than a clock. Clicking swaps
    // a rendered div for a textarea, and a fill landing inside that swap is dropped: the value goes
    // into the DOM, React's state keeps the old one, no change event, no save — and the wait below
    // then times out on a request that was never sent. This assertion is a *pre-write* read, so the
    // value can only have come from React. Without it the test failed two runs in three.
    const box = page.getByRole("textbox", { name: "Criterion 1" });
    await expect(box).toHaveValue("the build passes");

    const refused = taskWrite(page, "PUT", `/tasks/${FINISHED_TASK_ID}`);
    await box.fill("");
    expect((await refused).status()).toBe(400);
  });

  // BP-440, the same field family: a criterion of one zero-width space is not empty and paints
  // nothing, so the row would have been stored and then shown as a checkbox with no text beside it.
  await test.step("and so does replacing it with a zero-width space", async () => {
    const box = page.getByRole("textbox", { name: "Criterion 1" });
    const refused = taskWrite(page, "PUT", `/tasks/${FINISHED_TASK_ID}`);
    await box.fill(String.fromCodePoint(0x200b));
    expect((await refused).status()).toBe(400);
  });

  await test.step("and the criterion on the server is untouched", async () => {
    const stored = (await readTask(request, FINISHED_TASK_NUMBER)).checklist as ChecklistItem[];
    expect(stored.map((i) => i.text)).toEqual(["the build passes"]);
  });
});

test("a touch screen shows the controls a mouse finds by hovering", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    await openTask(page, FINISHED_TASK_NUMBER);
    await addCriterion(page, String(FINISHED_TASK_ID), "the build passes");

    const posted = taskWrite(page, "POST", `/tasks/${FINISHED_TASK_ID}/comments`);
    await page.getByRole("textbox", { name: "Add a comment" }).fill("Seen from a phone");
    await page.getByRole("button", { name: "Post comment" }).click();
    await expectWritten(posted, 201);

    const remove = page.getByRole("button", { name: "Remove criterion 1" });
    await expect(remove).toHaveCSS("opacity", "1");
    const box = (await remove.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);

    const card = page.locator("#main-content div.bg-bg-input", { hasText: "Seen from a phone" }).first();
    await expect(card.getByRole("button", { name: "Edit" }).locator("xpath=..")).toHaveCSS("opacity", "1");
    await card.getByRole("button", { name: "Delete" }).tap();
    await expect(page.getByRole("dialog", { name: "Delete Comment?" })).toBeVisible();
  } finally {
    await context.close();
  }
});
