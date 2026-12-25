import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { ADMIN_AUTH } from "./api";
import {
  ADMIN_ID,
  E2E_MONGODB_URI,
  PROJECT_ID,
  PROJECT_KEY,
  SIBLING_TASK_KEY,
  SIBLING_TASK_NUMBER,
  seed,
} from "./seed";
import { signIn, signInContext } from "./session";
import { PM_STUB_URL } from "../playwright.config";

/**
 * BP-391. The PM chat is the one surface where the product talks back, and until now the only
 * thing driving it end to end was two tests in `field-history.spec.ts` that cared about who the
 * board credited for a field change — the chat was the vehicle, never the subject.
 *
 * Everything here runs against the real chat box, the real SSE stream, the real agent loop and
 * the real tool dispatch. Only the model is replaced (`e2e/openrouter-stub.mjs`), and what it
 * "decides" travels inside the message the test types, between << and >>, so no fixture stands
 * in for a turn.
 *
 * The stub also scripts how the *provider* behaves — a 500, a stall, a first-attempt failure,
 * and the /models list `modelAcceptsImages` reads. Those are the branches a person only meets on
 * a bad day, and they are exactly the ones nothing was watching.
 */

const PM_URL = `/projects/${PROJECT_KEY}/pm`;

/** A 1x1 PNG, small enough to live in the file and real enough for the image pipeline. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

async function withDb<T>(fn: (db: mongoose.mongo.Db) => Promise<T>): Promise<T> {
  const dbName = new URL(E2E_MONGODB_URI.replace(/^mongodb/, "http")).pathname.slice(1);
  if (!dbName.endsWith("_e2e")) {
    throw new Error(`Refusing to touch database "${dbName}": this fixture only runs against *_e2e`);
  }
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    const handle = mongoose.connection.db;
    if (!handle) throw new Error("no database handle");
    return await fn(handle);
  } finally {
    await mongoose.disconnect();
  }
}

/** Whatever the project's `pm` subdocument should say for this test. */
async function pmSettings(over: Record<string, unknown>) {
  await withDb(async (db) => {
    const set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(over)) set[`pm.${key}`] = value;
    await db.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: set });
  });
}

/** Turns already spent today */
async function spendTurns(count: number) {
  await withDb(async (db) => {
    await db.collection("pmmessages").insertMany(
      Array.from({ length: count }, (_, i) => ({
        project: PROJECT_ID,
        role: "user",
        content: `spent turn ${i + 1}`,
        actions: [],
        attachments: [],
        trigger: { type: "chat", taskKey: "" },
        triggeredBy: ADMIN_ID,
        createdAt: new Date(),
      }))
    );
  });
}

test.beforeEach(async ({ request }) => {
  await seed();
  // The stub counts attempts per directive and outlives the whole run, so a Playwright retry
  // would start the `failTimes` test at attempt 2 — no failure, no Retry button, and a red that
  // has nothing to do with the product.
  await request.post(`${PM_STUB_URL}/reset`);
});

/**
 * Several tests here deliberately leave a turn running — that is the state they are about. The turn
 * outlives the browser context on purpose (the answer still lands in pmmessages), and it holds the
 * project's lock until it finishes, so the next test's send is refused with a 409 that has nothing
 * to do with what it is testing.
 *
 * A test that ends normally waits its turn out. One that *fails* mid-turn does not, which is how a
 * single strict-mode violation used to take the following test with it (BP-483).
 */
test.afterEach(async ({ request }) => {
  await request.post(`/api/projects/${PROJECT_KEY}/pm/interrupt`, { headers: ADMIN_AUTH });
});

/** What the model was handed on the last turn — see the stub's /last. */
async function lastRequest(request: APIRequestContext): Promise<{
  userBlocks: string[];
  images: number;
  systems: string[];
  roles: string[];
} | null> {
  const res = await request.get(`${PM_STUB_URL}/last`);
  return res.json();
}

const chatBox = (page: Page) => page.getByPlaceholder(/Message the PM/);
const sendButton = (page: Page) => page.getByRole("button", { name: "Send", exact: true });

/** Every message bubble in the thread, oldest first. */
const bubbles = (page: Page) => page.locator("div.prose-sm");

/**
 * The agent's own bubble, and nothing else.
 *
 * This scoping is load-bearing rather than tidy. The message a test types **contains the
 * directive that scripts the answer**, so `page.getByText("...")` matches what the tester wrote
 * and passes whether or not the agent ever said a word. Five tests in the first draft of this
 * file passed that way, including one whose whole subject was that a refusal produces no reply.
 */
const reply = (page: Page) => page.getByTestId("pm-thread").getByText("PM Agent", { exact: true }).last().locator("xpath=..");

/** Whether the agent produced a bubble at all — how a refusal is told from an answer. */
const agentSpoke = (page: Page) => page.getByTestId("pm-thread").getByText("PM Agent", { exact: true });

async function openChat(page: Page) {
  await page.goto(PM_URL);
  await expect(chatBox(page)).toBeVisible();
}

/** Types a message carrying its own directive and sends it. */
async function say(page: Page, prompt: string, directive: Record<string, unknown>) {
  await chatBox(page).fill(`${prompt} <<${JSON.stringify(directive)}>>`);
  await sendButton(page).click();
}

