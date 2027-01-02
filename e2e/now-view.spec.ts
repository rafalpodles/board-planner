import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { ADMIN_AUTH } from "./api";
import { McpSession } from "./mcp";
import {
  DECOY_TASK_ID,
  DECOY_TASK_TITLE,
  E2E_MONGODB_URI,
  FINISHED_TASK_ID,
  FINISHED_TASK_TITLE,
  HELD_TASK_ID,
  HELD_TASK_TITLE,
  MEMBER_API_TOKEN,
  MEMBER_FULL_NAME,
  MEMBER_ID,
  MEMBER_USERNAME,
  PROJECT_KEY,
  QUIET_TASK_TITLE,
  SIBLING_TASK_ID,
  SIBLING_TASK_TITLE,
  SOURCE_COLUMN,
  SPARE_COLUMN,
  TARGET_COLUMN,
  WORKER_NAME,
  seed,
  seedQuietTask,
  setTaskRow,
  taskFactory,
} from "./seed";
import { signIn } from "./session";

/**
 * BP-1247. "Now" in the views menu is the list grouped by what happens to a task at this moment:
 * somebody works on it, it waits for a person, or whoever held it has gone quiet. Nothing is stored
 * for it, so each group is filled here the way the product fills it.
 */
test.beforeEach(seed);

const BOARD = `/projects/${PROJECT_KEY}`;
const TASKS = `/api/projects/${PROJECT_KEY}/tasks`;
const MINUTE = 60_000;
const row = (page: Page, title: string) => page.locator("table tbody tr").filter({ hasText: title });
const line = (page: Page, title: string) => row(page, title).getByTestId("activity-line");

async function put(request: APIRequestContext, id: unknown, data: Record<string, unknown>) {
  const res = await request.put(`${TASKS}/${id}`, { headers: ADMIN_AUTH, data });
  expect(res.status(), await res.text()).toBe(200);
}

const offered = (state: string, minutesAgo: number) => ({
  gate: "protected-paths",
  commit: "a".repeat(40),
  workerId: "e2e-worker-of-the-decision",
  state,
  createdAt: new Date(Date.now() - minutesAgo * MINUTE),
});

async function openNow(page: Page, who: "admin" | "member" | "owner" = "member") {
  await signIn(page, who);
  await page.goto(BOARD);
  await page.getByRole("button", { name: "Views", exact: true }).click();
  await page.getByRole("dialog", { name: "Views" }).getByRole("button", { name: "Now", exact: true }).click();
  await expect(page.getByTestId("list-group-header")).toHaveCount(3);
}

/** What each group lists, top to bottom: its heading and count, then a title a row */
async function groups(page: Page): Promise<Record<string, string[]>> {
  return page.locator("table tbody tr").evaluateAll((rows) => {
    const found: Record<string, string[]> = {};
    let group = "";
    for (const row of rows) {
      const kind = row.getAttribute("data-testid");
      if (kind === "list-group-header") {
        group = row.textContent?.replace(/\d+$/, "").trim() ?? "";
        found[group] = [];
      } else if (kind !== "list-group-empty") {
        found[group].push(row.querySelector("[data-testid=row-title]")?.textContent ?? "?");
      }
    }
    return found;
  });
}

test("runs, sessions and people stand in one group, each with the time it began", async ({ page, request }) => {
  await put(request, SIBLING_TASK_ID, { status: SPARE_COLUMN.id });
  await put(request, SIBLING_TASK_ID, { status: SOURCE_COLUMN.id, assignee: MEMBER_USERNAME });
  const agent = new McpSession(request, MEMBER_API_TOKEN);
  await agent.open();
  const taken = await agent.callTool("take_task", { taskKey: `${PROJECT_KEY}-4` });
  expect(taken.raw.result?.isError ?? false, taken.text).toBe(false);

  await openNow(page);

  await expect.poll(async () => (await groups(page))["Being Worked On"]?.sort()).toEqual(
    [FINISHED_TASK_TITLE, HELD_TASK_TITLE, SIBLING_TASK_TITLE].sort()
  );
  await expect(line(page, HELD_TASK_TITLE)).toContainText(WORKER_NAME);
  await expect(line(page, HELD_TASK_TITLE)).toContainText(/started \d+m ago/);
  await expect(line(page, FINISHED_TASK_TITLE)).toContainText("an API token");
  await expect(line(page, FINISHED_TASK_TITLE)).toContainText(/took it (just now|\d+m ago)/);
  await expect(line(page, SIBLING_TASK_TITLE)).toContainText(MEMBER_FULL_NAME);
  await expect(line(page, SIBLING_TASK_TITLE)).toContainText(/in this column for (under a minute|\d+m)/);
});

