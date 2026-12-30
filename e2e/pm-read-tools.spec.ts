import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { ADMIN_AUTH } from "./api";
import {
  ADMIN_ID,
  ADMIN_USERNAME,
  DECOY_TASK_TITLE,
  E2E_MONGODB_URI,
  FINISHED_TASK_TITLE,
  HELD_TASK_ID,
  HELD_TASK_TITLE,
  MEMBER_ID,
  MEMBER_USERNAME,
  PROJECT_ID,
  PROJECT_KEY,
  REVIEW_DUPLICATE_TITLES,
  SECOND_PROJECT_ID,
  SECOND_PROJECT_KEY,
  SIBLING_TASK_ID,
  SIBLING_TASK_TITLE,
  e2eDatabaseName,
  seed,
  seedBoardForReview,
  seedSecondProject,
  taskFactory,
} from "./seed";
import { signIn } from "./session";
import { PM_STUB_URL } from "../playwright.config";

const OTHER_ORGANISATION = new mongoose.Types.ObjectId("0000000000000000000000b2");
const FAR_PROJECT_ID = new mongoose.Types.ObjectId("e2e0000000000000000ff001");
const FAR_KEY = "FAR";
const FORMER_KEY = "OLDTP";

// Every foreign title, description and comment carries it, so one search of the request finds a leak of any of them
const FOREIGN = "marzipan";
const ONLY_ON_SECOND_BOARD = 77;
const ONLY_IN_OTHER_ORGANISATION = 78;

async function db() {
  e2eDatabaseName();
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  return mongoose.connection.db!;
}

async function seedForeignTask(project: mongoose.Types.ObjectId, taskNumber: number, organisation?: mongoose.Types.ObjectId) {
  const handle = await db();
  const now = new Date();
  const _id = new mongoose.Types.ObjectId();
  const owner = organisation ? { organisation } : {};
  await handle.collection("tasks").insertOne(
    taskFactory(now)({ ...owner, _id, project, taskNumber, title: `${FOREIGN} title ${taskNumber}`, description: `${FOREIGN} description`, status: "todo" })
  );
  await handle.collection("comments").insertOne({
    ...owner, task: _id, author: ADMIN_ID, body: `${FOREIGN} comment`, reactions: [], createdAt: now, updatedAt: now,
  });
}

test.beforeEach(async ({ request }) => {
  await seed();
  await seedSecondProject();
  const handle = await db();
  const home = await handle.collection("projects").findOne({ _id: PROJECT_ID });
  await handle.collection("projects").insertOne({ ...home, _id: FAR_PROJECT_ID, organisation: OTHER_ORGANISATION, key: FAR_KEY, name: "Elsewhere" });
  for (const taskNumber of [1, ONLY_ON_SECOND_BOARD]) await seedForeignTask(SECOND_PROJECT_ID, taskNumber);
  for (const taskNumber of [1, ONLY_IN_OTHER_ORGANISATION]) await seedForeignTask(FAR_PROJECT_ID, taskNumber, OTHER_ORGANISATION);

  await request.post(`${PM_STUB_URL}/reset`);
  await request.post(`/api/projects/${PROJECT_KEY}/pm/interrupt`, { headers: ADMIN_AUTH });
});

test.afterEach(async ({ request }) => {
  await request.post(`/api/projects/${PROJECT_KEY}/pm/interrupt`, { headers: ADMIN_AUTH });
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
});

type Call = { name: string; arguments: Record<string, unknown> };

async function askForTools(page: Page, request: APIRequestContext, calls: Call[]) {
  await signIn(page, "admin");
  await page.goto(`/projects/${PROJECT_KEY}/pm`);
  await page.getByPlaceholder(/Message the PM/).fill(`look at the board <<${JSON.stringify({ calls })}>>`);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect
    .poll(async () => (await db()).collection("pmmessages").countDocuments({ role: "assistant", content: "Done." }), { timeout: 40_000 })
    .toBe(1);

  const last = (await (await request.get(`${PM_STUB_URL}/last`)).json()) as { contents: { role: string; text: string }[] };
  const results = last.contents.filter((m) => m.role === "tool").map((m) => JSON.parse(m.text));
  expect(results).toHaveLength(calls.length);
  return { results, everythingSent: JSON.stringify(last.contents) };
}