// "PM is thinking…" is set before the request leaves the browser; the stub logs a completion request on
// arrival, which is after the turn's lock was taken, so only from here do Stop and a second sender see a turn
async function turnIsHeld(request: APIRequestContext) {
  await expect
    .poll(async () => (await (await request.get(`${PM_STUB_URL}/requests`)).json()).length)
    .toBeGreaterThan(0);
}

test.describe("a turn somebody else is running", () => {
  test("is refused without wedging the second reader's composer shut", async ({ page, browser, request }) => {
    // BP-452. The 409 used to put this reader into the recovery state, which only ever exits when
    // an assistant message lands in *their own* thread — and threads are private, so the turn that
    // caused the refusal can never end it. Box disabled, Send replaced by a Stop that is refused
    // in silence, and what was typed gone. Only a reload got you out.
    await signIn(page, "admin");
    await openChat(page);
    await say(page, "Hold the line.", { delayMs: 30_000, say: "Eventually." });
    await expect(page.getByText("PM is thinking…")).toBeVisible();
    await turnIsHeld(request);

    const other = await browser.newContext();
    await signInContext(other, "member");
    const second = await other.newPage();
    try {
      await second.goto(PM_URL);
      await expect(chatBox(second)).toBeVisible();

      const [refusal] = await Promise.all([
        second.waitForResponse(
          (r) => r.request().method() === "POST" && r.url().includes("/pm/chat")
        ),
        (async () => {
          await chatBox(second).fill("Mine now, please.");
          await sendButton(second).click();
        })(),
      ]);
      expect(refusal.status(), "the second sender did not get the refusal this test is about").toBe(
        409
      );

      // The refusal is on screen, and it is the server's sentence rather than a recovery notice
      await expect(second.getByText(/Someone is already talking to the PM agent/)).toBeVisible();

      // ...and the composer is still a composer
      await expect(chatBox(second)).toBeEnabled();
      await expect(sendButton(second)).toBeVisible();
      await expect(second.getByRole("button", { name: "Stop the PM turn" })).toHaveCount(0);

      // What was typed is recoverable, and the message that was never sent is not left on screen
      await expect(second.getByRole("button", { name: "Retry" })).toBeVisible();
      await expect(bubbles(second).filter({ hasText: "Mine now, please." })).toHaveCount(0);
    } finally {
      await other.close();
    }

    // The control for the refusal above: this reader owns the turn, so their Stop is allowed where
    // the second reader's was not. It also releases the lock, which is in-process — leaving it
    // would 409 the next test in this file for the rest of the 30s delay.
    await page.getByRole("button", { name: "Stop the PM turn" }).click();
    await expect(page.getByText("⏹ Stopped by user.")).toBeVisible();
    await expect(sendButton(page)).toBeVisible();
  });
});

test.describe("a stream that dies mid-turn", () => {
  test("stops blocking the box after 30s, without giving up on the answer", async ({ page }) => {
    // BP-452's second door: a stream that ends with no `done` and no `error` frame.
    //
    // The route is truncated rather than the server killed, so this reaches the `!finished` branch
    // and not the reader's `catch`; the request never leaves the browser, so no turn starts and the
    // poll reads an empty thread. That is a narrower situation than a server dying mid-turn, and
    // enough for what is under test here: the poll used to have no end at all.
    //
    // The 300s give-up is not driven — it matches the route's own maxDuration, and a test that sat
    // out five minutes to watch it would cost more than it proves.
    await signIn(page);
    await openChat(page);

    // Poison `lastFailedInput` first. Without this the "no Retry" assertion at the end is a dial
    // that cannot move: it was only ever passing because nothing had failed earlier in the test,
    // and `lastFailedInput` was never cleared once written.
    await say(page, "This one will not go through.", { status: 500 });
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();

    await page.route("**/pm/chat", async (route) => {
      await route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: 'event: action\ndata: {"summary":"Reading the board"}\n\n',
      });
    });

    await chatBox(page).fill("Say something.");
    await sendButton(page).click();

    await expect(page.getByText("Connection lost, recovering the answer…")).toBeVisible();
    // The control: while it is still inside the blocking window the box stays shut, which is
    // correct — the complaint was that it never stopped.
    await expect(chatBox(page)).toBeDisabled();

    await expect(
      page.getByText(/The connection dropped\. The turn may still be running/)
    ).toBeVisible({ timeout: 60_000 });
    await expect(chatBox(page)).toBeEnabled();
    await expect(sendButton(page)).toBeVisible();

    // Deliberately no Retry, unlike the 409 above: there the turn never started, here it may well
    // be running or finished, and re-sending would spend a second turn against the cap. This
    // assertion is only worth anything because `lastFailedInput` is now cleared on each send — it
    // used to hold whatever had failed last, so it could offer Retry for an unrelated message.
    await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
  });
});