for (const hours of [-3, 3]) {
  test(`every time is the server's, in a browser whose clock is ${hours} hours off`, async ({ page, request }) => {
    await put(request, SIBLING_TASK_ID, { status: SPARE_COLUMN.id });
    await put(request, SIBLING_TASK_ID, { status: SOURCE_COLUMN.id, assignee: MEMBER_USERNAME });
    const agent = new McpSession(request, MEMBER_API_TOKEN);
    await agent.open();
    const taken = await agent.callTool("take_task", { taskKey: `${PROJECT_KEY}-4` });
    expect(taken.raw.result?.isError ?? false, taken.text).toBe(false);
    await setTaskRow(FINISHED_TASK_ID, { "hold.takenAt": new Date(Date.now() - 40.5 * MINUTE) });
    await mongoose.connect(E2E_MONGODB_URI);
    try {
      await mongoose.connection.db!.collection("activitylogs").updateMany({ task: SIBLING_TASK_ID }, { $set: { createdAt: new Date(Date.now() - 50.5 * MINUTE) } });
    } finally {
      await mongoose.disconnect();
    }

    await page.clock.install({ time: Date.now() + hours * 60 * MINUTE });
    await setTaskRow(HELD_TASK_ID, { "execution.startedAt": new Date(Date.now() - 20.5 * MINUTE) });
    await openNow(page);
    await expect(line(page, HELD_TASK_TITLE)).toContainText(/started 2[01]m ago/);
    await expect(line(page, FINISHED_TASK_TITLE)).toContainText(/took it 4[01]m ago/);
    await expect(line(page, SIBLING_TASK_TITLE)).toContainText(/in this column for 5[01]m/);

    await setTaskRow(HELD_TASK_ID, { "execution.phaseAt": new Date(Date.now() - 12.5 * MINUTE) });
    await page.reload();
    await expect(line(page, HELD_TASK_TITLE)).toContainText(/Quiet · .*last heard 1[23]m ago/);
  });
}

test("a person's task says no time when its history does not show when it came", async ({ page }) => {
  await setTaskRow(SIBLING_TASK_ID, { assignee: MEMBER_ID });
  await openNow(page);
  await expect(line(page, SIBLING_TASK_TITLE)).toHaveText(MEMBER_FULL_NAME);
});

test("a task waits for a person for a refused change, an escalation or a hand-over, and not in ordinary review", async ({ page, request }) => {
  await put(request, SIBLING_TASK_ID, { status: "needs_human_review" });
  await setTaskRow(FINISHED_TASK_ID, { agent: new mongoose.Types.ObjectId(), assignee: MEMBER_ID, assignedBy: new mongoose.Types.ObjectId() });
  await seedQuietTask(12 * MINUTE);
  await openNow(page);

  await expect.poll(() => groups(page)).toEqual({
    "Being Worked On": [HELD_TASK_TITLE],
    "Waiting for a Person": expect.arrayContaining([SIBLING_TASK_TITLE, FINISHED_TASK_TITLE]),
    "Gone Quiet": [QUIET_TASK_TITLE],
  });
  await expect(row(page, DECOY_TASK_TITLE)).toHaveCount(0);
  await expect(line(page, SIBLING_TASK_TITLE)).toContainText("Column: Needs Human Review");
  await expect(line(page, FINISHED_TASK_TITLE)).toHaveText(`${MEMBER_FULL_NAME} has not accepted it`);
  await expect(line(page, QUIET_TASK_TITLE)).toContainText(/last heard 1\dm ago/);

  await test.step("waiting wins over quiet, and a task in review waits once its change was refused", async () => {
    await mongoose.connect(E2E_MONGODB_URI);
    try {
      const tasks = mongoose.connection.db!.collection("tasks");
      await tasks.updateOne({ title: QUIET_TASK_TITLE }, { $set: { decision: offered("pending", 30) } });
      await tasks.updateOne({ _id: DECOY_TASK_ID }, { $set: { decision: offered("pending", 90) } });
    } finally {
      await mongoose.disconnect();
    }
    await expect(line(page, DECOY_TASK_TITLE)).toContainText(/asked \dh ago/, { timeout: 30_000 });
    const now = await groups(page);
    expect(now["Gone Quiet"]).toEqual([]);
    expect(now["Waiting for a Person"].sort()).toEqual([DECOY_TASK_TITLE, FINISHED_TASK_TITLE, QUIET_TASK_TITLE, SIBLING_TASK_TITLE].sort());
  });
});