test("each read tool hands the model this board, and nothing of a neighbouring one", async ({ page, request }) => {
  await seedBoardForReview();
  const handle = await db();
  await handle.collection("tasks").updateOne(
    { _id: SIBLING_TASK_ID },
    { $set: { description: "Carry it across.", checklist: [{ text: "It moved", done: true }], blockedBy: [HELD_TASK_ID], assignee: MEMBER_ID, priority: "high" } }
  );
  const earlier = new Date(Date.now() - 60_000);
  const comment = (author: mongoose.Types.ObjectId, body: string, createdAt: Date) => ({ task: SIBLING_TASK_ID, author, body, reactions: [], createdAt, updatedAt: createdAt });
  await handle.collection("comments").insertMany([
    comment(MEMBER_ID, "Second, the newer one", new Date()),
    comment(ADMIN_ID, "First, the older one", earlier),
    { ...comment(ADMIN_ID, "On another task of this board", earlier), task: HELD_TASK_ID },
  ]);

  const { results, everythingSent } = await askForTools(page, request, [
    { name: "list_tasks", arguments: {} },
    { name: "get_task", arguments: { taskKey: `${PROJECT_KEY}-3` } },
    { name: "get_project_stats", arguments: {} },
    { name: "get_board_digest", arguments: {} },
    { name: "list_comments", arguments: { taskKey: `${PROJECT_KEY}-3` } },
  ]);
  const [list, task, stats, digest, comments] = results;

  const row = (number: number, title: string, status: string) => ({ key: `${PROJECT_KEY}-${number}`, title, status, assignee: null, priority: "medium" });
  const sibling = { ...row(3, SIBLING_TASK_TITLE, "in_progress"), assignee: MEMBER_USERNAME, priority: "high" };

  await test.step("list_tasks", () => {
    expect(list).toEqual({
      total: 6,
      offset: 0,
      tasks: [
        row(472, REVIEW_DUPLICATE_TITLES[1], "todo"),
        row(471, REVIEW_DUPLICATE_TITLES[0], "in_progress"),
        row(4, FINISHED_TASK_TITLE, "todo"),
        sibling,
        row(2, DECOY_TASK_TITLE, "in_review"),
        row(1, HELD_TASK_TITLE, "in_progress"),
      ],
    });
  });

  await test.step("get_task", () => {
    expect(task).toMatchObject({
      ...sibling,
      description: "Carry it across.",
      category: "user-story",
      checklist: [{ text: "It moved", done: true }],
      blockedBy: [{ key: `${PROJECT_KEY}-1`, title: HELD_TASK_TITLE, status: "in_progress" }],
    });
  });

  await test.step("get_project_stats", () => {
    expect(stats).toEqual({ total: 6, byStatus: { todo: 2, in_progress: 3, in_review: 1 } });
  });

  await test.step("get_board_digest", () => {
    const bare = "acceptance criteria and description";
    const gap = (number: number, title: string, status: string) => ({ key: `${PROJECT_KEY}-${number}`, title, status, missing: bare });
    expect(digest).toEqual({
      projectKey: PROJECT_KEY,
      openTotal: 6,
      byStatus: [
        { status: "todo", label: "To Do", count: 2 },
        { status: "in_progress", label: "In Progress", count: 3 },
        { status: "in_review", label: "In Review", count: 1 },
      ],
      gaps: [
        gap(471, REVIEW_DUPLICATE_TITLES[0], "In Progress"),
        gap(4, FINISHED_TASK_TITLE, "To Do"),
        gap(2, DECOY_TASK_TITLE, "In Review"),
        gap(1, HELD_TASK_TITLE, "In Progress"),
      ],
      stale: [{ key: `${PROJECT_KEY}-471`, title: REVIEW_DUPLICATE_TITLES[0], status: "In Progress", days: 30 }],
      staleTotal: 1,
      duplicates: [{ keys: [`${PROJECT_KEY}-472`, `${PROJECT_KEY}-471`], titles: [REVIEW_DUPLICATE_TITLES[1], REVIEW_DUPLICATE_TITLES[0]] }],
      truncated: false,
    });
  });

  await test.step("list_comments", () => {
    expect(comments).toEqual([
      { author: ADMIN_USERNAME, body: "First, the older one", createdAt: earlier.toISOString() },
      { author: MEMBER_USERNAME, body: "Second, the newer one", createdAt: expect.any(String) },
    ]);
  });

  expect(everythingSent).not.toContain(FOREIGN);
});

test("a task of another board or another organisation is not there, whatever key asks for it", async ({ page, request }) => {
  const keys = [
    `${SECOND_PROJECT_KEY}-1`,
    `${SECOND_PROJECT_KEY}-${ONLY_ON_SECOND_BOARD}`,
    `${PROJECT_KEY}-${ONLY_ON_SECOND_BOARD}`,
    `${FAR_KEY}-1`,
    `${FAR_KEY}-${ONLY_IN_OTHER_ORGANISATION}`,
    `${PROJECT_KEY}-${ONLY_IN_OTHER_ORGANISATION}`,
  ];
  const calls = keys.flatMap((key) => [
    { name: "get_task", arguments: { taskKey: key } },
    { name: "list_tasks", arguments: { parent: key } },
    { name: "list_comments", arguments: { taskKey: key } },
  ]);

  const { results, everythingSent } = await askForTools(page, request, calls);

  expect(results).toEqual(keys.flatMap((key) => Array(3).fill({ error: `Task ${key} not found in this project` })));
  expect(everythingSent).not.toContain(FOREIGN);
});

test("a write aimed at another board's key does not land on this board's task of the same number", async ({ page, request }) => {
  const { results } = await askForTools(page, request, [
    { name: "add_comment", arguments: { taskKey: `${SECOND_PROJECT_KEY}-1`, body: "Meant for the other board" } },
    { name: "add_comment", arguments: { taskKey: `${PROJECT_KEY}-1`, body: "Meant for this one" } },
  ]);

  expect(results[0]).toEqual({ error: `Task ${SECOND_PROJECT_KEY}-1 not found in this project` });
  const written = await (await db()).collection("comments").find({ body: /^Meant for/ }).toArray();
  expect(written.map((c) => ({ task: String(c.task), body: c.body }))).toEqual([{ task: String(HELD_TASK_ID), body: "Meant for this one" }]);
});

test("a key the board had before it was renamed still names its task, until another board takes that key", async ({ page, request }) => {
  await (await db()).collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { formerKeys: [FORMER_KEY, SECOND_PROJECT_KEY] } });

  const { results } = await askForTools(page, request, [
    { name: "get_task", arguments: { taskKey: `${FORMER_KEY}-3` } },
    { name: "get_task", arguments: { taskKey: `${SECOND_PROJECT_KEY}-3` } },
  ]);

  expect(results[0]).toMatchObject({ key: `${PROJECT_KEY}-3`, title: SIBLING_TASK_TITLE });
  expect(results[1]).toEqual({ error: `Task ${SECOND_PROJECT_KEY}-3 not found in this project` });
});