test.describe("a turn whose server went away", () => {
  const NOTICE = "⚠️ The connection dropped before this answer finished.";

  /**
   * What a dead server leaves behind: `runPmTurn` persists the assistant message empty and fills it
   * when the turn ends, so a process killed mid-stream leaves a stored `content: ""` bubble and no
   * turn lock. Written straight into the collection because that resting state is the subject — a
   * test cannot kill the dev server the whole suite is running against, and truncating the route
   * (the BP-452 test above) never starts a turn, so it leaves no stub at all.
   */
  async function abandonedTurn(question: string) {
    await withDb(async (db) => {
      const at = new Date();
      await db.collection("pmmessages").insertMany([
        {
          project: PROJECT_ID,
          role: "user",
          content: question,
          actions: [],
          attachments: [],
          trigger: { type: "chat", taskKey: "" },
          triggeredBy: ADMIN_ID,
          createdAt: at,
        },
        {
          project: PROJECT_ID,
          role: "assistant",
          content: "",
          actions: [],
          attachments: [],
          trigger: { type: "chat", taskKey: "" },
          triggeredBy: ADMIN_ID,
          createdAt: at,
        },
      ]);
    });
  }

  /** Until the newest stored assistant message reads `content`; "" is the stub a running turn writes. */
  async function storedReplyReads(content: string, timeout?: number) {
    await withDb(async (db) => {
      const newest = () =>
        db
          .collection("pmmessages")
          .findOne({ project: PROJECT_ID, role: "assistant" }, { sort: { _id: -1 } });
      await expect.poll(async () => (await newest())?.content ?? null, { timeout }).toBe(content);
    });
  }

  test("says what happened instead of sitting there typing for ever", async ({ page }) => {
    // BP-484. The bubble rendered "…", which reads as still typing, under a red line saying the
    // connection was lost — and it stayed that way across every reload, because it is a real
    // stored document.
    await abandonedTurn("Did this one ever finish?");
    await signIn(page);
    await openChat(page);

    await expect(reply(page)).toContainText(NOTICE);
    await expect(reply(page)).not.toContainText("…");

    // The thread has to still say it tomorrow, so the reload is the assertion and not a formality
    await page.reload();
    await expect(reply(page)).toContainText(NOTICE);
    await expect(page.getByText("Did this one ever finish?")).toBeVisible();
  });

  test("but a turn that is still running keeps its ellipsis", async ({ page }) => {
    // The control, and the one that decides *when* a stub is dead rather than merely unfinished.
    // Reloading mid-turn is exactly the shape of the bug — an empty assistant message read back
    // from the database — with the difference that this one is still being written.
    await signIn(page);
    await openChat(page);

    await say(page, "Take your time.", { delayMs: 20_000, say: "Finished in the end." });
    await expect(page.getByText("PM is thinking…")).toBeVisible();

    // "PM is thinking…" is set before the request leaves the browser, and a reload that beats the
    // route to the body cancels the send: it reads an empty body, answers 400, and no turn runs.
    await storedReplyReads("");
    await page.reload();
    await expect(reply(page)).toContainText("…");
    await expect(page.getByText(NOTICE)).toHaveCount(0);

    // And the answer it was still writing lands in that same bubble
    await storedReplyReads("Finished in the end.", 45_000);
    await page.reload();
    await expect(reply(page)).toContainText("Finished in the end.");
    await expect(page.getByText(NOTICE)).toHaveCount(0);
  });
});