test("a hand-over the assignee made to themselves waits for nobody", async ({ page }) => {
  const handed = { agent: new mongoose.Types.ObjectId(), assignee: MEMBER_ID };
  await setTaskRow(FINISHED_TASK_ID, { ...handed, assignedBy: MEMBER_ID });
  await setTaskRow(SIBLING_TASK_ID, { ...handed, status: SPARE_COLUMN.id, assignedBy: new mongoose.Types.ObjectId() });
  await openNow(page);
  await expect(line(page, SIBLING_TASK_TITLE)).toBeVisible();
  expect((await groups(page))["Waiting for a Person"]).toEqual([SIBLING_TASK_TITLE]);
  await expect(row(page, FINISHED_TASK_TITLE)).toHaveCount(0);
});

test("a ?view=now link opens it", async ({ page }) => {
  await signIn(page, "member");
  await page.goto(`${BOARD}?view=now`);
  await expect(page.getByTestId("list-group-header")).toHaveCount(3);
  await expect(page).toHaveURL((url) => !url.searchParams.has("view"));
});

test("nothing in any group is said group by group, not as filters that match nothing", async ({ page }) => {
  await setTaskRow(HELD_TASK_ID, { execution: null });
  await openNow(page);
  await expect(page.getByTestId("list-group-empty")).toHaveText([
    "Nothing is being worked on.",
    "Nothing waits for a person.",
    "Nothing has gone quiet.",
  ]);
  await expect(page.getByText("No tasks match the filters")).toHaveCount(0);
});

test("every reader is answered the same row, with nothing of the machine or of who handed a task over", async ({ request }) => {
  const stranger = new mongoose.Types.ObjectId();
  await setTaskRow(FINISHED_TASK_ID, { agent: new mongoose.Types.ObjectId(), assignee: MEMBER_ID, assignedBy: stranger });
  await setTaskRow(DECOY_TASK_ID, { decision: offered("pending", 5) });
  const rows = async (token?: string) => {
    const headers = token ? { Authorization: `Bearer ${token}` } : ADMIN_AUTH;
    const res = await request.get(`${TASKS}?view=board`, { headers });
    expect(res.status()).toBe(200);
    return res.json();
  };
  const member = await rows(MEMBER_API_TOKEN);
  const text = JSON.stringify(member);

  expect(member.find((t: { _id: string }) => t._id === String(FINISHED_TASK_ID)).waitingFor).toEqual({ reason: "handover" });
  for (const hidden of [String(stranger), "e2e-worker-of-the-decision", "e2e-run-0001", "protected-paths"]) expect(text).not.toContain(hidden);

  const withoutClock = (list: { execution?: Record<string, unknown> }[]) =>
    list.map((t) => (t.execution ? { ...t, execution: { ...t.execution, asOf: null } } : t));
  expect(withoutClock(await rows())).toEqual(withoutClock(member));
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("nothing runs past the edge, and who and since when are whole", async ({ page }) => {
    const long = "A title long enough to run well past the edge of a phone if the row let it have its way";
    await mongoose.connect(E2E_MONGODB_URI);
    try {
      const tasks = mongoose.connection.db!.collection("tasks");
      const { organisation } = (await tasks.findOne({ _id: HELD_TASK_ID }))!;
      await tasks.insertOne(
        taskFactory(new Date())({ taskNumber: 4321, title: long, status: TARGET_COLUMN.id, decision: offered("pending", 90), organisation })
      );
    } finally {
      await mongoose.disconnect();
    }
    await openNow(page);

    const table = page.locator("table");
    await expect(line(page, long)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    expect(await table.evaluate((el) => el.parentElement!.scrollWidth - el.parentElement!.clientWidth)).toBeLessThanOrEqual(0);

    for (const since of await page.getByTestId("activity-since").all()) {
      const box = (await since.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(375);
      expect(await since.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    }
    await expect(line(page, HELD_TASK_TITLE).getByText(WORKER_NAME)).toBeInViewport({ ratio: 1 });
  });
});