test.describe("a turn, from the box to the bubble", () => {
  test("an empty thread says what the agent is for", async ({ page }) => {
    await signIn(page);
    await openChat(page);

    await expect(
      page.getByText(
        "Talk to the PM: ask it to break a feature into tasks, refine a backlog or report on project state. The PM agent is an AI model, not a person, and its answers can be wrong."
      )
    ).toBeVisible();
    await expect(bubbles(page)).toHaveCount(0);
  });

  // BP-942: AI Act art. 50(1). Whoever talks to the PM is told it is an AI, on the answer itself
  test("every answer is marked as an AI's, and the reader's own message is not", async ({ page }) => {
    await signIn(page);
    await openChat(page);

    await say(page, "Who am I talking to?", { say: "A project manager for this board." });

    await expect(reply(page)).toContainText("A project manager for this board.");
    const badge = reply(page).getByTestId("ai-badge");
    await expect(badge).toHaveText("AI");
    await expect(badge).toHaveAttribute("aria-label", "Written by an AI model, not a person");
    await expect(page.getByTestId("ai-badge")).toHaveCount(1);

    await page.reload();
    await expect(reply(page).getByTestId("ai-badge")).toBeVisible();
  });

  test("the answer arrives under the agent's name and survives a reload", async ({ page }) => {
    await signIn(page);
    await openChat(page);

    await say(page, "How is the board looking?", { say: "Four cards, one of them held." });

    await expect(reply(page)).toContainText("Four cards, one of them held.");
    await expect(page.getByText("How is the board looking?")).toBeVisible();

    // The chat is a thread, not a transcript of this page load
    await page.reload();
    await expect(reply(page)).toContainText("Four cards, one of them held.");
    await expect(page.getByText("How is the board looking?")).toBeVisible();
  });

  test("a tool call is reported as a chip that links to the task it touched", async ({ page }) => {
    await signIn(page);
    await openChat(page);

    await say(page, "Please rename that one.", {
      name: "update_task",
      arguments: { taskKey: SIBLING_TASK_KEY, title: "Renamed by the agent" },
    });

    const chip = page.getByRole("link", { name: new RegExp(SIBLING_TASK_KEY) });
    await expect(chip).toBeVisible();

    // Followed rather than read: the task page accepts both `3` and `TP-3`, and which of the two
    // the chip happens to carry is not the promise. That it lands on the task is.
    await chip.click();
    await expect(page.getByRole("textbox", { name: "Title" })).toHaveValue("Renamed by the agent");

    // And the chip is a claim about the board, so the board is asked too
    const task = await page.request.get(
      `/api/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`,
      { headers: ADMIN_AUTH }
    );
    expect((await task.json()).title).toBe("Renamed by the agent");
  });

  // BP-942: what the PM writes on a task is read away from the chat, where nothing else says it was an AI
  test("a comment the agent writes is marked as an AI's on the task, and in its history", async ({ page }) => {
    await signIn(page);
    await openChat(page);

    await say(page, "Leave a note on that one.", {
      name: "add_comment",
      arguments: { taskKey: SIBLING_TASK_KEY, body: "Split this into two smaller tasks." },
    });
    const chip = page.getByRole("link", { name: new RegExp(SIBLING_TASK_KEY) });
    await expect(chip).toBeVisible();
    await chip.click();

    const comment = page.locator("div.group").filter({ hasText: "Split this into two smaller tasks." });
    await expect(comment).toBeVisible();
    await expect(comment).toContainText("PM Agent");
    await expect(comment.getByTestId("ai-badge")).toHaveText("AI");

    await page.getByRole("tab", { name: /History/ }).click();
    await expect(page.getByText(/PM Agent \(AI\) added a comment/)).toBeVisible();
  });

  test("a task the agent creates says on its own page that an AI reported it", async ({ page }) => {
    await signIn(page);
    await openChat(page);

    await say(page, "File the release checklist.", {
      name: "create_task",
      arguments: { title: "Release checklist written by the agent" },
    });
    // The sidebar names a machine's task too; the chip is the conversation's own
    const chip = page.locator("#main-content").getByRole("link", { name: new RegExp(`${PROJECT_KEY}-\\d+`) }).last();
    await expect(chip).toBeVisible();
    await chip.click();

    await expect(page.getByRole("textbox", { name: "Title" })).toHaveValue("Release checklist written by the agent");
    await expect(page.getByText(/Reported by PM Agent \(AI\)/)).toBeVisible();
  });

  test("while a turn runs the box is closed, and Send becomes Stop", async ({ page }) => {
    await signIn(page);
    await openChat(page);

    await say(page, "Take your time.", { delayMs: 4000, say: "Finished eventually." });

    await expect(page.getByText("PM is thinking…")).toBeVisible();
    await expect(chatBox(page)).toBeDisabled();
    await expect(sendButton(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Stop the PM turn" })).toBeVisible();

    await expect(reply(page)).toContainText("Finished eventually.", { timeout: 20_000 });
    await expect(chatBox(page)).toBeEnabled();
    await expect(sendButton(page)).toBeVisible();
  });

  test("a turn can be stopped, and says so in the thread", async ({ page, request }) => {
    await signIn(page);
    await openChat(page);

    // A minute of stalling against a twenty-second budget: the only way this test can go green is
    // if the interrupt really cuts the request. An earlier version used an eight-second stall and
    // stayed green with the whole /pm/interrupt route deleted, because the turn simply finished.
    await say(page, "Never mind, actually.", { delayMs: 60_000, say: "Too late." });
    await expect(page.getByText("PM is thinking…")).toBeVisible();
    await turnIsHeld(request);

    await page.getByRole("button", { name: "Stop the PM turn" }).click();
    await expect(page.getByText("Stopping…")).toBeVisible();

    await expect(reply(page)).toContainText("⏹ Stopped by user.", { timeout: 20_000 });
    await expect(reply(page)).toContainText("No board actions had run yet.");
    await expect(reply(page)).not.toContainText("Too late.");
    await expect(chatBox(page)).toBeEnabled();
    await expect(sendButton(page)).toBeVisible();
  });

  // BP-1029. "PM is thinking…" and Stop are on screen before the send has reached the server's lock.
  // A Stop pressed then was answered "no turn is running", read as "it finished", and dropped: the
  // composer stayed on "Stopping…" while the turn started and ran to the end.
  test("a Stop pressed before the turn has taken its lock still ends the turn", async ({ page }) => {
    await signIn(page);
    await openChat(page);

    // The send is held in the browser, so the server has no turn when the Stop reaches it
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/pm/chat", async (route) => {
      await held;
      await route.continue();
    });

    // A minute of stalling against a twenty-second budget, as above: only an interrupt that really
    // cuts the request can make this green
    await say(page, "Never mind, actually.", { delayMs: 60_000, say: "Too late." });
    const interrupted = page.waitForResponse((r) => r.url().endsWith("/pm/interrupt"));
    await page.getByRole("button", { name: "Stop the PM turn" }).click();

    // Nothing is running yet, which is what the server says, and it is not the turn finishing
    expect((await interrupted).status()).toBe(404);
    await expect(page.getByText("Stopping…")).toBeVisible();

    // Inside the 15 s heartbeat: the answer to the send has to leave when the lock is taken, not
    // with the first event or the first ping, or the second Stop would wait for one of them
    release();
    await expect(reply(page)).toContainText("⏹ Stopped by user.", { timeout: 10_000 });
    await expect(reply(page)).not.toContainText("Too late.");
    await expect(chatBox(page)).toBeEnabled();
    await expect(sendButton(page)).toBeVisible();
    await expect(page.getByText("Stopping…")).toHaveCount(0);
  });

  test("what the agent has already done shows while it is still working", async ({ page }) => {
    await signIn(page);
    await openChat(page);

    // The stub holds the answer that *follows* the tool call, so the turn sits in the one state
    // the suite otherwise never sees: the tool has run, its action has streamed over the SSE
    // channel, and the reply has not arrived. Those live chips are a different code path from the
    // ones a finished message carries.
    await say(page, "Rename it and then think about it.", {
      name: "update_task",
      arguments: { taskKey: SIBLING_TASK_KEY, title: "Renamed mid-turn" },
      delayMs: 8000,
    });

    const working = page.getByRole("button", { name: "Stop the PM turn" });
    await expect(working).toBeVisible();
    // `.first()`, because the live working-status line and the action chip both name the task once
    // the action arrives — a bare getByText is a strict-mode violation whenever the chip wins the
    // race, and that failure aborts the turn and leaks its lock into the next test (BP-483).
    await expect(page.getByText(new RegExp(SIBLING_TASK_KEY)).first()).toBeVisible();
    // Still working: the chip is streamed, not the finished message being read back
    await expect(working).toBeVisible();

    await expect(reply(page)).toContainText("Done.", { timeout: 20_000 });
  });
});

test.describe("when the model does not answer", () => {
  test("a provider failure is shown, with the status it failed with", async ({ page }) => {
    await signIn(page);
    await openChat(page);

    await say(page, "This one will not go through.", { status: 500 });

    // Twice over, and both are wanted: the banner above the box, and the bubble the turn left
    // behind, so the thread still says what happened when somebody scrolls back to it tomorrow.
    await expect(page.locator("span").filter({ hasText: /^OpenRouter HTTP 500/ })).toBeVisible();
    await expect(reply(page)).toContainText(/⚠️ OpenRouter HTTP 500/);
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(page.getByText("PM is thinking…")).toHaveCount(0);
    await expect(chatBox(page)).toBeEnabled();
  });

  test("Retry sends the same message again, and the second attempt lands", async ({ page }) => {
    await signIn(page);
    await openChat(page);

    // The stub fails the first request carrying this directive and behaves on the next
    await say(page, "Once more with feeling.", { failTimes: 1, say: "Second time lucky." });

    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
    await page.getByRole("button", { name: "Retry" }).click();

    await expect(reply(page)).toContainText("Second time lucky.");
    await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
  });
});

// BP-679: what a project may use is the organisation's allowance, so no number of turns refuses one
test.describe("no turn cap", () => {
  test("answers a project that has had more turns today than the old default allowed", async ({ page }) => {
    await spendTurns(120);
    await signIn(page);
    await openChat(page);

    await say(page, "One more, please.", { say: "Still room for this one." });

    await expect(reply(page)).toContainText("Still room for this one.");
    await expect(page.getByText(/turn cap/i)).toHaveCount(0);
  });
});

test.describe("attaching a screenshot", () => {
  async function attach(page: Page) {
    await page.setInputFiles('input[type="file"]', {
      name: "shot.png",
      mimeType: "image/png",
      buffer: PNG,
    });
  }

  test("an attachment is previewed with its token cost, and can be taken back off", async ({
    page,
  }) => {
    await signIn(page);
    await openChat(page);

    await attach(page);

    const preview = page.getByAltText("Attachment preview");
    await expect(preview).toBeVisible();
    // The estimate is the browser's own arithmetic over the resized image, not the server's
    await expect(page.getByText(/~\d[\d,]* tok/)).toBeVisible();

    await page.getByRole("button", { name: "Remove attachment" }).click();
    await expect(preview).toHaveCount(0);
    await expect(page.getByText(/~\d[\d,]* tok/)).toHaveCount(0);
  });

  test("a model that cannot read images refuses the attachment, and says which model", async ({
    page,
  }) => {
    await pmSettings({ model: "e2e/text-only-model" });
    await signIn(page);
    await openChat(page);

    await attach(page);
    await expect(page.getByAltText("Attachment preview")).toBeVisible();
    await say(page, "What do you make of this?", { say: "the model should not be asked" });

    await expect(
      page.getByText(/The configured PM model \(e2e\/text-only-model\) does not accept images/)
    ).toBeVisible();
    await expect(agentSpoke(page)).toHaveCount(0);
  });

  test("an image on its own is a message, with nothing typed", async ({ page, request }) => {
    // BP-451, reachable on a first attempt: paste a screenshot, press Send, and the image was gone
    // — the button offered it and the server refused with a validation sentence written for an API
    // client. No directive is typed here, so the stub answers with its fallback; that is the point.
    await pmSettings({ model: "e2e/vision-model" });
    await signIn(page);
    await openChat(page);

    await attach(page);
    await expect(page.getByAltText("Attachment preview")).toBeVisible();
    await expect(chatBox(page)).toHaveValue("");

    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === "POST" && r.url().includes("/pm/chat")
      ),
      sendButton(page).click(),
    ]);
    // Not `await response.text()` as the message: this is an SSE stream, and reading its body
    // after the fact fails with "Response body is not available" often enough to flake.
    expect(response.status(), "the image-only send was refused").toBe(200);

    await expect(reply(page)).toContainText("Noted.");
    await expect(page.getByAltText("Attached screenshot").first()).toBeVisible();

    // The assertion the reply cannot make. "Noted." is what any turn answers, so on its own it
    // certifies that a turn ran, not that the picture was in it — a buildUserContent that returned
    // the text unconditionally left every test in this file green (BP-451 review).
    const sent = await lastRequest(request);
    expect(sent, "no completion request reached the model at all").not.toBeNull();
    expect(sent!.userBlocks, "the image never reached the model").toContain("image_url");
    expect(sent!.userBlocks, "an empty text block went with it").not.toContain("empty-text");
    expect(sent!.images).toBe(1);
    // The guard rail for an unexplained screenshot. Nothing asserted it, and deleting it left the
    // whole suite green.
    expect(
      sent!.systems.join("\n"),
      "the image-only turn was sent without its do-not-write instruction"
    ).toContain("carries an image and no text");
  });

  test("the picture is still there on the next turn, when the question arrives", async ({
    page,
    request,
  }) => {
    // The follow-up is the point of sending a screenshot at all, and it is where the replay guard
    // dropped it: history was replayed only `if (content)`, and an image-only turn has none.
    await pmSettings({ model: "e2e/vision-model" });
    await signIn(page);
    await openChat(page);

    await attach(page);
    await sendButton(page).click();
    await expect(reply(page)).toContainText("Noted.");

    await say(page, "What is wrong with it?", { say: "The pixel is white." });
    await expect(reply(page)).toContainText("The pixel is white.");

    const sent = await lastRequest(request);
    expect(sent).not.toBeNull();
    expect(sent!.userBlocks, "the follow-up itself carries no image").toEqual(["text"]);
    expect(sent!.images, "the screenshot was dropped from history").toBe(1);
    expect(sent!.roles.filter((r) => r === "user")).toHaveLength(2);
    // The control for the nudge above: a turn that says something gets no such instruction
    expect(sent!.systems.join("\n")).not.toContain("carries an image and no text");
  });

  test("a refused send hands the picture back instead of destroying it", async ({ page }) => {
    // The other half of BP-451, and it survives whichever end of the argument wins: the thumbnails
    // were cleared on the way out rather than on success, so a refusal left the upload sitting in
    // GridFS with nothing on screen able to reach it.
    await pmSettings({ model: "e2e/text-only-model" });
    await signIn(page);
    await openChat(page);

    await attach(page);
    await expect(page.getByAltText("Attachment preview")).toBeVisible();
    const [first] = await Promise.all([
      page.waitForRequest((r) => r.method() === "POST" && r.url().includes("/pm/chat")),
      sendButton(page).click(),
    ]);

    await expect(
      page.getByText(/does not accept images/)
    ).toBeVisible();
    // Still there. The thumbnails used to be cleared on the way out, so a refusal destroyed them
    // while the upload sat in GridFS with nothing on screen able to reach it.
    await expect(page.getByAltText("Attachment preview")).toBeVisible();
    // ...and the message that never went is not left in the thread
    await expect(agentSpoke(page)).toHaveCount(0);

    // No Retry: a 400 is decided by the bytes in the request, so the same button would reproduce
    // the same refusal for ever. What comes back instead is the composer — the picture and, when
    // there was one, the typed message — so the person can change what needs changing.
    await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await expect(sendButton(page)).toBeEnabled();

    // A thumbnail is not the picture. Sending again is what proves the restored attachment is the
    // same upload and still usable — a restore that handed back previews with rewritten fileIds
    // read identically to this one (BP-451 review).
    const [second] = await Promise.all([
      page.waitForRequest((r) => r.method() === "POST" && r.url().includes("/pm/chat")),
      sendButton(page).click(),
    ]);
    expect(JSON.parse(second.postData() ?? "{}").attachments).toEqual(
      JSON.parse(first.postData() ?? "{}").attachments
    );
  });

  test("what was typed comes back with the picture", async ({ page }) => {
    await pmSettings({ model: "e2e/text-only-model" });
    await signIn(page);
    await openChat(page);

    await attach(page);
    await chatBox(page).fill("Look at this one.");
    await sendButton(page).click();

    await expect(page.getByText(/does not accept images/)).toBeVisible();
    await expect(chatBox(page)).toHaveValue("Look at this one.");
    await expect(page.getByAltText("Attachment preview")).toBeVisible();
  });

  test("attaching after a failure takes the stale Retry away with the banner", async ({ page }) => {
    // The banner is shared, and `retryable` used to survive a write to it — so an informational
    // "Attached 4 of 6" rendered with a Retry beside it that resent an older, unrelated message.
    await signIn(page);
    await openChat(page);

    await say(page, "This one will not go through.", { status: 500 });
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();

    await page.setInputFiles(
      'input[type="file"]',
      Array.from({ length: 6 }, (_, i) => ({
        name: `after-${i}.png`,
        mimeType: "image/png",
        buffer: PNG,
      }))
    );

    await expect(page.getByText("Attached 4 of 6: 4 images per message.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
  });

  test("a Retry with nothing left to send is not offered", async ({ page, browser, request }) => {
    // An image-only refusal has no typed text, so Retry stands or falls on the thumbnails. It used
    // to survive them: clicking it called send("") and did nothing at all. The refusal is a 409: somebody else holds the turn.
    await pmSettings({ model: "e2e/vision-model" });
    await signIn(page, "admin");
    await openChat(page);
    await say(page, "Hold the line.", { delayMs: 30_000, say: "Eventually." });
    await expect(page.getByText("PM is thinking…")).toBeVisible();
    await turnIsHeld(request);

    const other = await browser.newContext();
    await signInContext(other, "member");
    const second = await other.newPage();
    try {
      await second.goto(PM_URL);
      await expect(chatBox(second)).toBeVisible();

      await attach(second);
      await sendButton(second).click();

      const retry = second.getByRole("button", { name: "Retry" });
      await expect(retry).toBeVisible();

      await second.getByRole("button", { name: "Remove attachment" }).click();
      await expect(second.getByAltText("Attachment preview")).toHaveCount(0);
      await expect(retry).toHaveCount(0);
    } finally {
      await other.close();
    }

    await page.getByRole("button", { name: "Stop the PM turn" }).click();
    await expect(page.getByText("⏹ Stopped by user.")).toBeVisible();
  });

  test("a turn that fails mid-stream offers no Retry when it carried a picture", async ({
    page,
  }) => {
    // Unlike a refusal, this turn ran: its images are on the persisted message, so resending would
    // upload them again, and resending the text without them is not a retry. Before the review this
    // branch offered a Retry here that called send("") and did nothing at all.
    await pmSettings({ model: "e2e/vision-model" });
    await signIn(page);
    await openChat(page);

    await attach(page);
    await say(page, "Look at this.", { status: 500 });

    await expect(reply(page)).toContainText(/⚠️ OpenRouter HTTP 500/);
    await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await expect(chatBox(page)).toBeEnabled();
  });

  test("an image-only send whose image cannot be read is refused, not turned into an empty turn",
    async ({ page, request }) => {
    // Found reviewing this branch's own change. Everything the route checks above is the *shape* of
    // an attachment, so a well-formed fileId naming no file passed — and with no text either, the
    // turn reached the provider with an empty user content, spending one on nothing.
    // Driven over the API because the composer can only offer files it has just uploaded.
    await pmSettings({ model: "e2e/vision-model" });
    await signIn(page);

    const response = await request.post(`/api/projects/${PROJECT_KEY}/pm/chat`, {
      headers: ADMIN_AUTH,
      data: {
        message: "",
        attachments: [{ fileId: "0123456789abcdef01234567", mimeType: "image/png" }],
      },
    });
    expect(response.status(), await response.text()).toBe(400);
    expect(await response.text()).toContain("That image could not be read");

    // The control: the same shape with a real upload behind it is a turn, not a refusal — covered
    // by "an image on its own is a message" above, which goes through the composer.
    expect(
      await withDb(async (db) => db.collection("pmmessages").countDocuments({ project: PROJECT_ID }))
    ).toBe(0);
  });

  test("an image whose bytes vanish between the check and the turn is not sent as nothing",
    async ({ page, request }) => {
    // The route checks the files document; the bytes are read later, inside the turn. Deleting the
    // chunks in between is the case no pre-flight check can cover, and it used to reach the
    // provider as an empty user message with the turn already counted against the cap.
    await pmSettings({ model: "e2e/vision-model" });
    await signIn(page);
    await openChat(page);

    await attach(page);
    await expect(page.getByAltText("Attachment preview")).toBeVisible();

    // Straight out of GridFS, after the upload and before Send
    await withDb(async (db) => {
      await db.collection("uploads.chunks").deleteMany({});
    });

    await sendButton(page).click();

    await expect(reply(page)).toContainText("That image could not be read");
    const sent = await lastRequest(request);
    expect(sent, "an empty turn was sent to the model anyway").toBeNull();
  });

  test("more images than the cap says how many it took", async ({ page }) => {
    await signIn(page);
    await openChat(page);

    await page.setInputFiles(
      'input[type="file"]',
      Array.from({ length: 6 }, (_, i) => ({
        name: `shot-${i}.png`,
        mimeType: "image/png",
        buffer: PNG,
      }))
    );

    await expect(page.getByText("Attached 4 of 6: 4 images per message.")).toBeVisible();
    await expect(page.getByAltText("Attachment preview")).toHaveCount(4);
  });

  test("the cap counts what is already attached, and says so", async ({ page }) => {
    // The case above has 4 taken and a cap of 4, so the two numbers are the same and swapping them
    // would be invisible. Here they differ, and the sentence has to explain why only one landed.
    await signIn(page);
    await openChat(page);

    await page.setInputFiles(
      'input[type="file"]',
      Array.from({ length: 3 }, (_, i) => ({
        name: `first-${i}.png`,
        mimeType: "image/png",
        buffer: PNG,
      }))
    );
    await expect(page.getByAltText("Attachment preview")).toHaveCount(3);

    await page.setInputFiles(
      'input[type="file"]',
      Array.from({ length: 2 }, (_, i) => ({
        name: `more-${i}.png`,
        mimeType: "image/png",
        buffer: PNG,
      }))
    );

    await expect(
      page.getByText("Attached 1 of 2: 4 images per message, and 3 already attached.")
    ).toBeVisible();
    await expect(page.getByAltText("Attachment preview")).toHaveCount(4);
  });

  test("a composer already at the cap says how many are there, not just the limit", async ({
    page,
  }) => {
    await signIn(page);
    await openChat(page);

    await page.setInputFiles(
      'input[type="file"]',
      Array.from({ length: 4 }, (_, i) => ({
        name: `full-${i}.png`,
        mimeType: "image/png",
        buffer: PNG,
      }))
    );
    await expect(page.getByAltText("Attachment preview")).toHaveCount(4);

    await page.setInputFiles('input[type="file"]', {
      name: "one-too-many.png",
      mimeType: "image/png",
      buffer: PNG,
    });

    await expect(
      page.getByText("Attached 0 of 1: 4 images per message, and 4 already attached.")
    ).toBeVisible();
    await expect(page.getByAltText("Attachment preview")).toHaveCount(4);
  });

  test("a model that can read images takes it, and the sent message keeps the picture", async ({
    page,
  }) => {
    // The control for the refusal above: same attachment, same board, a model that reads images
    await pmSettings({ model: "e2e/vision-model" });
    await signIn(page);
    await openChat(page);

    await attach(page);
    await say(page, "What do you make of this?", { say: "A single white pixel." });

    await expect(reply(page)).toContainText("A single white pixel.");
    await expect(page.getByAltText("Attached screenshot").first()).toBeVisible();
    await expect(page.getByText(/does not accept images/)).toHaveCount(0);
  });
});

test("an answer's list keeps its bullets, as dark as a numbered list's numbers", async ({ page }) => {
  await signIn(page);
  await openChat(page);
  await say(page, "What is left?", { say: "Two things:\n\n- the invoice preview\n- the plan downgrade" });
  const item = reply(page).getByRole("listitem").filter({ hasText: "the plan downgrade" });
  await expect(item).toHaveCSS("list-style-type", "disc");
  const [bullets, numbers] = await item.evaluate((el) =>
    ["--tw-prose-bullets", "--tw-prose-counters"].map((name) => getComputedStyle(el).getPropertyValue(name))
  );
  expect(bullets).toBe(numbers);
});

test.describe("whose conversation it is", () => {
  test("a chat turn belongs to the person who had it, and nobody else", async ({ page, browser }) => {
    await signIn(page);
    await openChat(page);
    await say(page, "Between you and me.", { say: "Understood, just between us." });
    await expect(reply(page)).toContainText("Understood, just between us.");

    // A second reader with a grant on the same board — every right to be here, and still not
    // entitled to somebody else's thread
    const other = await browser.newContext();
    const memberPage = await other.newPage();
    await signIn(memberPage, "member");
    await memberPage.goto(PM_URL);

    await expect(
      memberPage.getByText(
        "Talk to the PM: ask it to break a feature into tasks, refine a backlog or report on project state."
      )
    ).toBeVisible();
    await expect(memberPage.getByText("Understood, just between us.")).toHaveCount(0);
    await expect(memberPage.getByText("Between you and me.")).toHaveCount(0);

    // The control: the admin still has it, so the absence above is about the reader and not
    // about the message having failed to save
    await page.reload();
    await expect(reply(page)).toContainText("Understood, just between us.");

    await other.close();
  });
});

// BP-1106. The comment composer and the description offered `@` people and the board's tasks; the
// PM chat, where people name both most, offered neither.
test.describe("mentions in the chat box", () => {
  test("@ offers the board's people and the key its tasks, and picking one never sends", async ({
    page,
    request,
  }) => {
    await signIn(page);
    await openChat(page);

    const box = chatBox(page);
    await box.click();
    await box.pressSequentially("give @mem");
    const person = page.getByRole("option", { name: /member/ });
    await expect(person).toContainText("E2E Member");
    await page.keyboard.press("Enter");
    await expect(box).toHaveValue("give @member ");

    await box.pressSequentially(`${PROJECT_KEY}-${SIBLING_TASK_NUMBER}`);
    await expect(page.getByRole("option", { name: new RegExp(`${PROJECT_KEY}-${SIBLING_TASK_NUMBER}\\b`) })).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(box).toHaveValue(`give @member ${SIBLING_TASK_KEY} `);

    await box.pressSequentially("to @mem");
    await expect(page.getByRole("listbox")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(box).toHaveValue(`give @member ${SIBLING_TASK_KEY} to @mem`);

    // Two picks and an Escape, and the model was asked nothing
    expect(await (await request.get(`${PM_STUB_URL}/requests`)).json()).toHaveLength(0);
    await expect(agentSpoke(page)).toHaveCount(0);

    await box.fill("");
    await say(page, "assign it to @member", { say: "Done." });
    await expect(reply(page)).toContainText("Done.");
    const mention = bubbles(page).locator("span.mention", { hasText: "@E2E Member" }).first();
    await expect(mention).toHaveAttribute("title", "@member");
  });

  // The floating panel closes on Escape; the one that closes the list must leave it and the draft
  test("Escape in the floating chat closes the list, not the chat", async ({ page }) => {
    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}`);
    await page.getByRole("button", { name: "Open PM chat" }).click();
    const box = chatBox(page);
    await expect(box).toBeVisible();

    await box.click();
    await box.pressSequentially("ask @mem");
    await expect(page.getByRole("listbox")).toBeVisible();
    await page.keyboard.press("Escape");

    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(page.getByTestId("pm-chat-panel")).toBeVisible();
    await expect(box).toHaveValue("ask @mem");

    // The control: with nothing left to close, Escape is the panel's again
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("pm-chat-panel")).toHaveCount(0);
  });
});
